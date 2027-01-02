import { setMaxListeners } from "node:events";
import { mkdirSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { isIP, type AddressInfo, type Socket } from "node:net";
import { join } from "node:path";
import { createApi } from "./api.ts";
import type { ProviderUrls } from "./auth/oauth.ts";
import { createAuth } from "./auth/routes.ts";
import {
  authSettings,
  SettingsError,
  type AuthSettings,
  type Provider,
} from "./auth/settings.ts";
import {
  BodyTimeoutError,
  BodyTooLargeError,
  failure,
  MAX_BODY_BYTES,
  MAX_SMALL_BODY_BYTES,
  type ApiResponse,
} from "./http.ts";
import { ProjectStore } from "./store.ts";

const PURGE_EVERY_MS = 24 * 60 * 60 * 1000;
/** How long a shutdown waits for requests still being answered before cutting them off. */
const SHUTDOWN_GRACE_MS = 10_000;
/** How long a request's body may take to arrive once it is being read. */
const BODY_TIMEOUT_MS = 30_000;
/** How long a response holding a turn may take to be read, before its connection is cut. */
const SEND_TIMEOUT_MS = 120_000;
/** A backstop on what open connections cost; a proxy in front keeps far fewer. */
const MAX_CONNECTIONS = 512;

export interface ServerOptions {
  port: number;
  /** The address to listen on; default every interface. */
  host?: string;
  /** The SQLite file, or ":memory:". */
  file: string;
  basePath?: string;
  /** Accounts; left out, everyone who can reach the server shares one list of projects. */
  auth?: AuthSettings;
  /** Stands in for Discord and GitHub (tests only). */
  providerUrls?: Partial<Record<Provider, ProviderUrls>>;
  /** Replaces `BODY_TIMEOUT_MS` (tests use a short one). */
  bodyTimeoutMs?: number;
  /** Replaces `SEND_TIMEOUT_MS` (tests use a short one). */
  sendTimeoutMs?: number;
  /** One line per request, and the server's own notices; default stdout. */
  log?: (line: string) => void;
  now?: () => number;
}

export interface RunningServer {
  server: Server;
  store: ProjectStore;
  port: number;
  /** Stops taking requests, finishes the ones being answered, and closes the database. */
  close(): Promise<void>;
}

/**
 * The body, counted as it arrives: past the limit, or out of time, nothing more is kept, only
 * read and dropped so the answer can still reach the sender. A large one with a Content-Length is
 * copied into one buffer of that size, so it is never held twice while it's joined; a small one,
 * which anyone may send, takes only the memory of what has arrived.
 */
function readBody(
  request: IncomingMessage,
  limit: number,
  timeoutMs: number
): Promise<Buffer> {
  const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
  const ended = () => new Error("the request ended early");
  // It can have gone while it waited for its turn to be read, and would send nothing more.
  if (request.destroyed) {
    reject(ended());
    return promise;
  }
  const declared = Number(request.headers["content-length"]);
  if (declared > limit) {
    request.resume();
    reject(new BodyTooLargeError(limit));
    return promise;
  }
  const whole =
    limit > MAX_SMALL_BODY_BYTES && Number.isInteger(declared) && declared >= 0
      ? Buffer.allocUnsafe(declared)
      : undefined;
  let chunks: Buffer[] = [];
  let total = 0;
  let dropping = false;
  const drop = (error: Error) => {
    dropping = true;
    chunks = [];
    reject(error);
  };
  const timer = setTimeout(() => drop(new BodyTimeoutError()), timeoutMs);
  void promise.then(
    () => clearTimeout(timer),
    () => clearTimeout(timer)
  );
  request.on("data", (chunk: Buffer) => {
    if (dropping) return;
    if (total + chunk.length > limit) {
      drop(new BodyTooLargeError(limit));
      return;
    }
    // The parser frames the body by its Content-Length, so it never outgrows `whole`.
    if (whole) chunk.copy(whole, total);
    else chunks.push(chunk);
    total += chunk.length;
  });
  request.on("end", () => {
    if (dropping) return;
    resolve(whole ? whole.subarray(0, total) : Buffer.concat(chunks, total));
  });
  request.on("error", reject);
  request.on("close", () => reject(ended()));
  return promise;
}

/**
 * Who sent the request: the connection's other end, or, behind `trustProxy` proxies that each
 * add the address they got it from, the one that many from the right of X-Forwarded-For.
 * Anything further left is whatever the sender cared to write.
 */
function clientAddress(request: IncomingMessage, trustProxy: number): string {
  if (trustProxy > 0) {
    const forwarded = String(request.headers["x-forwarded-for"] ?? "");
    const address = forwarded.split(",").at(-trustProxy)?.trim();
    if (address && isIP(address)) return address;
  }
  return request.socket.remoteAddress ?? "";
}

/**
 * Calls `sent` once the response has gone or its connection has (`gone`), and cuts a connection
 * that doesn't take it in time. The connection is watched too: on Node 24, a response still
 * queued behind others on it when it goes is never closed itself.
 */
function whenSent(
  response: ServerResponse,
  gone: AbortSignal,
  sent: () => void,
  timeoutMs: number
): void {
  if (gone.aborted) {
    sent();
    return;
  }
  const timer = setTimeout(() => response.req.socket.destroy(), timeoutMs);
  const done = () => {
    clearTimeout(timer);
    response.off("close", done);
    gone.removeEventListener("abort", done);
    sent();
  };
  response.on("close", done);
  gone.addEventListener("abort", done);
}

function send(
  response: ServerResponse,
  { status, contentType, body, headers }: ApiResponse
): void {
  response.writeHead(status, {
    "Content-Type": contentType,
    "Content-Length": Buffer.byteLength(body),
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
    ...headers,
  });
  response.end(body);
}

export async function startServer(
  options: ServerOptions
): Promise<RunningServer> {
  const log = options.log ?? ((line: string) => console.log(line));
  const store = new ProjectStore({ file: options.file, now: options.now });
  if (store.backup)
    log(
      `${new Date().toISOString()} copied the database to ${
        store.backup
      } before adding accounts`
    );
  const auth =
    options.auth &&
    createAuth({
      store,
      settings: options.auth,
      log,
      now: options.now,
      providerUrls: options.providerUrls,
    });
  const api = createApi(store, { basePath: options.basePath, auth });
  const bodyTimeoutMs = options.bodyTimeoutMs ?? BODY_TIMEOUT_MS;
  const sendTimeoutMs = options.sendTimeoutMs ?? SEND_TIMEOUT_MS;
  const trustProxy = options.auth?.trustProxy ?? 0;

  const purge = () => {
    auth?.purge();
    const purged = store.purge();
    if (purged > 0)
      log(
        `${new Date().toISOString()} purged ${purged} deleted project(s) older than 90 days`
      );
  };
  purge();
  const purgeTimer = setInterval(purge, PURGE_EVERY_MS);
  purgeTimer.unref();

  for (const file of store.unrestricted)
    log(
      `${new Date().toISOString()} not permitted to make ${file} private: other users of this machine may be able to read it`
    );

  let toldOfProxy = false;
  /** For each connection, a signal that aborts when it goes. */
  const connections = new WeakMap<Socket, AbortSignal>();
  const server = createServer((request, response) => {
    const gone = connections.get(request.socket)!;
    const started = performance.now();
    const target = request.url ?? "/";
    const method = request.method ?? "GET";
    // The target without its query, and without any API key someone put in the path by mistake.
    const logged = target
      .split("?")[0]
      .replace(/pbd_[A-Za-z0-9_-]{43}/g, "pbd_...")
      .slice(0, 200);
    response.on("close", () => {
      const took = Math.round(performance.now() - started);
      log(
        `${new Date().toISOString()} ${method} ${logged} ${
          response.statusCode
        } ${took}ms`
      );
    });
    // The header means a proxy is in front that the server wasn't told of.
    if (
      options.auth &&
      trustProxy === 0 &&
      !toldOfProxy &&
      request.headers["x-forwarded-for"] !== undefined
    ) {
      toldOfProxy = true;
      log(
        `${new Date().toISOString()} warning: a request came through a proxy but TRUST_PROXY is 0, so every sender counts as one address and one stranger can use up everyone's sign-in attempts. Set TRUST_PROXY to the number of proxies in front (usually 1).`
      );
    }
    api
      .handle({
        method,
        url: target,
        contentType: request.headers["content-type"],
        body: (limit = MAX_BODY_BYTES, timeoutMs = bodyTimeoutMs) =>
          readBody(request, limit, Math.min(timeoutMs, bodyTimeoutMs)),
        cookie: request.headers.cookie,
        authorization: request.headers.authorization,
        origin: request.headers.origin,
        user: request.headers["x-perfboard-user"] as string | undefined,
        address: clientAddress(request, trustProxy),
        gone,
      })
      .then((result) => {
        if (result.sent) whenSent(response, gone, result.sent, sendTimeoutMs);
        send(response, result);
      })
      .catch((error: unknown) => {
        log(
          `${new Date().toISOString()} error ${method} ${logged}: ${String(
            error
          )}`
        );
        if (response.headersSent || response.destroyed) {
          response.destroy();
          return;
        }
        send(
          response,
          failure(500, "internal", "The server failed to answer.")
        );
      });
  });
  server.requestTimeout = 120_000;
  server.maxConnections = MAX_CONNECTIONS;
  server.on("connection", (socket) => {
    const closed = new AbortController();
    // Every request waiting on the connection listens, and pipelining can make those many.
    setMaxListeners(0, closed.signal);
    socket.once("close", () => closed.abort());
    connections.set(socket, closed.signal);
  });

  const listening = Promise.withResolvers<void>();
  server.once("error", listening.reject);
  server.listen(options.port, options.host, () => {
    server.off("error", listening.reject);
    listening.resolve();
  });
  try {
    await listening.promise;
  } catch (error) {
    clearInterval(purgeTimer);
    store.close();
    throw error;
  }
  // Only once it's listening, so a start that fails leaves the last start's invite good.
  const invite = auth?.start();
  if (invite)
    log(
      `${new Date().toISOString()} no admin yet: open ${invite} to make the admin account (works once, for 7 days)`
    );

  return {
    server,
    store,
    port: (server.address() as AddressInfo).port,
    close() {
      const closed = Promise.withResolvers<void>();
      clearInterval(purgeTimer);
      const forced = setTimeout(
        () => server.closeAllConnections(),
        SHUTDOWN_GRACE_MS
      );
      server.close((error) => {
        clearTimeout(forced);
        try {
          store.close();
        } catch (closeError) {
          closed.reject(closeError);
          return;
        }
        if (error) closed.reject(error);
        else closed.resolve();
      });
      server.closeIdleConnections();
      return closed.promise;
    },
  };
}

function portFrom(value: string | undefined): number {
  const port = value === undefined || value === "" ? 8081 : Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new Error(`PORT must be 0 to 65535, not "${value}"`);
  return port;
}

async function main(): Promise<void> {
  // The database and its directory are for this user alone.
  process.umask(0o077);
  // First, so a wrong setting stops the server before it touches the database.
  const auth = authSettings(process.env);
  const dataDir = process.env.DATA_DIR || "./data";
  mkdirSync(dataDir, { recursive: true });
  const file = join(dataDir, "projects.sqlite");
  const running = await startServer({
    port: portFrom(process.env.PORT),
    host: process.env.HOST || "127.0.0.1",
    file,
    basePath: process.env.BASE_PATH,
    auth,
  });
  console.log(
    `${new Date().toISOString()} listening on port ${
      running.port
    }, data in ${file}`
  );

  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.log(
      `${new Date().toISOString()} ${signal}: finishing requests and closing`
    );
    running.close().then(
      () => process.exit(0),
      (error: unknown) => {
        console.error(error);
        process.exit(1);
      }
    );
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof SettingsError ? error.message : error);
    process.exit(1);
  });
}
