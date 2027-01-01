import { mkdirSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import {
  BodyTooLargeError,
  createApi,
  MAX_BODY_BYTES,
  type ApiResponse,
} from "./api.ts";
import { ProjectStore } from "./store.ts";

const PURGE_EVERY_MS = 24 * 60 * 60 * 1000;
/** How long a shutdown waits for requests still being answered before cutting them off. */
const SHUTDOWN_GRACE_MS = 10_000;

export interface ServerOptions {
  port: number;
  /** The address to listen on; default every interface. */
  host?: string;
  /** The SQLite file, or ":memory:". */
  file: string;
  basePath?: string;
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
 * The body, counted as it arrives: past the limit nothing more is kept, only read and dropped so
 * the 413 can still reach the sender on a connection that stays usable. With a Content-Length
 * it's copied into one buffer of that size, so the body is never held twice while it's joined.
 */
function readBody(request: IncomingMessage): Promise<Buffer> {
  const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
  const declared = Number(request.headers["content-length"]);
  if (declared > MAX_BODY_BYTES) {
    request.resume();
    reject(new BodyTooLargeError());
    return promise;
  }
  const whole =
    Number.isInteger(declared) && declared >= 0
      ? Buffer.allocUnsafe(declared)
      : undefined;
  let chunks: Buffer[] = [];
  let total = 0;
  let dropping = false;
  request.on("data", (chunk: Buffer) => {
    if (dropping) return;
    if (total + chunk.length > MAX_BODY_BYTES) {
      dropping = true;
      chunks = [];
      reject(new BodyTooLargeError());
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
  request.on("close", () => reject(new Error("the request ended early")));
  return promise;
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
  const api = createApi(store, { basePath: options.basePath });

  const purge = () => {
    const purged = store.purge();
    if (purged > 0)
      log(
        `${new Date().toISOString()} purged ${purged} deleted project(s) older than 90 days`
      );
  };
  purge();
  const purgeTimer = setInterval(purge, PURGE_EVERY_MS);
  purgeTimer.unref();

  const server = createServer((request, response) => {
    const started = performance.now();
    const target = request.url ?? "/";
    const method = request.method ?? "GET";
    response.on("close", () => {
      const path = target.split("?")[0].slice(0, 200);
      const took = Math.round(performance.now() - started);
      log(
        `${new Date().toISOString()} ${method} ${path} ${
          response.statusCode
        } ${took}ms`
      );
    });
    api
      .handle({
        method,
        url: target,
        contentType: request.headers["content-type"],
        body: () => readBody(request),
      })
      .then((result) => send(response, result))
      .catch((error: unknown) => {
        log(
          `${new Date().toISOString()} error ${method} ${
            target.split("?")[0]
          }: ${String(error)}`
        );
        if (response.headersSent || response.destroyed) {
          response.destroy();
          return;
        }
        send(response, {
          status: 500,
          contentType: "application/json; charset=utf-8",
          body: JSON.stringify({
            error: "internal",
            message: "The server failed to answer.",
          }),
        });
      });
  });
  server.requestTimeout = 120_000;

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
  const dataDir = process.env.DATA_DIR || "./data";
  mkdirSync(dataDir, { recursive: true });
  const file = join(dataDir, "projects.sqlite");
  const running = await startServer({
    port: portFrom(process.env.PORT),
    host: process.env.HOST || "127.0.0.1",
    file,
    basePath: process.env.BASE_PATH,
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
    console.error(error);
    process.exit(1);
  });
}
