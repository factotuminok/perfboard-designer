import type { Auth } from "./auth/routes.ts";
import type { KeyCaller, KeyScope } from "./auth/accounts.ts";
import {
  admit,
  ApiResponse,
  badKey,
  BodyTimeoutError,
  BodyTooLargeError,
  failure,
  invalidRequest,
  isJsonType,
  isObject,
  isResponse,
  json,
  JSON_TYPE,
  keyNotAllowed,
  MAX_BODY_BYTES,
  notFound,
  parseBody,
  readOnlyKey,
  unsupportedMediaType,
  type ApiRequest,
  type Route,
  type RouteContext,
} from "./http.ts";
import { BusyError, GoneError, Slots } from "./slots.ts";
import type {
  Limits,
  ProjectHead,
  Projects,
  ProjectStore,
  StoredRevision,
  WriteResult,
} from "./store.ts";

export { BodyTooLargeError, MAX_BODY_BYTES, type ApiRequest, type ApiResponse };

const MAX_NAME_LENGTH = 200;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const COUNT_PATTERN = /^(0|[1-9][0-9]{0,14})$/;
/** Save bodies being read at once, which bounds the memory they take; and of those, per user. */
const READS_AT_ONCE = 8;
const READS_PER_USER = 2;
/** The same for projects being sent, each held in memory until its reader has taken it. */
const DOWNLOADS_AT_ONCE = 8;
const DOWNLOADS_PER_USER = 2;
/**
 * How many may wait for either turn: each holds one of the server's connections, so without a
 * bound one person could take them all. The editor asks for one thing at a time.
 */
const WAITING = { maxWaiting: 64, maxWaitingPerKey: 8 };

export interface ApiOptions {
  /** A path the API is served under, such as "/api", for a proxy that doesn't strip it. */
  basePath?: string;
  /** Accounts; without them everyone shares one list of projects. */
  auth?: Auth;
}

/** `{...fields, "project": <stored JSON text>}` without parsing the project again. */
function withProject(
  status: number,
  fields: object,
  project: string
): ApiResponse {
  const head = JSON.stringify(fields);
  return new ApiResponse(
    status,
    JSON_TYPE,
    `${head.slice(0, -1)},"project":${project}}`
  );
}

function projectResponse(head: ProjectHead): ApiResponse {
  const { id, name, revision, updatedAt } = head;
  if (head.body === null) {
    return failure(410, "deleted", "This project was deleted.", {
      revision,
      updatedAt,
    });
  }
  return withProject(200, { id, name, revision, updatedAt }, head.body);
}

function revisionResponse(stored: StoredRevision): ApiResponse {
  const { id, name, revision, updatedAt } = stored;
  return withProject(200, { id, name, revision, updatedAt }, stored.body);
}

function conflict(
  result: Extract<WriteResult, { kind: "conflict" }>
): ApiResponse {
  const { revision, updatedAt, name } = result;
  return failure(
    409,
    "conflict",
    "The project changed since the revision you started from.",
    {
      revision,
      updatedAt,
      name,
    }
  );
}

interface SaveRequest {
  name: string;
  /** The project as stored: its JSON text, the parsed tree already dropped. */
  projectJson: string;
  baseRevision: number;
}

/**
 * Reads a PUT's body; the response to send back when it isn't one. The bytes, their text and
 * the parsed tree are all out of reach once this returns, leaving only the text to store.
 */
function readSave(bytes: Uint8Array): SaveRequest | ApiResponse {
  const parsed = parseBody(bytes);
  if (isResponse(parsed)) return parsed;
  const { value } = parsed;
  if (!isObject(value))
    return invalidRequest("The body must be a JSON object.");
  const { name, project, baseRevision } = value;
  const trimmed = typeof name === "string" ? name.trim() : "";
  if (trimmed === "" || trimmed.length > MAX_NAME_LENGTH) {
    return failure(
      400,
      "invalid-name",
      `name must be a string of 1 to ${MAX_NAME_LENGTH} characters.`
    );
  }
  if (!isObject(project) || !isObject(project.board)) {
    return failure(
      400,
      "invalid-project",
      "project must be a project file: an object with a board object."
    );
  }
  if (
    typeof baseRevision !== "number" ||
    !Number.isSafeInteger(baseRevision) ||
    baseRevision < 0
  ) {
    return failure(
      400,
      "invalid-base-revision",
      "baseRevision must be a whole number, 0 or more."
    );
  }
  return { name: trimmed, projectJson: JSON.stringify(project), baseRevision };
}

