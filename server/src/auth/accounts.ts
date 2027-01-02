/**
 * Users, their ways to sign in, sessions, invites and sign-ins under way, in the store's
 * database. Of every secret only its SHA-256 is kept. Each change is one transaction.
 */
import { randomBytes } from "node:crypto";
import type { ProjectStore } from "../store.ts";
import type { Provider } from "./settings.ts";
import { newToken, tokenHash } from "./tokens.ts";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
export const SESSION_MS = 30 * DAY_MS;
export const JOIN_INVITE_MS = 7 * DAY_MS;
export const RESET_INVITE_MS = DAY_MS;
export const FLOW_MS = 10 * 60 * 1000;
/** How often a key's use is noted. */
const KEY_SEEN_MS = 5 * 60 * 1000;
export const MAX_KEYS = 20;
export const MAX_KEY_NAME_LENGTH = 60;
const KEY_PATTERN = /^pbd_[A-Za-z0-9_-]{43}$/;

export const USERNAME_PATTERN = /^[a-z0-9][a-z0-9_-]{2,31}$/;

export interface User {
  id: string;
  username: string;
  admin: boolean;
  blocked: boolean;
  passwordHash: string | null;
}

export interface Login {
  provider: Provider;
  name: string;
}

/** A person as they see themselves. */
export interface Me {
  id: string;
  username: string;
  admin: boolean;
  hasPassword: boolean;
  logins: Login[];
}

export interface Session {
  user: User;
  tokenHash: string;
}

export type KeyScope = "read" | "write";

/** An API key as its person sees it: everything but the key itself. */
export interface ListedKey {
  id: string;
  name: string;
  scope: KeyScope;
  last4: string;
  createdAt: number;
  lastUsedAt: number | null;
}

/** Whom a request made by key is from, and what the key lets it do. */
export interface KeyCaller {
  user: User;
  name: string;
  scope: KeyScope;
}

/** A link that works once: to make an account, or to set a forgotten password. */
export type Invite =
  | { kind: "join"; admin: boolean; expiresAt: number }
  | { kind: "reset"; userId: string; username: string; expiresAt: number };

export interface NewInvite {
  id: string;
  token: string;
  expiresAt: number;
}

export interface Identity {
  provider: Provider;
  /** The provider's id for the person, which never changes. */
  subject: string;
  /** What the provider shows them as. */
  name: string;
}

export type Credential = { passwordHash: string } | Identity;

export type JoinResult =
  | { kind: "joined"; userId: string }
  | { kind: "invite-invalid" | "username-taken" | "login-taken" };

export type Flow = { provider: Provider; verifier: string } & (
  | { purpose: "sign-in" }
  | { purpose: "join"; inviteHash: string; username: string }
  | { purpose: "link"; userId: string }
);

export interface ListedUser extends Me {
  blocked: boolean;
  createdAt: number;
  lastSeenAt: number | null;
  projects: number;
  bytes: number;
}

export interface ListedInvite {
  id: string;
  admin: boolean;
  createdBy: string | null;
  createdAt: number;
  expiresAt: number;
}

export interface UserChange {
  blocked?: boolean;
  admin?: boolean;
}

interface UserRow {
  id: string;
  username: string;
  admin: number;
  blocked: number;
  password: string | null;
}

const USER_COLUMNS = "u.id, u.username, u.admin, u.blocked, u.password";

const toUser = (row: UserRow): User => ({
  id: row.id,
  username: row.username,
  admin: row.admin === 1,
  blocked: row.blocked === 1,
  passwordHash: row.password,
});

const newId = () => randomBytes(16).toString("base64url");

export class Accounts {
  readonly #store: ProjectStore;
  readonly #now: () => number;

  constructor(store: ProjectStore, now: () => number = Date.now) {
    this.#store = store;
    this.#now = now;
  }

