import type {
  ProjectHead,
  ProjectStore,
  StoredRevision,
  WriteResult,
} from "./store.ts";

/**
 * The largest request body the API takes, 6 MiB: a project the browser can keep in its own
 * storage is smaller, and every byte of a body costs several in memory while it is read.
 */
export const MAX_BODY_BYTES = 6 * 1024 * 1024;
const MAX_NAME_LENGTH = 200;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const COUNT_PATTERN = /^(0|[1-9][0-9]{0,14})$/;

/** Thrown by an `ApiRequest.body()` that met more than `MAX_BODY_BYTES`. */
export class BodyTooLargeError extends Error {
  constructor() {
    super("request body too large");
  }
}

/** A request as the API needs it: no socket, so tests call `handle()` directly. */
export interface ApiRequest {
  method: string;
  /** The request target: path and query. */
  url: string;
  contentType: string | undefined;
  /** Reads the body; only called for a request that takes one. */
  body(): Promise<Uint8Array>;
}

export interface ApiResponse {
  status: number;
  contentType: string;
  /** The whole body, already serialized (a project's JSON text goes through as stored). */
  body: string;
  headers?: Record<string, string>;
}

export interface ApiOptions {
  /** A path the API is served under, such as "/api", for a proxy that doesn't strip it. */
  basePath?: string;
}

const JSON_TYPE = "application/json; charset=utf-8";

function json(
  status: number,
  value: unknown,
  headers?: Record<string, string>
): ApiResponse {
  return {
    status,
    contentType: JSON_TYPE,
    body: JSON.stringify(value),
    headers,
  };
}

function failure(
  status: number,
  error: string,
  message: string,
  more?: object,
  headers?: Record<string, string>
) {
  return json(status, { error, message, ...more }, headers);
}

/** `{...fields, "project": <stored JSON text>}` without parsing the project again. */
function withProject(
  status: number,
  fields: object,
  project: string
): ApiResponse {
  const head = JSON.stringify(fields);
  return {
    status,
    contentType: JSON_TYPE,
    body: `${head.slice(0, -1)},"project":${project}}`,
  };
}

const notFound = () =>
  failure(404, "not-found", "There is nothing at this address.");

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

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return failure(400, "invalid-json", "The body isn't valid UTF-8 JSON.");
  }
  if (!isObject(value))
    return failure(400, "invalid-request", "The body must be a JSON object.");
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

const isResponse = (value: object): value is ApiResponse => "status" in value;

function isJsonType(contentType: string | undefined): boolean {
  return contentType?.split(";")[0].trim().toLowerCase() === "application/json";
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

/** The API over a store: `handle()` turns one request into one response. */
export interface Api {
  handle(request: ApiRequest): Promise<ApiResponse>;
}

export function createApi(store: ProjectStore, options: ApiOptions = {}): Api {
  const basePath = (options.basePath ?? "").replace(/\/+$/, "");

  // Writes go one at a time, each reading its body only once the one before has been saved, so
  // the memory a write takes (the body, its text, the parsed tree) is never paid twice at once.
  let lastWrite: Promise<unknown> = Promise.resolve();
  function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
    const done = lastWrite.then(work);
    lastWrite = done.catch(() => undefined);
    return done;
  }

  function projectRoute(
    method: string,
    id: string,
    request: ApiRequest,
    query: string
  ): Promise<ApiResponse> | ApiResponse {
    if (method === "GET") {
      const head = store.get(id);
      return head ? projectResponse(head) : notFound();
    }
    if (method === "PUT") return save(id, request);
    if (method === "DELETE") {
      const param = new URLSearchParams(query).get("baseRevision");
      if (param === null || !COUNT_PATTERN.test(param)) {
        return failure(
          400,
          "invalid-base-revision",
          "baseRevision must be a whole number, 0 or more."
        );
      }
      const result = store.remove(id, Number(param));
      if (result.kind === "conflict") return conflict(result);
      if (result.kind === "not-found") return notFound();
      return json(200, {
        revision: result.revision,
        updatedAt: result.updatedAt,
      });
    }
    return methodNotAllowed(["GET", "PUT", "DELETE"]);
  }

  async function save(id: string, request: ApiRequest): Promise<ApiResponse> {
    if (!isJsonType(request.contentType)) {
      return failure(
        415,
        "unsupported-media-type",
        "Send the body as Content-Type: application/json."
      );
    }
    const result = await oneAtATime(async () => {
      const parsed = readSave(await request.body());
      if (isResponse(parsed)) return parsed;
      return store.put(
        id,
        parsed.name,
        parsed.projectJson,
        parsed.baseRevision
      );
    });
    if (isResponse(result)) return result;
    if (result.kind === "conflict") return conflict(result);
    if (result.kind === "not-found") {
      return failure(
        404,
        "not-found",
        "No project has this id, so it can only be created with baseRevision 0."
      );
    }
    return json(200, {
      id,
      revision: result.revision,
      updatedAt: result.updatedAt,
    });
  }

  function revisionsRoute(
    id: string,
    revision: string | undefined
  ): ApiResponse {
    if (revision === undefined) {
      const revisions = store.revisions(id);
      return revisions ? json(200, { revisions }) : notFound();
    }
    if (!COUNT_PATTERN.test(revision)) return notFound();
    const stored = store.revision(id, Number(revision));
    return stored ? revisionResponse(stored) : notFound();
  }

  async function route(request: ApiRequest): Promise<ApiResponse> {
    const { method } = request;
    const queryStart = request.url.indexOf("?");
    let path = queryStart < 0 ? request.url : request.url.slice(0, queryStart);
    const query = queryStart < 0 ? "" : request.url.slice(queryStart + 1);
    if (basePath !== "") {
      if (path !== basePath && !path.startsWith(`${basePath}/`))
        return notFound();
      path = path.slice(basePath.length) || "/";
    }
    const segments = path.split("/");
    if (segments[0] !== "") return notFound();
    const [, first, id, third, fourth] = segments;

    if (segments.length === 2 && first === "healthz") {
      if (method !== "GET") return methodNotAllowed(["GET"]);
      return {
        status: 200,
        contentType: "text/plain; charset=utf-8",
        body: "ok",
      };
    }
    if (first !== "projects") return notFound();

    if (segments.length === 2) {
      return method === "GET"
        ? json(200, { projects: store.list() })
        : methodNotAllowed(["GET"]);
    }
    const isRevisions =
      third === "revisions" && (segments.length === 4 || segments.length === 5);
    if (!id || !(segments.length === 3 || isRevisions)) return notFound();
    if (isRevisions && fourth === "") return notFound();
    if (segments.length === 3) {
      if (method !== "GET" && method !== "PUT" && method !== "DELETE")
        return methodNotAllowed(["GET", "PUT", "DELETE"]);
    } else if (method !== "GET") {
      return methodNotAllowed(["GET"]);
    }
    if (!ID_PATTERN.test(id)) {
      return failure(
        400,
        "invalid-id",
        "A project id is 1 to 64 letters, digits, - or _."
      );
    }
    return segments.length === 3
      ? projectRoute(method, id, request, query)
      : revisionsRoute(id, fourth);
  }

  return {
    async handle(request) {
      try {
        return await route(request);
      } catch (error) {
        if (error instanceof BodyTooLargeError) {
          return failure(
            413,
            "payload-too-large",
            `The body is over ${MAX_BODY_BYTES} bytes.`
          );
        }
        throw error;
      }
    },
  };
}
