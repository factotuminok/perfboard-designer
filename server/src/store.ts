import { createHash } from "node:crypto";
import { DatabaseSync, type StatementSync } from "node:sqlite";

/** How long a deleted project's tombstone is kept so other browsers can drop it. */
export const TOMBSTONE_DAYS = 90;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MIB = 1024 * 1024;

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
  /** Most bytes of non-head revisions the whole database keeps; the oldest, across projects, go first. */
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
}

export interface StoredRevision {
  id: string;
  name: string;
  revision: number;
  updatedAt: number;
  body: string;
}

/** What a save or a delete did; `conflict` carries the head the caller must fetch. */
export type WriteResult =
  | {
      kind: "saved" | "unchanged" | "deleted";
      revision: number;
      updatedAt: number;
    }
  | { kind: "conflict"; revision: number; updatedAt: number; name: string }
  | { kind: "not-found" };

export interface StoreOptions {
  /** Path of the SQLite file, or ":memory:". */
  file: string;
  /** The clock, in ms since the epoch (tests replace it). */
  now?: () => number;
  /** Replaces parts of `DEFAULT_RETENTION` (tests use small caps). */
  retention?: Partial<RetentionPolicy>;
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
];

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
}

/**
 * Projects and their revisions in one SQLite file. Every method is synchronous (node:sqlite
 * is), and every write runs in a transaction, so two saves of one revision can't both win.
 */
export class ProjectStore {
  readonly #db: DatabaseSync;
  readonly #now: () => number;
  readonly #retention: RetentionPolicy;
  readonly #statements: Record<string, StatementSync> = {};

  constructor(options: StoreOptions) {
    this.#now = options.now ?? Date.now;
    this.#retention = { ...DEFAULT_RETENTION, ...options.retention };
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
    this.#migrate();
  }

  close(): void {
    this.#db.close();
  }

  #statement(sql: string): StatementSync {
    return (this.#statements[sql] ??= this.#db.prepare(sql));
  }

  #transaction<T>(work: () => T): T {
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