function methodNotAllowed(allowed: string[]): ApiResponse {
  return failure(
    405,
    "method-not-allowed",
    `Use ${allowed.join(" or ")} here.`,
    undefined,
    {
      Allow: allowed.join(", "),
    }
  );
}

const otherUser = () =>
  failure(
    409,
    "other-user",
    "Somebody else is signed in on this browser now. Reload the page."
  );

const invalidBaseRevision = () =>
  failure(
    400,
    "invalid-base-revision",
    "baseRevision must be a whole number, 0 or more."
  );

const size = (bytes: number) =>
  bytes < 1024 * 1024
    ? `${bytes} bytes`
    : `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MiB`;

function saveResponse(
  id: string,
  result: WriteResult,
  limits: Limits | undefined
): ApiResponse {
  switch (result.kind) {
    case "conflict":
      return conflict(result);
    case "not-found":
      return failure(
        404,
        "not-found",
        "No project has this id, so it can only be created with baseRevision 0."
      );
    case "id-taken":
      return failure(
        403,
        "id-taken",
        "This id is taken. Save the project under another."
      );
    case "project-limit":
      return failure(
        413,
        "project-limit",
        `You have reached the limit of ${
          limits!.projects
        } projects on this server.`
      );
    case "storage-full":
      return failure(
        413,
        "storage-full",
        `Your projects would take more than your limit of ${size(
          limits!.bytes
        )} on this server.`
      );
    default:
      return json(200, {
        id,
        revision: result.revision,
        updatedAt: result.updatedAt,
      });
  }
}

/** A handler for one project, reached only with an id of the right form. */
function forProject(
  handle: (
    context: RouteContext,
    projects: Projects,
    id: string,
    owner: string | undefined
  ) => ApiResponse | Promise<ApiResponse>
) {
  return (
    context: RouteContext,
    projects: Projects,
    owner: string | undefined
  ) =>
    ID_PATTERN.test(context.params.id)
      ? handle(context, projects, context.params.id, owner)
      : failure(
          400,
          "invalid-id",
          "A project id is 1 to 64 letters, digits, - or _."
        );
}

/** The API over a store: `handle()` turns one request into one response. */
export interface Api {
  handle(request: ApiRequest): Promise<ApiResponse>;
  /** Every route there is, and who may use it. */
  routes: readonly Route[];
}