  #sql(sql: string) {
    return this.#store.statement(sql);
  }

  user(id: string): User | undefined {
    const row = this.#sql(
      `SELECT ${USER_COLUMNS} FROM users u WHERE u.id = ?`
    ).get(id) as unknown as UserRow | undefined;
    return row && toUser(row);
  }

  userByName(username: string): User | undefined {
    const row = this.#sql(
      `SELECT ${USER_COLUMNS} FROM users u WHERE u.username = ?`
    ).get(username) as unknown as UserRow | undefined;
    return row && toUser(row);
  }

  logins(userId: string): Login[] {
    return this.#sql(
      "SELECT provider, name FROM logins WHERE user_id = ? ORDER BY provider"
    )
      .all(userId)
      .map((row) => ({ ...row } as unknown as Login));
  }

  me({ id, username, admin, passwordHash }: User): Me {
    return {
      id,
      username,
      admin,
      hasPassword: passwordHash !== null,
      logins: this.logins(id),
    };
  }

  /** Whose account this Discord or GitHub one signs in to, keeping the name it now shows. */
  signInWith({ provider, subject, name }: Identity): User | undefined {
    this.#sql(
      "UPDATE logins SET name = ? WHERE provider = ? AND subject = ?"
    ).run(name, provider, subject);
    return this.#loginOwner(provider, subject);
  }

  #loginOwner(provider: Provider, subject: string): User | undefined {
    const row = this.#sql(
      `SELECT ${USER_COLUMNS} FROM logins l JOIN users u ON u.id = l.user_id
       WHERE l.provider = ? AND l.subject = ?`
    ).get(provider, subject) as unknown as UserRow | undefined;
    return row && toUser(row);
  }

  /** A new session's token, which is nowhere else after this. */
  startSession(userId: string): string {
    const token = newToken();
    const now = this.#now();
    this.#sql(
      "INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)"
    ).run(tokenHash(token), userId, now, now + SESSION_MS);
    this.#seen(userId, now);
    return token;
  }

  /** The session a token is for, if it still runs. A blocked user's is the caller's to refuse. */
  session(token: string): Session | undefined {
    const hash = tokenHash(token);
    const now = this.#now();
    const row = this.#sql(
      `SELECT ${USER_COLUMNS}, u.last_seen FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ?`
    ).get(hash, now) as unknown as
      | (UserRow & { last_seen: number | null })
      | undefined;
    if (!row) return undefined;
    // Hourly is near enough, and spares a write on every request.
    if (row.last_seen === null || now - row.last_seen >= HOUR_MS)
      this.#seen(row.id, now);
    return { user: toUser(row), tokenHash: hash };
  }

  #seen(userId: string, now: number): void {
    this.#sql("UPDATE users SET last_seen = ? WHERE id = ?").run(now, userId);
  }

  endSession(token: string): void {
    this.#sql("DELETE FROM sessions WHERE token_hash = ?").run(
      tokenHash(token)
    );
  }

  /** Ends a user's sessions, but for the one named. */
  endSessions(userId: string, keepHash = ""): void {
    this.#sql("DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?").run(
      userId,
      keepHash
    );
  }

  /** A new key of a user's, unless they have as many as they may. The key is nowhere else after this. */
  createKey(
    userId: string,
    name: string,
    scope: KeyScope
  ): (ListedKey & { key: string }) | "key-limit" {
    return this.#store.transaction(() => {
      const { n } = this.#sql(
        "SELECT count(*) AS n FROM api_keys WHERE user_id = ?"
      ).get(userId) as { n: number };
      if (n >= MAX_KEYS) return "key-limit";
      const key = `pbd_${newToken()}`;
      const listed: ListedKey = {
        id: newId(),
        name,
        scope,
        last4: key.slice(-4),
        createdAt: this.#now(),
        lastUsedAt: null,
      };
      this.#sql(
        "INSERT INTO api_keys (id, user_id, name, scope, token_hash, last4, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
      ).run(
        listed.id,
        userId,
        name,
        scope,
        tokenHash(key),
        listed.last4,
        listed.createdAt
      );
      return { key, ...listed };
    });
  }

  /** A user's keys, newest first. */
  keys(userId: string): ListedKey[] {
    return this.#sql(
      `SELECT id, name, scope, last4, created_at AS createdAt, last_used AS lastUsedAt
       FROM api_keys WHERE user_id = ? ORDER BY created_at DESC, rowid DESC`
    )
      .all(userId)
      .map((row) => ({ ...row } as unknown as ListedKey));
  }

  /** Deletes a key of this user's; another's, or none, is left as it is. */
  deleteKey(userId: string, id: string): void {
    this.#sql("DELETE FROM api_keys WHERE id = ? AND user_id = ?").run(
      id,
      userId
    );
  }

  /** Whose key this is, if it is one. A blocked person's is the caller's to refuse. */
  key(key: string): KeyCaller | undefined {
    if (!KEY_PATTERN.test(key)) return undefined;
    const hash = tokenHash(key);
    const row = this.#sql(
      `SELECT ${USER_COLUMNS}, k.name AS key_name, k.scope, k.last_used
       FROM api_keys k JOIN users u ON u.id = k.user_id WHERE k.token_hash = ?`
    ).get(hash) as unknown as
      | (UserRow & {
          key_name: string;
          scope: KeyScope;
          last_used: number | null;
        })
      | undefined;
    if (!row) return undefined;
    const now = this.#now();
    if (row.last_used === null || now - row.last_used >= KEY_SEEN_MS)
      this.#sql("UPDATE api_keys SET last_used = ? WHERE token_hash = ?").run(
        now,
        hash
      );
    return { user: toUser(row), name: row.key_name, scope: row.scope };
  }

  /** What an invite is for, if it's still good. */
  invite(hash: string): Invite | undefined {
    const row = this.#sql(
      `SELECT i.kind, i.admin, i.user_id, i.expires_at, u.username
       FROM invites i LEFT JOIN users u ON u.id = i.user_id
       WHERE i.token_hash = ? AND i.expires_at > ?`
    ).get(hash, this.#now()) as unknown as
      | {
          kind: "join" | "reset";
          admin: number;
          user_id: string;
          expires_at: number;
          username: string;
        }
      | undefined;
    if (!row) return undefined;
    const expiresAt = row.expires_at;
    return row.kind === "join"
      ? { kind: "join", admin: row.admin === 1, expiresAt }
      : {
          kind: "reset",
          userId: row.user_id,
          username: row.username,
          expiresAt,
        };
  }

  #createInvite(invite: {
    kind: "join" | "reset";
    userId?: string;
    admin?: boolean;
    bootstrap?: boolean;
    createdBy: string | null;
  }): NewInvite {
    const id = newId();
    const token = newToken();
    const now = this.#now();
    const expiresAt =
      now + (invite.kind === "join" ? JOIN_INVITE_MS : RESET_INVITE_MS);
    this.#sql(
      `INSERT INTO invites (id, token_hash, kind, user_id, admin, bootstrap, created_by, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      tokenHash(token),
      invite.kind,
      invite.userId ?? null,
      invite.admin ? 1 : 0,
      invite.bootstrap ? 1 : 0,
      invite.createdBy,
      now,
      expiresAt
    );
    return { id, token, expiresAt };
  }

  createJoinInvite(admin: boolean, createdBy: string | null): NewInvite {
    return this.#createInvite({ kind: "join", admin, createdBy });
  }

  /** A link to set a new password with; the user's earlier ones stop working. */
  createReset(userId: string, createdBy: string | null): NewInvite {
    return this.#store.transaction(() => {
      this.#dropResets(userId);
      return this.#createInvite({ kind: "reset", userId, createdBy });
    });
  }

  #dropResets(userId: string): void {
    this.#sql("DELETE FROM invites WHERE kind = 'reset' AND user_id = ?").run(
      userId
    );
  }

  /**
   * Withdraws every invite and reset someone made, for one who is no longer trusted with them:
   * kept, a link of theirs would be a way back in.
   */
  #dropInvitesBy(userId: string): void {
    this.#sql("DELETE FROM invites WHERE created_by = ?").run(userId);
  }

  deleteJoinInvite(id: string): void {
    this.#sql("DELETE FROM invites WHERE id = ? AND kind = 'join'").run(id);
  }

  /**
   * While there is no admin: the token of a new invite to become one, which replaces the one
   * made at the start before.
   */
  bootstrapInvite(): string | undefined {
    return this.#store.transaction(() => {
      this.#dropBootstrap();
      if (this.#oldestAdmin() !== undefined) return undefined;
      return this.#createInvite({
        kind: "join",
        admin: true,
        bootstrap: true,
        createdBy: null,
      }).token;
    });
  }

  #dropBootstrap(): void {
    this.#sql("DELETE FROM invites WHERE bootstrap = 1").run();
  }

  #oldestAdmin(): string | undefined {
    const row = this.#sql(
      "SELECT id FROM users WHERE admin = 1 ORDER BY created_at, id LIMIT 1"
    ).get() as { id: string } | undefined;
    return row?.id;
  }

  /** Gives the projects nobody owns, from before accounts or from AUTH off, to the oldest admin. */
  claimOwnerless(): void {
    const admin = this.#oldestAdmin();
    if (admin !== undefined) this.#store.claimOwnerless(admin);
  }

  /** Uses a join invite to make an account with its first way to sign in. */
  join(
    inviteHash: string,
    username: string,
    credential: Credential
  ): JoinResult {
    return this.#store.transaction((): JoinResult => {
      const invite = this.invite(inviteHash);
      if (invite?.kind !== "join") return { kind: "invite-invalid" };
      const password =
        "passwordHash" in credential ? credential.passwordHash : null;
      const identity = "provider" in credential ? credential : undefined;
      if (
        identity &&
        this.#loginOwner(identity.provider, identity.subject) !== undefined
      )
        return { kind: "login-taken" };
      if (this.userByName(username)) return { kind: "username-taken" };
      this.#sql("DELETE FROM invites WHERE token_hash = ?").run(inviteHash);
      const userId = newId();
      this.#sql(
        "INSERT INTO users (id, username, admin, password, created_at) VALUES (?, ?, ?, ?, ?)"
      ).run(userId, username, invite.admin ? 1 : 0, password, this.#now());
      if (identity) this.#addLogin(userId, identity);
      if (invite.admin) {
        this.#dropBootstrap();
        this.claimOwnerless();
      }
      return { kind: "joined", userId };
    });
  }

  #addLogin(userId: string, { provider, subject, name }: Identity): void {
    this.#sql(
      "INSERT INTO logins (provider, subject, user_id, name) VALUES (?, ?, ?, ?)"
    ).run(provider, subject, userId, name);
  }

  /** Adds a Discord or GitHub account to a user, in place of another of the same provider. */
  link(userId: string, identity: Identity): "linked" | "login-taken" {
    return this.#store.transaction(() => {
      const owner = this.#loginOwner(identity.provider, identity.subject);
      if (owner && owner.id !== userId) return "login-taken";
      this.unlink(userId, identity.provider);
      this.#addLogin(userId, identity);
      return "linked";
    });
  }

  unlink(userId: string, provider: Provider): void {
    this.#sql("DELETE FROM logins WHERE user_id = ? AND provider = ?").run(
      userId,
      provider
    );
  }

  /** Uses a reset invite: sets the password and ends every session the user had. */
  resetPassword(inviteHash: string, passwordHash: string): User | undefined {
    return this.#store.transaction(() => {
      const invite = this.invite(inviteHash);
      if (invite?.kind !== "reset") return undefined;
      this.#dropResets(invite.userId);
      this.#sql("UPDATE users SET password = ? WHERE id = ?").run(
        passwordHash,
        invite.userId
      );
      this.endSessions(invite.userId);
      return this.user(invite.userId);
    });
  }

  /** Changes the password its user asked to change, ending their other sessions. */
  setPassword(userId: string, passwordHash: string, keepHash: string): void {
    this.#store.transaction(() => {
      this.#sql("UPDATE users SET password = ? WHERE id = ?").run(
        passwordHash,
        userId
      );
      this.endSessions(userId, keepHash);
      this.#dropResets(userId);
    });
  }

  /** The same password, hashed at today's cost; nothing if it has changed meanwhile. */
  rehash(userId: string, from: string, to: string): void {
    this.#sql(
      "UPDATE users SET password = ? WHERE id = ? AND password = ?"
    ).run(to, userId, from);
  }

  saveFlow(state: string, browser: string, flow: Flow): void {
    const now = this.#now();
    this.#sql("DELETE FROM oauth_flows WHERE expires_at <= ?").run(now);
    this.#sql(
      `INSERT INTO oauth_flows (state_hash, browser_hash, provider, purpose, verifier, user_id, invite_hash, username, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      tokenHash(state),
      tokenHash(browser),
      flow.provider,
      flow.purpose,
      flow.verifier,
      flow.purpose === "link" ? flow.userId : null,
      flow.purpose === "join" ? flow.inviteHash : null,
      flow.purpose === "join" ? flow.username : null,
      now + FLOW_MS
    );
  }

  /**
   * The sign-in under way with this state in this browser, which is then over: one that comes
   * from another browser is left for its own.
   */
  takeFlow(
    state: string,
    browser: string,
    provider: Provider
  ): Flow | undefined {
    const row = this.#sql(
      `DELETE FROM oauth_flows
       WHERE state_hash = ? AND browser_hash = ? AND provider = ? AND expires_at > ?
       RETURNING purpose, verifier, user_id, invite_hash, username`
    ).get(
      tokenHash(state),
      tokenHash(browser),
      provider,
      this.#now()
    ) as unknown as
      | {
          purpose: Flow["purpose"];
          verifier: string;
          user_id: string;
          invite_hash: string;
          username: string;
        }
      | undefined;
    if (!row) return undefined;
    const base = { provider, verifier: row.verifier };
    if (row.purpose === "join")
      return {
        ...base,
        purpose: "join",
        inviteHash: row.invite_hash,
        username: row.username,
      };
    if (row.purpose === "link")
      return { ...base, purpose: "link", userId: row.user_id };
    return { ...base, purpose: "sign-in" };
  }

  users(): ListedUser[] {
    const rows = this.#sql(
      `SELECT ${USER_COLUMNS}, u.created_at, u.last_seen FROM users u ORDER BY u.username`
    ).all() as unknown as (UserRow & {
      created_at: number;
      last_seen: number | null;
    })[];
    return rows.map((row) => {
      const user = toUser(row);
      return {
        ...this.me(user),
        blocked: user.blocked,
        createdAt: row.created_at,
        lastSeenAt: row.last_seen,
        ...this.#store.usage(user.id),
      };
    });
  }

  /** The join invites not used yet. */
  openInvites(): ListedInvite[] {
    const rows = this.#sql(
      `SELECT i.id, i.admin, i.created_at, i.expires_at, u.username
       FROM invites i LEFT JOIN users u ON u.id = i.created_by
       WHERE i.kind = 'join' AND i.expires_at > ? ORDER BY i.created_at, i.id`
    ).all(this.#now()) as unknown as {
      id: string;
      admin: number;
      created_at: number;
      expires_at: number;
      username: string | null;
    }[];
    return rows.map((row) => ({
      id: row.id,
      admin: row.admin === 1,
      createdBy: row.username,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
    }));
  }

  /** Whether no admin who can sign in would be left without this one. */
  #lastAdmin(user: User): boolean {
    if (!user.admin || user.blocked) return false;
    return !this.#sql(
      "SELECT 1 FROM users WHERE admin = 1 AND blocked = 0 AND id <> ? LIMIT 1"
    ).get(user.id);
  }

  update(id: string, change: UserChange): "done" | "not-found" | "last-admin" {
    return this.#store.transaction(() => {
      const user = this.user(id);
      if (!user) return "not-found";
      const admin = change.admin ?? user.admin;
      const blocked = change.blocked ?? user.blocked;
      if ((!admin || blocked) && this.#lastAdmin(user)) return "last-admin";
      this.#sql("UPDATE users SET admin = ?, blocked = ? WHERE id = ?").run(
        admin ? 1 : 0,
        blocked ? 1 : 0,
        id
      );
      if (blocked || !admin) this.#dropInvitesBy(id);
      if (blocked) {
        this.endSessions(id);
        this.#sql("DELETE FROM oauth_flows WHERE user_id = ?").run(id);
      }
      return "done";
    });
  }

  /** Removes a user, whose projects go to `heir` or, without one, go too. */
  remove(
    id: string,
    heir: string | undefined
  ): "done" | "not-found" | "no-heir" | "last-admin" {
    return this.#store.transaction(() => {
      const user = this.user(id);
      if (!user) return "not-found";
      if (heir !== undefined && (heir === id || !this.user(heir)))
        return "no-heir";
      if (this.#lastAdmin(user)) return "last-admin";
      if (heir === undefined) this.#store.deleteOwned(id);
      else this.#store.transferOwned(id, heir);
      this.#dropInvitesBy(id);
      // Sessions, logins, resets and flows go with the row.
      this.#sql("DELETE FROM users WHERE id = ?").run(id);
      return "done";
    });
  }

  purgeExpired(): void {
    const now = this.#now();
    for (const table of ["sessions", "invites", "oauth_flows"])
      this.#sql(`DELETE FROM ${table} WHERE expires_at <= ?`).run(now);
  }
}
