/** What the API and the accounts routes share: requests and responses with no socket. */
import type { KeyCaller, KeyScope, Session } from "./auth/accounts.ts";
import type { Projects } from "./store.ts";

/**
 * The largest request body the API takes, 6 MiB: a project the browser can keep in its own
 * storage is smaller, and every byte of a body costs several in memory while it is read.
 */
export const MAX_BODY_BYTES = 6 * 1024 * 1024;
/** The largest body of any request that isn't a project save. */
export const MAX_SMALL_BODY_BYTES = 16 * 1024;
/** How long one may take: it arrives at once from anyone who isn't holding the server up. */
const SMALL_BODY_TIMEOUT_MS = 5000;

/** Thrown by an `ApiRequest.body()` that met more bytes than its limit. */
export class BodyTooLargeError extends Error {
  readonly limit: number;
  constructor(limit: number = MAX_BODY_BYTES) {
    super("request body too large");
    this.limit = limit;
  }
}

/** Thrown by an `ApiRequest.body()` whose bytes took too long to arrive. */
export class BodyTimeoutError extends Error {
  constructor() {
    super("request body took too long");
  }
}

/** A request as the API needs it: no socket, so tests call `handle()` directly. */
export interface ApiRequest {
  method: string;
  /** The request target: path and query. */
  url: string;
  contentType: string | undefined;
  /**
   * Reads the body, `MAX_BODY_BYTES` at most unless told, within the time the server allows any
   * or the shorter `timeoutMs`; only called for a request that takes one.
   */
  body(limit?: number, timeoutMs?: number): Promise<Uint8Array>;
  /** The Cookie header. */
  cookie?: string;
  /** The Authorization header. With accounts, a request with a Bearer one is made by key, not cookie. */
  authorization?: string;
  origin?: string;
  /** The X-Perfboard-User header: who the page that sent this believes is signed in. */
  user?: string;
  /** The sender's address, for rate limits. */
  address?: string;
  /** Aborts when the sender's connection goes: nothing is waited for on their behalf after that. */
  gone?: AbortSignal;
}

/**
 * A response. Only this class is one: nothing a sender writes, whatever its fields, can be taken
 * for the server's own answer.
 */
export class ApiResponse {
  readonly #made = true;
  readonly status: number;
  readonly contentType: string;
  /** The whole body, already serialized (a project's JSON text goes through as stored). */
  readonly body: string;
  readonly headers: Record<string, string | string[]> | undefined;
  /**
   * For a response that holds a turn at something: whoever sends it calls this once it has gone,
   * or can't.
   */
  sent?: () => void;

  constructor(
    status: number,
    contentType: string,
    body: string,
    headers?: Record<string, string | string[]>
  ) {
    this.status = status;
    this.contentType = contentType;
    this.body = body;
    this.headers = headers;
  }

  static is(value: object): value is ApiResponse {
    return #made in value;
  }
}

export interface RouteContext {
  request: ApiRequest;
  /** The path's `:names`. */
  params: Record<string, string>;
  query: string;
}

type Answer = ApiResponse | Promise<ApiResponse>;

/**
 * One method on one path, and who may use it. The router enforces `access` before the handler,
 * and hands it only what that access allows: a route for projects never sees the whole store.
 */
export type Route = {
  method: string;
  path: string;
  /**
   * What a request made by API key may do here: nothing, unless a route says. `read` takes any
   * key, `write` one that may write, and `unchecked` looks at no credential at all.
   */
  key?: KeyScope | "unchecked";
} & (
  | { access: "open"; handle(context: RouteContext): Answer }
  | {
      access: "session" | "admin";
      handle(context: RouteContext, session: Session): Answer;
    }
  | {
      access: "projects";
      handle(
        context: RouteContext,
        projects: Projects,
        /** The user the projects are, when there are accounts. */
        owner: string | undefined
      ): Answer;
    }
  /** Only by key, never by cookie. */
  | { access: "key"; handle(context: RouteContext, caller: KeyCaller): Answer }
);

export const JSON_TYPE = "application/json; charset=utf-8";

export function json(
  status: number,
  value: unknown,
  headers?: Record<string, string | string[]>
): ApiResponse {
  return new ApiResponse(status, JSON_TYPE, JSON.stringify(value), headers);
}

export function failure(
  status: number,
  error: string,
  message: string,
  more?: object,
  headers?: Record<string, string>
): ApiResponse {
  return json(status, { error, message, ...more }, headers);
}

export const notFound = () =>
  failure(404, "not-found", "There is nothing at this address.");

export const signedOut = () => failure(401, "signed-out", "Sign in first.");

export const blocked = () =>
  failure(403, "blocked", "This account is blocked.");

export const notAdmin = () =>
  failure(403, "not-admin", "Only an admin can do that.");

export const badKey = () =>
  failure(
    401,
    "bad-key",
    "That API key doesn't work: it is wrong, or it was deleted.",
    undefined,
    { "WWW-Authenticate": "Bearer" }
  );

export const keyNotAllowed = () =>
  failure(403, "key-not-allowed", "An API key can't be used for this.");

export const readOnlyKey = () =>
  failure(403, "read-only-key", "This API key can only read.");

/**
 * The session as one that may go on, or the response that turns it away. A route that waits for
 * anything asks again afterwards: the account may have been signed out or blocked meanwhile.
 */
export function admit(
  session: Session | undefined,
  admin: boolean
): Session | ApiResponse {
  if (!session) return signedOut();
  if (session.user.blocked) return blocked();
  if (admin && !session.user.admin) return notAdmin();
  return session;
}

export const invalidRequest = (message: string) =>
  failure(400, "invalid-request", message);

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const isResponse = (value: object): value is ApiResponse =>
  ApiResponse.is(value);

export function isJsonType(contentType: string | undefined): boolean {
  return contentType?.split(";")[0].trim().toLowerCase() === "application/json";
}

export const unsupportedMediaType = () =>
  failure(
    415,
    "unsupported-media-type",
    "Send the body as Content-Type: application/json."
  );

/** The JSON value in a body, or the response that says it holds none. */
export function parseBody(bytes: Uint8Array): { value: unknown } | ApiResponse {
  try {
    return {
      value: JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(bytes)
      ),
    };
  } catch {
    return failure(400, "invalid-json", "The body isn't valid UTF-8 JSON.");
  }
}

/**
 * The fields of a small JSON body, or the response that refuses it. An `optional` body may be
 * left out altogether, which is no fields. The fields are the sender's, so they come wrapped:
 * they are never themselves what is answered with.
 */
export async function readFields(
  request: ApiRequest,
  optional = false
): Promise<{ fields: Record<string, unknown> } | ApiResponse> {
  const typed = isJsonType(request.contentType);
  if (!typed && (!optional || request.contentType !== undefined))
    return unsupportedMediaType();
  const bytes = await request.body(MAX_SMALL_BODY_BYTES, SMALL_BODY_TIMEOUT_MS);
  if (optional && bytes.length === 0) return { fields: {} };
  if (!typed) return unsupportedMediaType();
  const parsed = parseBody(bytes);
  if (isResponse(parsed)) return parsed;
  return isObject(parsed.value)
    ? { fields: parsed.value }
    : invalidRequest("The body must be a JSON object.");
}
