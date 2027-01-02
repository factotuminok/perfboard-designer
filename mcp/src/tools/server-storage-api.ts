// The project storage server's HTTP API v1 (server/README.md), as the server storage tools call it:
// plain fetch, shared by save_to_server and the tools that list and open what it holds, and how an API
// key of a server with accounts is checked.

const REQUEST_TIMEOUT_MS = 20_000;

// The form of the keys the editor makes. Anything else is refused without asking the server.
export const KEY_FORM = /^pbd_[A-Za-z0-9_-]{43}$/;

// The storage server, and the key each request to it carries where it has accounts. `gone` aborts
// when nobody waits for the answer any more.
export interface StorageServer {
  base: string;
  key?: string;
  gone?: AbortSignal;
}

export class Unreachable extends Error {}

// A refusal, in words for the agent.
export class Refused extends Error {}

export interface Answer {
  status: number;
  // The JSON body, when there is one.
  body: {error?: string; message?: string; revision?: number; name?: string} & Record<string, unknown>;
}

// The server's address as it's set, without trailing slashes.
export const storageBase = (baseUrl: string) => baseUrl.trim().replace(/\/+$/, "");

export const projectPath = (id: string) => `/projects/${encodeURIComponent(id)}`;

// A request to the storage server. `text` is the JSON body, as it's to be sent.
export async function ask({base, key, gone}: StorageServer, method: "GET" | "PUT", path: string, text?: string, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Answer> {
  let response: Response;
  const timeout = AbortSignal.timeout(timeoutMs);
  try {
    response = await fetch(`${base}${path}`, {
      method, signal: gone ? AbortSignal.any([timeout, gone]) : timeout,
      headers: {
        ...(text === undefined ? {} : {"Content-Type": "application/json"}),
        ...(key ? {Authorization: `Bearer ${key}`} : {}),
      },
      // A redirect would take the key to an address nobody set.
      ...(key ? {redirect: "manual" as const} : {}),
      ...(text === undefined ? {} : {body: text}),
    });
  } catch {
    throw new Unreachable(`The project storage server isn't reachable at ${base}.`);
  }
  let body: Answer["body"] = {};
  try {
    const parsed: unknown = await response.json();
    if (parsed && typeof parsed === "object") body = parsed as Answer["body"];
  } catch {
    // Not JSON: the status says enough.
  }
  return {status: response.status, body};
}

const MAKE_A_KEY = "in the editor's account dialog (API keys)";
const MAKE_ROOM = "The user can make room by deleting projects in the editor.";
const BUSY = "The project storage server is busy. Try again in a moment.";

// What an agent can do about each refusal the server names; `said` is the server's own message.
const REFUSALS: Record<string, (said: string) => string> = {
  "bad-key": () => `The project storage server doesn't accept the API key: it's wrong or has been deleted. The user makes a new one ${MAKE_A_KEY} and sets it where this MCP server is configured.`,
  blocked: () => "The account this API key belongs to is blocked on the project storage server. Only an admin of that server can unblock it.",
  "read-only-key": () => `This API key is read-only, so nothing can be saved with it. The user can make one that reads and writes ${MAKE_A_KEY}.`,
  "signed-out": () => `The project storage server has accounts and this MCP server sends it no API key. The user makes one ${MAKE_A_KEY}: over stdio it's set as PERFBOARD_API_KEY, and a self-hosted HTTP server takes each person's own when MCP_API_KEY isn't set.`,
  "project-limit": said => `Nothing was saved. ${said} ${MAKE_ROOM}`,
  "storage-full": said => `Nothing was saved. ${said} ${MAKE_ROOM}`,
  busy: () => BUSY,
  "too-many": () => BUSY,
};

export function refusal(status: number, body: Answer["body"]): string {
  const said = typeof body.message === "string" ? body.message : "";
  const known = typeof body.error === "string" && Object.hasOwn(REFUSALS, body.error) ? REFUSALS[body.error] : undefined;
  return known ? known(said) : `The project storage server answered with error ${status}${said ? `: ${said}` : "."}`;
}

// Whose key this is, as GET /key says. "no-accounts" is a server that has no such address.
export type KeyCheck =
  | {kind: "ok"; userId: string; username: string; scope: "read" | "write"}
  | {kind: "bad-key" | "blocked" | "no-accounts"}
  | {kind: "unavailable"; status?: number};

export async function checkKey(server: StorageServer, timeoutMs: number): Promise<KeyCheck> {
  let answer: Answer;
  try {
    answer = await ask(server, "GET", "/key", undefined, timeoutMs);
  } catch {
    return {kind: "unavailable"};
  }
  const {status, body} = answer;
  if (status === 401 && body.error === "bad-key") return {kind: "bad-key"};
  if (status === 403 && body.error === "blocked") return {kind: "blocked"};
  if (status === 404) return {kind: "no-accounts"};
  const user = body.user as {id?: unknown; username?: unknown} | null | undefined;
  const {scope} = body;
  if (status !== 200 || typeof user?.id !== "string" || !user.id || typeof user.username !== "string" || (scope !== "read" && scope !== "write")) {
    return {kind: "unavailable", status};
  }
  return {kind: "ok", userId: user.id, username: user.username, scope};
}

// A size in bytes as kilobytes, to a tenth.
export const sizeKB = (bytes: number) => Math.round(bytes / 102.4) / 10;

// The server's clock (ms since the epoch) as ISO 8601; undefined when it isn't a time.
export const isoTime = (ms: unknown) => typeof ms === "number" && Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
