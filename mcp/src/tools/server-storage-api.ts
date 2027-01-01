// The project storage server's HTTP API v1 (server/README.md), as the server storage tools call it:
// plain fetch, shared by save_to_server and the tools that list and open what it holds.

const REQUEST_TIMEOUT_MS = 20_000;

export class Unreachable extends Error {}

export interface Answer {
  status: number;
  // The JSON body, when there is one.
  body: {message?: string; revision?: number; name?: string} & Record<string, unknown>;
}

// The server's address as it's set, without trailing slashes.
export const storageBase = (baseUrl: string) => baseUrl.trim().replace(/\/+$/, "");

export const projectPath = (id: string) => `/projects/${encodeURIComponent(id)}`;

// A request to the storage server. `text` is the JSON body, as it's to be sent.
export async function ask(base: string, method: "GET" | "PUT", path: string, text?: string): Promise<Answer> {
  let response: Response;
  try {
    response = await fetch(`${base}${path}`, {
      method, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      ...(text === undefined ? {} : {headers: {"Content-Type": "application/json"}, body: text}),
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

export const refusal = (status: number, body: Answer["body"]) =>
  `The project storage server answered with error ${status}${typeof body.message === "string" ? `: ${body.message}` : "."}`;

// A size in bytes as kilobytes, to a tenth.
export const sizeKB = (bytes: number) => Math.round(bytes / 102.4) / 10;

// The server's clock (ms since the epoch) as ISO 8601; undefined when it isn't a time.
export const isoTime = (ms: unknown) => typeof ms === "number" && Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