export function createApi(store: ProjectStore, options: ApiOptions = {}): Api {
  const basePath = (options.basePath ?? "").replace(/\/+$/, "");
  const { auth } = options;

  // A save's body is read as it arrives, a few at a time, so a slow connection holds up nobody
  // else. Parsing and writing it is synchronous, so that part happens one save at a time.
  const reads = new Slots({
    total: READS_AT_ONCE,
    perKey: READS_PER_USER,
    // Without accounts any number of saves wait, as they always have.
    ...(auth && WAITING),
  });
  const downloads = new Slots({
    total: DOWNLOADS_AT_ONCE,
    perKey: DOWNLOADS_PER_USER,
    ...WAITING,
  });

  /**
   * Whom a request's key is for, on a route that takes the scope `need` (none: no key at all);
   * else the response that refuses it.
   */
  function keyFor(
    request: ApiRequest,
    need: KeyScope | undefined
  ): KeyCaller | ApiResponse {
    const caller = auth!.key(request);
    if (isResponse(caller)) return caller;
    // A key that doesn't work is told so wherever it is sent; one that does may not be here.
    if (!need) return keyNotAllowed();
    return need === "write" && caller.scope !== "write"
      ? readOnlyKey()
      : caller;
  }

  /**
   * Whose projects a request may use, by its key or its session, for one that takes the scope
   * `need` (none: no key at all); else the response that refuses it. Asked again after anything
   * is waited for, as a key or session can end, or an account be blocked, meanwhile.
   */
  function ownerOf(
    request: ApiRequest,
    need: KeyScope | undefined
  ): { owner: string } | ApiResponse {
    if (request.authorization !== undefined) {
      const caller = keyFor(request, need);
      if (isResponse(caller)) return caller;
      // A key says by itself whom it is for; a user named beside it must be the same one.
      if (request.user !== undefined && request.user !== caller.user.id)
        return otherUser();
      return { owner: caller.user.id };
    }
    const session = admit(auth!.session(request), false);
    if (isResponse(session)) return session;
    // Two tabs share one cookie: a page must say whom it thinks it is saving for.
    if (request.user === undefined)
      return failure(
        400,
        "user-required",
        "Send X-Perfboard-User with your user id."
      );
    return request.user === session.user.id
      ? { owner: session.user.id }
      : otherUser();
  }

  /**
   * A response holding a whole project, or the list of them. With accounts, it is only read from
   * the store once there is a turn for it, and the turn lasts until the response has gone.
   */
  async function download(
    request: ApiRequest,
    owner: string | undefined,
    respond: () => ApiResponse
  ): Promise<ApiResponse> {
    if (!auth) return respond();
    const release = await downloads.acquire(owner, request.gone);
    try {
      const still = ownerOf(request, "read");
      const response = isResponse(still) ? still : respond();
      response.sent = release;
      return response;
    } catch (error) {
      release();
      throw error;
    }
  }

  async function save(
    request: ApiRequest,
    owner: string | undefined,
    projects: Projects,
    id: string
  ): Promise<ApiResponse> {
    if (!isJsonType(request.contentType)) return unsupportedMediaType();
    const release = await reads.acquire(owner, request.gone);
    try {
      const bytes = await request.body(MAX_BODY_BYTES);
      if (auth) {
        // Signed out, blocked, or the key deleted while the body came in: nothing is written.
        const still = ownerOf(request, "write");
        if (isResponse(still)) return still;
      }
      const parsed = readSave(bytes);
      if (isResponse(parsed)) return parsed;
      const { name, projectJson, baseRevision } = parsed;
      return saveResponse(
        id,
        projects.put(id, name, projectJson, baseRevision),
        auth?.limits
      );
    } finally {
      release();
    }
  }

  const routes: Route[] = [
    {
      method: "GET",
      path: "/healthz",
      access: "open",
      key: "unchecked",
      handle: () => new ApiResponse(200, "text/plain; charset=utf-8", "ok"),
    },
    ...(auth?.routes ?? [
      {
        method: "GET",
        path: "/me",
        access: "open" as const,
        handle: () => json(200, { auth: false }),
      },
    ]),
    {
      method: "GET",
      path: "/projects",
      access: "projects",
      key: "read",
      handle: ({ request }, projects, owner) =>
        download(request, owner, () =>
          json(200, { projects: projects.list() })
        ),
    },
    {
      method: "GET",
      path: "/projects/:id",
      access: "projects",
      key: "read",
      handle: forProject(({ request }, projects, id, owner) =>
        download(request, owner, () => {
          const head = projects.get(id);
          return head ? projectResponse(head) : notFound();
        })
      ),
    },
    {
      method: "PUT",
      path: "/projects/:id",
      access: "projects",
      key: "write",
      handle: forProject(({ request }, projects, id, owner) =>
        save(request, owner, projects, id)
      ),
    },
    {
      method: "DELETE",
      path: "/projects/:id",
      access: "projects",
      handle: forProject(({ query }, projects, id) => {
        const param = new URLSearchParams(query).get("baseRevision");
        if (param === null || !COUNT_PATTERN.test(param))
          return invalidBaseRevision();
        const result = projects.remove(id, Number(param));
        if (result.kind === "conflict") return conflict(result);
        if (result.kind !== "deleted") return notFound();
        return json(200, {
          revision: result.revision,
          updatedAt: result.updatedAt,
        });
      }),
    },
    {
      method: "GET",
      path: "/projects/:id/revisions",
      access: "projects",
      key: "read",
      handle: forProject((_, projects, id) => {
        const revisions = projects.revisions(id);
        return revisions ? json(200, { revisions }) : notFound();
      }),
    },
    {
      method: "GET",
      path: "/projects/:id/revisions/:n",
      access: "projects",
      key: "read",
      handle: forProject(({ request, params }, projects, id, owner) => {
        if (!COUNT_PATTERN.test(params.n)) return notFound();
        return download(request, owner, () => {
          const stored = projects.revision(id, Number(params.n));
          return stored ? revisionResponse(stored) : notFound();
        });
      }),
    },
  ];
  const table = routes.map((route) => ({
    route,
    parts: route.path.split("/"),
  }));

  /** The routes at a path, whatever their method, with what its `:names` stand for. */
  function match(path: string) {
    const segments = path.split("/");
    const params: Record<string, string> = {};
    const found = table.filter(
      ({ parts }) =>
        parts.length === segments.length &&
        parts.every((part, index) => {
          if (!part.startsWith(":")) return part === segments[index];
          params[part.slice(1)] = segments[index];
          return segments[index] !== "";
        })
    );
    return { found: found.map(({ route }) => route), params };
  }

  async function dispatch(sent: ApiRequest): Promise<ApiResponse> {
    // Only Bearer carries a key. A browser behind a proxy that asks for a password sends Basic with
    // everything, which says nothing here: such a request stands on its cookie, and its Origin.
    const request = /^Bearer(?: |$)/i.test(sent.authorization ?? "")
      ? sent
      : { ...sent, authorization: undefined };
    const { method } = request;
    const queryStart = request.url.indexOf("?");
    let path = queryStart < 0 ? request.url : request.url.slice(0, queryStart);
    const query = queryStart < 0 ? "" : request.url.slice(queryStart + 1);
    if (basePath !== "") {
      if (path !== basePath && !path.startsWith(`${basePath}/`))
        return notFound();
      path = path.slice(basePath.length) || "/";
    }
    // A browser names the page a write comes from, so another site's can't use the cookie. With
    // a key, good or bad, the cookie counts for nothing.
    if (
      auth &&
      method !== "GET" &&
      method !== "HEAD" &&
      request.authorization === undefined &&
      request.origin !== auth.origin
    )
      return failure(
        403,
        "bad-origin",
        "This request didn't come from the editor's own address."
      );
    const { found, params } = match(path);
    if (found.length === 0) return notFound();
    const route = found.find((candidate) => candidate.method === method);
    if (!route) return methodNotAllowed(found.map((other) => other.method));
    const context = { request, params, query };
    // Without accounts there are no credentials, and everyone's projects are one list.
    if (!auth) {
      if (route.access === "projects")
        return route.handle(context, store, undefined);
      // The other routes of a server without accounts are all open.
      return route.access === "open" ? route.handle(context) : notFound();
    }
    const need = route.key === "unchecked" ? undefined : route.key;
    const byKey =
      request.authorization !== undefined && route.key !== "unchecked";
    if (route.access === "projects") {
      const who = ownerOf(request, need);
      if (isResponse(who)) return who;
      return route.handle(
        context,
        // An Authorization header means a key was what got in.
        store.ownedBy(
          who.owner,
          auth.limits,
          request.authorization !== undefined
        ),
        who.owner
      );
    }
    if (route.access === "key") {
      // Never by cookie: without a key there is nobody to answer about.
      if (!byKey) return badKey();
      const caller = keyFor(request, need);
      return isResponse(caller) ? caller : route.handle(context, caller);
    }
    // No other kind of route takes a key, whatever it says.
    if (byKey) {
      const caller = keyFor(request, undefined);
      return isResponse(caller) ? caller : keyNotAllowed();
    }
    if (route.access === "open") return route.handle(context);
    const session = admit(auth.session(request), route.access === "admin");
    return isResponse(session) ? session : route.handle(context, session);
  }

  return {
    routes,
    async handle(request) {
      try {
        return await dispatch(request);
      } catch (error) {
        if (error instanceof BodyTooLargeError) {
          return failure(
            413,
            "payload-too-large",
            `The body is over ${error.limit} bytes.`
          );
        }
        if (error instanceof BodyTimeoutError) {
          // The rest of the body may never come, so the connection goes with the answer.
          return failure(
            408,
            "timeout",
            "The request body took too long to arrive.",
            undefined,
            { Connection: "close" }
          );
        }
        // Nobody is left to read it; it only keeps the log from calling this a failure.
        if (error instanceof GoneError)
          return failure(499, "gone", "The sender went away.");
        if (error instanceof BusyError) {
          return failure(
            503,
            "busy",
            "The server is busy. Try again in a moment.",
            undefined,
            { "Retry-After": "5" }
          );
        }
        throw error;
      }
    },
  };
}
