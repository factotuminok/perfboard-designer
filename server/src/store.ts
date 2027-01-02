import { createHash } from "node:crypto";
import { chmodSync, existsSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

/** How long a deleted project's tombstone is kept so other browsers can drop it. */
export const TOMBSTONE_DAYS = 90;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MIB = 1024 * 1024;

/**
 * With accounts, the most bytes one owner's projects keep between them beside the current
 * versions of the live ones: earlier versions, and deleted projects' content. Not counted, and
 * never pruned, is the newest version the person saved themselves where an API key has saved
 * since; that one counts toward their limit on current versions instead.
 */
export const OWNER_HISTORY_BYTES = 128 * MIB;
/**
 * With accounts, the most tombstones one owner keeps, the newest. A tombstone is outside the
 * project limit, and every one is a row in each list, so they can't be unlimited.
 */
export const OWNER_TOMBSTONES = 1000;

/**
 * Which revisions a project keeps, applied on every save in the save's own transaction. A
 * project's newest revision is its head (the last content, for a deleted project) and is never
 * pruned, whatever the byte caps say; a revision is kept if any of these keeps it.
 */
export interface RetentionPolicy {
  /** The newest this many revisions, head included. */
  newest: number;
  /** The newest revision of each clock hour (UTC), for this many hours back. */
  hourlyHours: number;
  /** The newest revision of each day (UTC), for this many days back. */
  dailyDays: number;
  /** Most bytes of non-head revisions one project keeps; its oldest go first. */
  projectBytes: number;
  /**
   * Most bytes of non-head revisions the whole database keeps; the oldest, across projects, go
   * first. A save made for an owner keeps to `OWNER_HISTORY_BYTES` over that owner's projects
   * instead.
   */
  totalBytes: number;
}

export const DEFAULT_RETENTION: RetentionPolicy = {
  newest: 20,
  hourlyHours: 48,
  dailyDays: 30,
  projectBytes: 32 * MIB,
  totalBytes: 512 * MIB,
};

export interface ProjectSummary {
  id: string;
  name: string;
  revision: number;
  updatedAt: number;
  deleted: boolean;
  size: number;
}

/** A project's head: its content (`body`, the project's JSON text) unless it's a tombstone. */
export interface ProjectHead {
  id: string;
  name: string;
  revision: number;
  updatedAt: number;
  deleted: boolean;
  body: string | null;
}

export interface RevisionSummary {
  revision: number;
  name: string;
  updatedAt: number;
  size: number;
  /** Saved by API key; left out otherwise. */
  byKey?: true;
}

export interface StoredRevision {
  id: string;
  name: string;
  revision: number;
  updatedAt: number;
  body: string;
}

/**
 * What a save or a delete did; `conflict` carries the head the caller must fetch. The last three
 * only come of a save for an owner: the id is somebody else's, or a limit would be passed.
 */
export type WriteResult =
  | {
      kind: "saved" | "unchanged" | "deleted";
      revision: number;
      updatedAt: number;
    }
  | { kind: "conflict"; revision: number; updatedAt: number; name: string }
  | { kind: "not-found" | "id-taken" | "project-limit" | "storage-full" };

/**
 * The most one owner may keep: live projects, and the bytes of their current versions, with the
 * person's own newest one where a key saved the current.
 */
export interface Limits {
  projects: number;
  bytes: number;
}

/** What one owner's live projects come to. */
export interface Usage {
  projects: number;
  bytes: number;
}

/** What the API does with projects: over all of them, or over one owner's only. */
export interface Projects {
  list(): ProjectSummary[];
  get(id: string): ProjectHead | undefined;
  put(
    id: string,
    name: string,
    projectJson: string,
    baseRevision: number
  ): WriteResult;
  remove(id: string, baseRevision: number): WriteResult;
  revisions(id: string): RevisionSummary[] | undefined;
  revision(id: string, revision: number): StoredRevision | undefined;
}

/**
 * Whose projects a query sees: an owner's id with that owner's limits, and whether an API key of
 * theirs is asking; or null for everyone's.
 */
type Scope = { owner: string; limits: Limits; byKey: boolean } | null;

/**
 * Each live project's newest version saved from a browser session, which is never pruned: what an
 * API key has saved over it can always be undone. With `mine`, one owner's projects only.
 */
const personsOwn = (mine: string) =>
  `SELECT k.id, MAX(k.revision) FROM revisions k JOIN projects q ON q.id = k.id
   WHERE k.by_key = 0 AND q.deleted_at IS NULL${mine} GROUP BY k.id`;

/** The condition that keeps a query to the scope, and its parameter. */
function owned(scope: Scope, column = "owner_id"): [string, string[]] {
  return scope ? [` AND ${column} = ?`, [scope.owner]] : ["", []];
}

export interface StoreOptions {
  /** Path of the SQLite file, or ":memory:". */
  file: string;
  /** The clock, in ms since the epoch (tests replace it). */
  now?: () => number;
  /** Replaces parts of `DEFAULT_RETENTION` (tests use small caps). */
  retention?: Partial<RetentionPolicy>;
  /** Replaces `OWNER_HISTORY_BYTES` (tests use a small one). */
  ownerBytes?: number;
}

/**
 * Each entry takes the database from version i to i + 1. Append only: a deployed
 * migration is never edited.
 */
const MIGRATIONS: readonly string[] = [
  `CREATE TABLE projects (
     id TEXT PRIMARY KEY,
     revision INTEGER NOT NULL,
     name TEXT NOT NULL,
     updated_at INTEGER NOT NULL,
     deleted_at INTEGER
   ) WITHOUT ROWID;
   CREATE TABLE revisions (
     id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     revision INTEGER NOT NULL,
     name TEXT NOT NULL,
     updated_at INTEGER NOT NULL,
     size INTEGER NOT NULL,
     hash TEXT NOT NULL,
     body TEXT NOT NULL,
     PRIMARY KEY (id, revision)
   ) WITHOUT ROWID;
   CREATE INDEX projects_deleted_at ON projects (deleted_at) WHERE deleted_at IS NOT NULL;`,
  `CREATE TABLE users (
     id TEXT PRIMARY KEY,
     username TEXT NOT NULL UNIQUE COLLATE NOCASE,
     admin INTEGER NOT NULL,
     blocked INTEGER NOT NULL DEFAULT 0,
     password TEXT,
     created_at INTEGER NOT NULL,
     last_seen INTEGER
   ) WITHOUT ROWID;
   CREATE TABLE logins (
     provider TEXT NOT NULL,
     subject TEXT NOT NULL,
     user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     name TEXT NOT NULL,
     PRIMARY KEY (provider, subject),
     UNIQUE (user_id, provider)
   ) WITHOUT ROWID;
   CREATE TABLE sessions (
     token_hash TEXT PRIMARY KEY,
     user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     created_at INTEGER NOT NULL,
     expires_at INTEGER NOT NULL
   ) WITHOUT ROWID;
   CREATE INDEX sessions_user ON sessions (user_id);
   CREATE TABLE invites (
     id TEXT PRIMARY KEY,
     token_hash TEXT NOT NULL UNIQUE,
     kind TEXT NOT NULL CHECK (kind IN ('join', 'reset')),
     user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
     admin INTEGER NOT NULL,
     bootstrap INTEGER NOT NULL,
     created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
     created_at INTEGER NOT NULL,
     expires_at INTEGER NOT NULL
   ) WITHOUT ROWID;
   CREATE TABLE oauth_flows (
     state_hash TEXT PRIMARY KEY,
     browser_hash TEXT NOT NULL,
     provider TEXT NOT NULL,
     purpose TEXT NOT NULL,
     verifier TEXT NOT NULL,
     user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
     invite_hash TEXT,
     username TEXT,
     expires_at INTEGER NOT NULL
   ) WITHOUT ROWID;
   CREATE TABLE api_keys (
     id TEXT NOT NULL UNIQUE,
     user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     name TEXT NOT NULL,
     scope TEXT NOT NULL CHECK (scope IN ('read', 'write')),
     token_hash TEXT NOT NULL UNIQUE,
     last4 TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     last_used INTEGER
   );
   CREATE INDEX api_keys_user ON api_keys (user_id);
   ALTER TABLE revisions ADD COLUMN by_key INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE projects ADD COLUMN owner_id TEXT REFERENCES users(id);
   CREATE INDEX projects_owner ON projects (owner_id);`,
];

/** The copy made of a database before it gets the accounts tables, which an older server can't open. */
const BACKUP_NAME = "projects-before-v2.sqlite";

/**
 * Leaves the database's files readable by the server's own user only: they hold everyone's
 * projects and password hashes. Returns those it wasn't permitted to change.
 */
function restrict(file: string): string[] {
  const files = [file, `${file}-wal`, `${file}-shm`];
  files.push(join(dirname(file), BACKUP_NAME));
  return files.filter((each) => {
    try {
      chmodSync(each, 0o600);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "ENOENT";
    }
  });
}

/**
 * The hash of a project's stored text, which is what's compared to tell a save from a repeat of
 * the head. The client sends the text `JSON.stringify` gives, so a repeat is byte-equal.
 */
export function contentHash(projectJson: string): string {
  return createHash("sha256").update(projectJson).digest("hex");
}

interface ProjectRow {
  id: string;
  name: string;
  revision: number;
  updated_at: number;
  deleted_at: number | null;
  owner_id: string | null;
}

/**
 * Projects and their revisions in one SQLite file. Every method is synchronous (node:sqlite
 * is), and every write runs in a transaction, so two saves of one revision can't both win.
 * Its own methods see every project; `ownedBy()` gives the same ones over one owner's only.
 * The accounts tables live in the same file and are read and written by `auth/accounts.ts`.
 */
export class ProjectStore implements Projects {
  readonly #db: DatabaseSync;
  readonly #now: () => number;
  readonly #retention: RetentionPolicy;
  readonly #ownerBytes: number;
  readonly #statements: Record<string, StatementSync> = {};
  /** The copy made of the database before it was migrated, if this opening made one. */
  backup: string | undefined;
  /** The database's files that others may still read: changing them wasn't permitted. */
  readonly unrestricted: readonly string[];

  constructor(options: StoreOptions) {
    this.#now = options.now ?? Date.now;
    this.#retention = { ...DEFAULT_RETENTION, ...options.retention };
    this.#ownerBytes = options.ownerBytes ?? OWNER_HISTORY_BYTES;
    this.#db = new DatabaseSync(options.file);
    // Only a database with no tables yet can change it (else it needs a VACUUM), so a file an
    // earlier server made without it stays as it is. Before WAL, which writes the header.
    const fresh = this.#db
      .prepare("SELECT count(*) AS n FROM sqlite_master")
      .get() as { n: number };
    if (fresh.n === 0) this.#db.exec("PRAGMA auto_vacuum = INCREMENTAL");
    this.#db.exec("PRAGMA journal_mode = WAL");
    this.#db.exec("PRAGMA synchronous = NORMAL");
    this.#db.exec("PRAGMA foreign_keys = ON");
    this.#db.exec("PRAGMA busy_timeout = 5000");
    this.#migrate(options.file);
    // After WAL and any copy have made their files.
    this.unrestricted =
      options.file === ":memory:" ? [] : restrict(options.file);
  }

  close(): void {
    this.#db.close();
  }

  statement(sql: string): StatementSync {
    return (this.#statements[sql] ??= this.#db.prepare(sql));
  }

  transaction<T>(work: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  #version(): number {
    const row = this.statement(
      "SELECT value FROM meta WHERE key = 'user_version'"
    ).get() as { value: string } | undefined;
    return row ? Number(row.value) : 0;
  }

  #migrate(file: string): void {
    this.#db.exec(
      "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID"
    );
    const current = this.#version();
    if (current > MIGRATIONS.length) {
      throw new Error(
        `the database is version ${current}, newer than this server (${MIGRATIONS.length})`
      );
    }
    if (current === 1 && file !== ":memory:") this.#copyBeforeAccounts(file);
    for (let version = current; version < MIGRATIONS.length; version++) {
      this.transaction(() => {
        // Another process (admin-link.ts) may have done it while this one waited for the lock.
        if (this.#version() !== version) return;
        this.#db.exec(MIGRATIONS[version]);
        this.statement(
          "INSERT OR REPLACE INTO meta (key, value) VALUES ('user_version', ?)"
        ).run(String(version + 1));
      });
    }
  }

  /** A consistent copy beside a database that holds projects, kept if one is there already. */
  #copyBeforeAccounts(file: string): void {
    const copy = join(dirname(file), BACKUP_NAME);
    if (existsSync(copy)) return;
    if (!this.statement("SELECT 1 FROM projects LIMIT 1").get()) return;
    // Under another name until it's whole, so a copy cut short isn't taken for one.
    const partial = `${copy}.${process.pid}.partial`;
    rmSync(partial, { force: true });
    this.statement("VACUUM INTO ?").run(partial);
    renameSync(partial, copy);
    this.backup = copy;
  }

  #head(id: string, scope: Scope): ProjectRow | undefined {
    const [mine, owner] = owned(scope);
    return this.statement(
      `SELECT id, name, revision, updated_at, deleted_at, owner_id FROM projects WHERE id = ?${mine}`
    ).get(id, ...owner) as ProjectRow | undefined;
  }

  /**
   * These methods over one owner's projects only, with that owner's limits on saving. `byKey`
   * marks what is saved as an API key's doing rather than the person's.
   */
  ownedBy(owner: string, limits: Limits, byKey = false): Projects {
    const scope = { owner, limits, byKey };
    return {
      list: () => this.#list(scope),
      get: (id) => this.#get(id, scope),
      put: (id, name, projectJson, baseRevision) =>
        this.#put(id, name, projectJson, baseRevision, scope),
      remove: (id, baseRevision) => this.#remove(id, baseRevision, scope),
      revisions: (id) => this.#revisions(id, scope),
      revision: (id, revision) => this.#revision(id, revision, scope),
    };
  }

  /** Every project, tombstones too, most recently changed first. */
  list(): ProjectSummary[] {
    return this.#list(null);
  }

  /** A project as it stands now, or undefined if it was never stored (or purged). */
  get(id: string): ProjectHead | undefined {
    return this.#get(id, null);
  }

  /**
   * Saves `projectJson`, the project's JSON text, as revision `baseRevision + 1`. `baseRevision` 0
   * creates; else it must be the head's (a tombstone's, which revives it). The same text and name
   * as the live head saves nothing and reports the head. Older revisions the retention policy
   * drops go in the same transaction.
   */
  put(
    id: string,
    name: string,
    projectJson: string,
    baseRevision: number
  ): WriteResult {
    return this.#put(id, name, projectJson, baseRevision, null);
  }

  /**
   * Turns a project into a tombstone one revision on, so a browser still holding the old
   * revision can't save over the deletion. Its revisions stay until the purge.
   */
  remove(id: string, baseRevision: number): WriteResult {
    return this.#remove(id, baseRevision, null);
  }

  /** The revisions the retention policy keeps, newest first, or undefined if the project is unknown. */
  revisions(id: string): RevisionSummary[] | undefined {
    return this.#revisions(id, null);
  }

  revision(id: string, revision: number): StoredRevision | undefined {
    return this.#revision(id, revision, null);
  }

  #list(scope: Scope): ProjectSummary[] {
    const [mine, owner] = owned(scope, "p.owner_id");
    const rows = this.statement(
      `SELECT p.id, p.name, p.revision, p.updated_at, p.deleted_at, COALESCE(r.size, 0) AS size
       FROM projects p LEFT JOIN revisions r ON r.id = p.id AND r.revision = p.revision
       WHERE TRUE${mine}
       ORDER BY p.updated_at DESC, p.id`
    ).all(...owner) as unknown as (ProjectRow & { size: number })[];
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      revision: row.revision,
      updatedAt: row.updated_at,
      deleted: row.deleted_at !== null,
      size: row.size,
    }));
  }

  #get(id: string, scope: Scope): ProjectHead | undefined {
    const [mine, owner] = owned(scope, "p.owner_id");
    const row = this.statement(
      `SELECT p.id, p.name, p.revision, p.updated_at, p.deleted_at, r.body
       FROM projects p LEFT JOIN revisions r ON r.id = p.id AND r.revision = p.revision
       WHERE p.id = ?${mine}`
    ).get(id, ...owner) as (ProjectRow & { body: string | null }) | undefined;
    if (!row) return undefined;
    const deleted = row.deleted_at !== null;
    return {
      id: row.id,
      name: row.name,
      revision: row.revision,
      updatedAt: row.updated_at,
      deleted,
      body: deleted ? null : row.body,
    };
  }

  #put(
    id: string,
    name: string,
    projectJson: string,
    baseRevision: number,
    scope: Scope
  ): WriteResult {
    const hash = contentHash(projectJson);
    const size = Buffer.byteLength(projectJson);
    let pruned = 0;
    const result = this.transaction((): WriteResult => {
      const now = this.#now();
      // Looked up among everyone's: an id is taken whoever has it.
      const head = this.#head(id, null);
      if (head && scope && head.owner_id !== scope.owner)
        return { kind: "id-taken" };
      if (!head) {
        if (baseRevision !== 0) return { kind: "not-found" };
      } else if (baseRevision !== head.revision) {
        return {
          kind: "conflict",
          revision: head.revision,
          updatedAt: head.updated_at,
          name: head.name,
        };
      }
      const live = head !== undefined && head.deleted_at === null;
      const current = live
        ? (this.statement(
            "SELECT hash, size, by_key FROM revisions WHERE id = ? AND revision = ?"
          ).get(id, head.revision) as
            | { hash: string; size: number; by_key: number }
            | undefined)
        : undefined;
      if (live && head.name === name && current?.hash === hash)
        return {
          kind: "unchanged",
          revision: head.revision,
          updatedAt: head.updated_at,
        };
      if (scope) {
        const usage = this.usage(scope.owner);
        if (!live && usage.projects >= scope.limits.projects)
          return { kind: "project-limit" };
        // What this project counts for, now and after: its current version, and under a key's
        // the person's own newest, which is kept beside it.
        const own = this.statement(
          "SELECT size FROM revisions WHERE id = ? AND by_key = 0 ORDER BY revision DESC LIMIT 1"
        ).get(id) as { size: number } | undefined;
        const kept = own?.size ?? 0;
        const before = current ? current.size + (current.by_key ? kept : 0) : 0;
        const after = size + (scope.byKey ? kept : 0);
        // A save that doesn't grow the total goes through even over a limit since lowered.
        if (after > before && usage.bytes - before + after > scope.limits.bytes)
          return { kind: "storage-full" };
      }
      const revision = head ? head.revision + 1 : 1;
      if (head) {
        this.statement(
          "UPDATE projects SET revision = ?, name = ?, updated_at = ?, deleted_at = NULL WHERE id = ?"
        ).run(revision, name, now, id);
      } else {
        this.statement(
          "INSERT INTO projects (id, revision, name, updated_at, deleted_at, owner_id) VALUES (?, ?, ?, ?, NULL, ?)"
        ).run(id, revision, name, now, scope?.owner ?? null);
      }
      this.statement(
        "INSERT INTO revisions (id, revision, name, updated_at, size, by_key, hash, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      ).run(
        id,
        revision,
        name,
        now,
        size,
        scope?.byKey ? 1 : 0,
        hash,
        projectJson
      );
      pruned = this.#prune(id, now) + this.#pruneTotal(scope);
      return { kind: "saved", revision, updatedAt: now };
    });
    if (pruned > 0) this.#reclaim();
    return result;
  }

  /** Drops the project's revisions the policy doesn't keep; returns how many went. */
  #prune(id: string, now: number): number {
    const { newest, hourlyHours, dailyDays, projectBytes } = this.#retention;
    const rows = this.statement(
      "SELECT revision, updated_at, size, by_key FROM revisions WHERE id = ? ORDER BY revision DESC"
    ).all(id) as unknown as {
      revision: number;
      updated_at: number;
      size: number;
      by_key: number;
    }[];
    // The person's own newest: the head, unless a key has saved since. It stays, and stands
    // outside the byte cap.
    const own = rows.findIndex((row) => row.by_key === 0);
    const kept = new Array<boolean>(rows.length).fill(false);
    const hours = new Set<number>();
    const days = new Set<number>();
    rows.forEach((row, index) => {
      // Index 0 is the head. A bucket's first row seen, going back in time, is its newest.
      let keep = index < Math.max(newest, 1);
      const age = now - row.updated_at;
      if (age < hourlyHours * HOUR_MS) {
        const hour = Math.floor(row.updated_at / HOUR_MS);
        if (!hours.has(hour)) {
          hours.add(hour);
          keep = true;
        }
      }
      if (age < dailyDays * DAY_MS) {
        const day = Math.floor(row.updated_at / DAY_MS);
        if (!days.has(day)) {
          days.add(day);
          keep = true;
        }
      }
      kept[index] = keep;
    });
    if (own >= 0) kept[own] = true;
    let bytes = 0;
    for (let index = 1; index < rows.length; index++)
      if (kept[index] && index !== own) bytes += rows[index].size;
    for (
      let index = rows.length - 1;
      index > 0 && bytes > projectBytes;
      index--
    ) {
      if (!kept[index] || index === own) continue;
      kept[index] = false;
      bytes -= rows[index].size;
    }
    const drop = this.statement(
      "DELETE FROM revisions WHERE id = ? AND revision = ?"
    );
    let dropped = 0;
    rows.forEach((row, index) => {
      if (kept[index]) return;
      drop.run(id, row.revision);
      dropped++;
    });
    return dropped;
  }

  /**
   * Keeps the non-head revisions within their cap, oldest first, leaving each live project's
   * `personsOwn`; returns how many went. The cap
   * is the database's over every project, or the owner's over theirs, so that with accounts one
   * busy person doesn't push out everybody else's history. An owner's deleted projects count in
   * full: their last content goes too when it must, leaving the tombstone, or saving and deleting
   * over and over would fill the disk past every limit.
   */
  #pruneTotal(scope: Scope): number {
    const cap = scope ? this.#ownerBytes : this.#retention.totalBytes;
    // A tombstone is one revision past its content, so none of a deleted project's is its head.
    const prunable =
      (scope
        ? "revisions r JOIN projects p ON p.id = r.id WHERE p.owner_id = ? AND r.revision <> p.revision"
        : "revisions r WHERE r.revision < (SELECT MAX(m.revision) FROM revisions m WHERE m.id = r.id)") +
      ` AND (r.id, r.revision) NOT IN (${personsOwn(
        scope ? " AND q.owner_id = ?" : ""
      )})`;
    const params = scope ? [scope.owner, scope.owner] : [];
    let bytes = Number(
      (
        this.statement(
          `SELECT COALESCE(SUM(r.size), 0) AS bytes FROM ${prunable}`
        ).get(...params) as {
          bytes: number;
        }
      ).bytes
    );
    if (bytes <= cap) return 0;
    const rows = this.statement(
      `SELECT r.id, r.revision, r.size FROM ${prunable} ORDER BY r.updated_at, r.id, r.revision`
    ).all(...params) as unknown as {
      id: string;
      revision: number;
      size: number;
    }[];
    const drop = this.statement(
      "DELETE FROM revisions WHERE id = ? AND revision = ?"
    );
    let dropped = 0;
    for (const row of rows) {
      if (bytes <= cap) break;
      drop.run(row.id, row.revision);
      bytes -= row.size;
      dropped++;
    }
    return dropped;
  }

  /** Gives the pages pruning or purging freed back to the file (it's `auto_vacuum = INCREMENTAL`). */
  #reclaim(): void {
    this.#db.exec("PRAGMA incremental_vacuum");
  }

  #remove(id: string, baseRevision: number, scope: Scope): WriteResult {
    let pruned = 0;
    const result = this.transaction((): WriteResult => {
      const head = this.#head(id, scope);
      if (!head) return { kind: "not-found" };
      if (baseRevision !== head.revision) {
        return {
          kind: "conflict",
          revision: head.revision,
          updatedAt: head.updated_at,
          name: head.name,
        };
      }
      if (head.deleted_at !== null)
        return {
          kind: "deleted",
          revision: head.revision,
          updatedAt: head.updated_at,
        };
      const now = this.#now();
      const revision = head.revision + 1;
      this.statement(
        "UPDATE projects SET revision = ?, updated_at = ?, deleted_at = ? WHERE id = ?"
      ).run(revision, now, now, id);
      // Deleting moves content into what the owner's cap counts, and adds a tombstone.
      if (scope)
        pruned = this.#pruneTombstones(scope.owner) + this.#pruneTotal(scope);
      return { kind: "deleted", revision, updatedAt: now };
    });
    if (pruned > 0) this.#reclaim();
    return result;
  }

  /** Drops an owner's tombstones past the newest `OWNER_TOMBSTONES`; returns how many went. */
  #pruneTombstones(owner: string): number {
    return Number(
      this.statement(
        `DELETE FROM projects WHERE id IN (
           SELECT id FROM projects WHERE owner_id = ? AND deleted_at IS NOT NULL
           ORDER BY deleted_at DESC, id LIMIT -1 OFFSET ?
         )`
      ).run(owner, OWNER_TOMBSTONES).changes
    );
  }

  #revisions(id: string, scope: Scope): RevisionSummary[] | undefined {
    if (!this.#head(id, scope)) return undefined;
    const [mine, owner] = owned(scope, "p.owner_id");
    const rows = this.statement(
      `SELECT r.revision, r.name, r.updated_at, r.size, r.by_key
       FROM revisions r JOIN projects p ON p.id = r.id
       WHERE r.id = ?${mine} ORDER BY r.revision DESC`
    ).all(id, ...owner) as unknown as {
      revision: number;
      name: string;
      updated_at: number;
      size: number;
      by_key: number;
    }[];
    return rows.map((row) => ({
      revision: row.revision,
      name: row.name,
      updatedAt: row.updated_at,
      size: row.size,
      // Without accounts there are no keys to speak of.
      ...(scope && row.by_key ? { byKey: true as const } : {}),
    }));
  }

  #revision(
    id: string,
    revision: number,
    scope: Scope
  ): StoredRevision | undefined {
    const [mine, owner] = owned(scope, "p.owner_id");
    const row = this.statement(
      `SELECT r.id, r.revision, r.name, r.updated_at, r.body
       FROM revisions r JOIN projects p ON p.id = r.id
       WHERE r.id = ? AND r.revision = ?${mine}`
    ).get(id, revision, ...owner) as unknown as
      | {
          id: string;
          revision: number;
          name: string;
          updated_at: number;
          body: string;
        }
      | undefined;
    if (!row) return undefined;
    return {
      id: row.id,
      name: row.name,
      revision: row.revision,
      updatedAt: row.updated_at,
      body: row.body,
    };
  }

  /**
   * What an owner's live projects come to: their current versions, and under each that a key
   * saved, the person's own newest.
   */
  usage(owner: string): Usage {
    return this.statement(
      `SELECT count(*) AS projects, COALESCE(SUM(r.size + CASE WHEN r.by_key = 0 THEN 0 ELSE COALESCE(
         (SELECT k.size FROM revisions k WHERE k.id = p.id AND k.by_key = 0 ORDER BY k.revision DESC LIMIT 1), 0
       ) END), 0) AS bytes
       FROM projects p JOIN revisions r ON r.id = p.id AND r.revision = p.revision
       WHERE p.owner_id = ? AND p.deleted_at IS NULL`
    ).get(owner) as unknown as Usage;
  }

  // The three below are part of changes to accounts, and run inside the caller's transaction.

  /** Gives every project without an owner to this one. */
  claimOwnerless(owner: string): void {
    this.statement(
      "UPDATE projects SET owner_id = ? WHERE owner_id IS NULL"
    ).run(owner);
  }

  /** Moves an owner's projects, tombstones too, to another. */
  transferOwned(from: string, to: string): void {
    this.statement("UPDATE projects SET owner_id = ? WHERE owner_id = ?").run(
      to,
      from
    );
  }

  /** Drops an owner's projects for good, with their revisions. */
  deleteOwned(owner: string): void {
    this.statement("DELETE FROM projects WHERE owner_id = ?").run(owner);
  }

  /** Drops tombstones older than 90 days, with their revisions; returns how many went. */
  purge(): number {
    const before = this.#now() - TOMBSTONE_DAYS * DAY_MS;
    const purged = this.transaction(() =>
      Number(
        this.statement(
          "DELETE FROM projects WHERE deleted_at IS NOT NULL AND deleted_at < ?"
        ).run(before).changes
      )
    );
    if (purged > 0) this.#reclaim();
    return purged;
  }
}
