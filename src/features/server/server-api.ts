import {SERVER_URL} from "./server-config";

// The HTTP API of the self-hosted server (server/, v1): JSON over same-origin requests, with the
// session cookie where it has accounts (server-account-api.ts is the rest of it). The editor knows
// only this API. Each call answers what the sync needs to tell apart; anything else (the server
// down, a refusal, a reply it can't read) is a ServerError, whose `status` is 0 when the server
// couldn't be reached at all and `code` the server's `error`.

export interface ServerEntry {
  id: string;
  name: string;
  revision: number;
  updatedAt: number;
  // A tombstone: deleted on the server, kept for others to hear of.
  deleted: boolean;
  size: number;
}

export interface ServerRevisionEntry {
  revision: number;
  name: string;
  updatedAt: number;
  size: number;
}

export interface ServerHead {
  id: string;
  name: string;
  revision: number;
  updatedAt: number;
  // The project file, as the server parsed it.
  project: unknown;
}

export type ServerGet =
  | ({kind: "live"} & ServerHead)
  | {kind: "deleted"; revision: number; updatedAt: number}
  | {kind: "missing"};

export type ServerPut =
  | {kind: "saved"; revision: number; updatedAt: number}
  // Not the revision it was based on: `revision` is the head's.
  | {kind: "conflict"; revision: number; updatedAt: number; name?: string}
  // Based on a revision of a project the server never stored.
  | {kind: "missing"};

export type ServerDelete =
  | {kind: "removed"; revision: number}
  | {kind: "conflict"; revision: number}
  | {kind: "missing"};

export class ServerError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
  }
}

// Refusals that are about who is asking, not about one project: the session has ended, the account
// is blocked, somebody else has signed in on this browser, or the server has accounts and this
// editor didn't say who it was asking for.
const ACCOUNT_REFUSALS = new Set(["signed-out", "blocked", "other-user", "user-required"]);

export function isAccountRefusal(err: unknown): boolean {
  return err instanceof ServerError && ACCOUNT_REFUSALS.has(err.code ?? "");
}

// What the sync talks to. The HTTP one is below; the tests bring a fake of the same contract.
export interface ServerBackend {
  list(): Promise<ServerEntry[]>;
  get(id: string): Promise<ServerGet>;
  // `projectJson` is the project file's text, sent as it is.
  put(id: string, name: string, projectJson: string, baseRevision: number): Promise<ServerPut>;
  remove(id: string, baseRevision: number): Promise<ServerDelete>;
  revisions(id: string): Promise<ServerRevisionEntry[]>;
  revision(id: string, revision: number): Promise<ServerHead | undefined>;
}

const TIMEOUT_MS = 30_000;

export interface Reply {
  status: number;
  body: Record<string, unknown>;
}

export async function request(base: string, method: string, path: string, body?: string, headers: Record<string, string> = {}): Promise<Reply> {
  let response: Response;
  try {
    response = await fetch(`${base}${path}`, {
      method,
      cache: "no-store",
      headers: body === undefined ? headers : {...headers, "Content-Type": "application/json"},
      body,
      signal: typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(TIMEOUT_MS) : undefined,
    });
  } catch {
    throw new ServerError("The server couldn't be reached.", 0);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await response.text());
  } catch {
    parsed = undefined;
  }
  return {status: response.status, body: parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : {}};
}

export function failure(reply: Reply): ServerError {
  const message = typeof reply.body.message === "string" ? reply.body.message : `The server answered ${reply.status}.`;
  return new ServerError(message, reply.status, typeof reply.body.error === "string" ? reply.body.error : undefined);
}

const num = (value: unknown) => typeof value === "number" ? value : 0;

function headOf(body: Record<string, unknown>): ServerHead {
  if (typeof body.id !== "string" || typeof body.name !== "string" || !body.project || typeof body.project !== "object") {
    throw new ServerError("The server's answer wasn't a project.", 502);
  }
  return {id: body.id, name: body.name, revision: num(body.revision), updatedAt: num(body.updatedAt), project: body.project};
}

const path = (id: string) => `/projects/${encodeURIComponent(id)}`;

// `user`: the account the requests are made for, where the server has accounts. It refuses them for
// anyone else, as another tab may have changed who the cookie says this is.
export function httpBackend(base: string, user?: string): ServerBackend {
  const call = (method: string, at: string, body?: string) =>
    request(base, method, at, body, user === undefined ? {} : {"X-Perfboard-User": user});
  return {
    async list() {
      const reply = await call("GET", "/projects");
      if (reply.status !== 200 || !Array.isArray(reply.body.projects)) throw failure(reply);
      return (reply.body.projects as Record<string, unknown>[]).filter(entry => typeof entry?.id === "string").map(entry => ({
        id: entry.id as string,
        name: typeof entry.name === "string" ? entry.name : "",
        revision: num(entry.revision),
        updatedAt: num(entry.updatedAt),
        deleted: entry.deleted === true,
        size: num(entry.size),
      }));
    },
    async get(id) {
      const reply = await call("GET", path(id));
      if (reply.status === 200) return {kind: "live", ...headOf(reply.body)};
      if (reply.status === 410) return {kind: "deleted", revision: num(reply.body.revision), updatedAt: num(reply.body.updatedAt)};
      if (reply.status === 404) return {kind: "missing"};
      throw failure(reply);
    },
    async put(id, name, projectJson, baseRevision) {
      // The project's text goes in as it is: no second parse and write of a big file.
      const body = `{"name":${JSON.stringify(name)},"project":${projectJson},"baseRevision":${baseRevision}}`;
      const reply = await call("PUT", path(id), body);
      if (reply.status === 200) return {kind: "saved", revision: num(reply.body.revision), updatedAt: num(reply.body.updatedAt)};
      if (reply.status === 409 && reply.body.error !== "other-user") {
        return {kind: "conflict", revision: num(reply.body.revision), updatedAt: num(reply.body.updatedAt), ...(typeof reply.body.name === "string" ? {name: reply.body.name} : {})};
      }
      if (reply.status === 404) return {kind: "missing"};
      throw failure(reply);
    },
    async remove(id, baseRevision) {
      const reply = await call("DELETE", `${path(id)}?baseRevision=${baseRevision}`);
      if (reply.status === 200) return {kind: "removed", revision: num(reply.body.revision)};
      if (reply.status === 409 && reply.body.error !== "other-user") return {kind: "conflict", revision: num(reply.body.revision)};
      if (reply.status === 404) return {kind: "missing"};
      throw failure(reply);
    },
    async revisions(id) {
      const reply = await call("GET", `${path(id)}/revisions`);
      if (reply.status === 404) return [];
      if (reply.status !== 200 || !Array.isArray(reply.body.revisions)) throw failure(reply);
      return (reply.body.revisions as Record<string, unknown>[]).map(entry => ({
        revision: num(entry.revision),
        name: typeof entry.name === "string" ? entry.name : "",
        updatedAt: num(entry.updatedAt),
        size: num(entry.size),
      }));
    },
    async revision(id, revision) {
      const reply = await call("GET", `${path(id)}/revisions/${revision}`);
      if (reply.status === 404) return undefined;
      if (reply.status !== 200) throw failure(reply);
      return headOf(reply.body);
    },
  };
}

// The backend of the server this editor was built for, asking for the account `user` where it has
// accounts; undefined when it has none.
export function serverBackend(user?: string): ServerBackend | undefined {
  return SERVER_URL === undefined ? undefined : httpBackend(SERVER_URL, user);
}