  #migrate(): void {
    this.#db.exec(
      "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID"
    );
    const row = this.#statement(
      "SELECT value FROM meta WHERE key = 'user_version'"
    ).get() as { value: string } | undefined;
    const current = row ? Number(row.value) : 0;
    if (current > MIGRATIONS.length) {
      throw new Error(
        `the database is version ${current}, newer than this server (${MIGRATIONS.length})`
      );
    }
    for (let version = current; version < MIGRATIONS.length; version++) {
      this.#transaction(() => {
        this.#db.exec(MIGRATIONS[version]);
        this.#statement(
          "INSERT OR REPLACE INTO meta (key, value) VALUES ('user_version', ?)"
        ).run(String(version + 1));
      });
    }
  }

  #head(id: string): ProjectRow | undefined {
    return this.#statement(
      "SELECT id, name, revision, updated_at, deleted_at FROM projects WHERE id = ?"
    ).get(id) as ProjectRow | undefined;
  }

  /** Every project, tombstones too, most recently changed first. */
  list(): ProjectSummary[] {
    const rows = this.#statement(
      `SELECT p.id, p.name, p.revision, p.updated_at, p.deleted_at, COALESCE(r.size, 0) AS size
       FROM projects p LEFT JOIN revisions r ON r.id = p.id AND r.revision = p.revision
       ORDER BY p.updated_at DESC, p.id`
    ).all() as unknown as (ProjectRow & { size: number })[];
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      revision: row.revision,
      updatedAt: row.updated_at,
      deleted: row.deleted_at !== null,
      size: row.size,
    }));
  }

  /** A project as it stands now, or undefined if it was never stored (or purged). */
  get(id: string): ProjectHead | undefined {
    const row = this.#head(id);
    if (!row) return undefined;
    const deleted = row.deleted_at !== null;
    const content = deleted
      ? undefined
      : (this.#statement(
          "SELECT body FROM revisions WHERE id = ? AND revision = ?"
        ).get(id, row.revision) as { body: string } | undefined);
    return {
      id: row.id,
      name: row.name,
      revision: row.revision,
      updatedAt: row.updated_at,
      deleted,
      body: content?.body ?? null,
    };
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
    const hash = contentHash(projectJson);
    const size = Buffer.byteLength(projectJson);
    let pruned = 0;
    const result = this.#transaction((): WriteResult => {
      const now = this.#now();
      const head = this.#head(id);
      let revision: number;
      if (!head) {
        if (baseRevision !== 0) return { kind: "not-found" };
        revision = 1;
        this.#statement(
          "INSERT INTO projects (id, revision, name, updated_at, deleted_at) VALUES (?, ?, ?, ?, NULL)"
        ).run(id, revision, name, now);
      } else {
        if (baseRevision !== head.revision) {
          return {
            kind: "conflict",
            revision: head.revision,
            updatedAt: head.updated_at,
            name: head.name,
          };
        }
        if (head.deleted_at === null && head.name === name) {
          const current = this.#statement(
            "SELECT hash FROM revisions WHERE id = ? AND revision = ?"
          ).get(id, head.revision) as { hash: string } | undefined;
          if (current?.hash === hash)
            return {
              kind: "unchanged",
              revision: head.revision,
              updatedAt: head.updated_at,
            };
        }
        revision = head.revision + 1;
        this.#statement(
          "UPDATE projects SET revision = ?, name = ?, updated_at = ?, deleted_at = NULL WHERE id = ?"
        ).run(revision, name, now, id);
      }
      this.#statement(
        "INSERT INTO revisions (id, revision, name, updated_at, size, hash, body) VALUES (?, ?, ?, ?, ?, ?, ?)"
      ).run(id, revision, name, now, size, hash, projectJson);
      pruned = this.#prune(id, now) + this.#pruneTotal();
      return { kind: "saved", revision, updatedAt: now };
    });
    if (pruned > 0) this.#reclaim();
    return result;
  }

  /** Drops the project's revisions the policy doesn't keep; returns how many went. */
  #prune(id: string, now: number): number {
    const { newest, hourlyHours, dailyDays, projectBytes } = this.#retention;
    const rows = this.#statement(
      "SELECT revision, updated_at, size FROM revisions WHERE id = ? ORDER BY revision DESC"
    ).all(id) as unknown as {
      revision: number;
      updated_at: number;
      size: number;
    }[];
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
    let bytes = 0;
    for (let index = 1; index < rows.length; index++)
      if (kept[index]) bytes += rows[index].size;
    for (
      let index = rows.length - 1;
      index > 0 && bytes > projectBytes;
      index--
    ) {
      if (!kept[index]) continue;
      kept[index] = false;
      bytes -= rows[index].size;
    }
    const drop = this.#statement(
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

  /** Keeps every project's non-head revisions within the database cap, oldest first; returns how many went. */
  #pruneTotal(): number {
    const older =
      "r.revision < (SELECT MAX(m.revision) FROM revisions m WHERE m.id = r.id)";
    let bytes = Number(
      (
        this.#statement(
          `SELECT COALESCE(SUM(r.size), 0) AS bytes FROM revisions r WHERE ${older}`
        ).get() as {
          bytes: number;
        }
      ).bytes
    );
    if (bytes <= this.#retention.totalBytes) return 0;
    const rows = this.#statement(
      `SELECT r.id, r.revision, r.size FROM revisions r WHERE ${older} ORDER BY r.updated_at, r.id, r.revision`
    ).all() as unknown as { id: string; revision: number; size: number }[];
    const drop = this.#statement(
      "DELETE FROM revisions WHERE id = ? AND revision = ?"
    );
    let dropped = 0;
    for (const row of rows) {
      if (bytes <= this.#retention.totalBytes) break;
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

  /**
   * Turns a project into a tombstone one revision on, so a browser still holding the old
   * revision can't save over the deletion. Its revisions stay until the purge.
   */
  remove(id: string, baseRevision: number): WriteResult {
    return this.#transaction((): WriteResult => {
      const head = this.#head(id);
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
      this.#statement(
        "UPDATE projects SET revision = ?, updated_at = ?, deleted_at = ? WHERE id = ?"
      ).run(revision, now, now, id);
      return { kind: "deleted", revision, updatedAt: now };
    });
  }

  /** The revisions the retention policy keeps, newest first, or undefined if the project is unknown. */
  revisions(id: string): RevisionSummary[] | undefined {
    if (!this.#head(id)) return undefined;
    const rows = this.#statement(
      "SELECT revision, name, updated_at, size FROM revisions WHERE id = ? ORDER BY revision DESC"
    ).all(id) as unknown as {
      revision: number;
      name: string;
      updated_at: number;
      size: number;
    }[];
    return rows.map((row) => ({
      revision: row.revision,
      name: row.name,
      updatedAt: row.updated_at,
      size: row.size,
    }));
  }

  revision(id: string, revision: number): StoredRevision | undefined {
    const row = this.#statement(
      "SELECT id, revision, name, updated_at, body FROM revisions WHERE id = ? AND revision = ?"
    ).get(id, revision) as unknown as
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

  /** Drops tombstones older than 90 days, with their revisions; returns how many went. */
  purge(): number {
    const before = this.#now() - TOMBSTONE_DAYS * DAY_MS;
    const purged = this.#transaction(() =>
      Number(
        this.#statement(
          "DELETE FROM projects WHERE deleted_at IS NOT NULL AND deleted_at < ?"
        ).run(before).changes
      )
    );
    if (purged > 0) this.#reclaim();
    return purged;
  }
}
