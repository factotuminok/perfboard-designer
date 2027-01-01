import {createHash, timingSafeEqual} from "node:crypto";
import {readFile} from "node:fs/promises";
import {createServer as createHttpServer, IncomingMessage, ServerResponse} from "node:http";
import {StreamableHTTPServerTransport} from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {createServer} from "./create-server";
import {setResvgWasm} from "./board-png";
import {summarizeMcpRequest} from "./request-log";
import {httpProjectStorage, projectsBaseUrl} from "./stored-projects";

// The same MCP server as server.ts and worker.ts, over Streamable HTTP from a plain Node process, for
// a private deployment (a container behind an ingress) with one pre-shared key instead of accounts.
// POST /mcp takes JSON-RPC messages and answers with JSON: stateless, as on the Worker, so every
// request gets a fresh server and transport. The projects agents work on stay in memory
// (project-handles.ts's default store), which suits the one process this is meant to be and is lost
// when it restarts. GET /healthz answers without a key, for probes. No CORS headers: nothing calls
// it from a page.
//
// Settings, all environment variables: MCP_API_KEY (required, at least 32 characters), PORT (8090),
// HOST (0.0.0.0), PERFBOARD_EDITOR_URL (where share links open), PERFBOARD_IMAGE_URL and
// PERFBOARD_PROJECTS_URL (the hosted extras, left off unless set), PERFBOARD_SERVER_URL (the project
// storage server in server/, e.g. http://perfboard-designer-server:8081: with it, save_to_server puts
// boards in the user's editor project list; left off unless set), PERFBOARD_MCP_SIMULATION.

const MIN_KEY_LENGTH = 32;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
// How long an oversized upload may keep sending after it was refused.
const DRAIN_MS = 10_000;
// Lets the requests in flight finish on SIGTERM, but not forever.
const SHUTDOWN_GRACE_MS = 10_000;

const apiKey = process.env.MCP_API_KEY ?? "";
if (apiKey.length < MIN_KEY_LENGTH) {
  console.error(`MCP_API_KEY must be set to a key of at least ${MIN_KEY_LENGTH} characters (it is ${apiKey.length ? `${apiKey.length}` : "not set"}).`);
  process.exit(1);
}
const port = Number(process.env.PORT || 8090);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error(`PORT must be a port number, not "${process.env.PORT}".`);
  process.exit(1);
}
const host = process.env.HOST || "0.0.0.0";

// build.mjs puts resvg's WebAssembly next to this file.
setResvgWasm(() => readFile(new URL("./resvg.wasm", import.meta.url)));

// The hosted extras are off unless a setting names them.
const optional = (setting: string | undefined) => {
  const value = setting?.trim();
  return value && value !== "off" ? value : undefined;
};
const imageUrl = optional(process.env.PERFBOARD_IMAGE_URL);
const projectsUrl = optional(process.env.PERFBOARD_PROJECTS_URL);
const projectServer = optional(process.env.PERFBOARD_SERVER_URL);
const storage = projectsUrl ? httpProjectStorage(projectsBaseUrl(projectsUrl)) : undefined;

// Digests of one length, so the comparison takes the same time whatever the key a caller sends.
const digest = (text: string) => createHash("sha256").update(text).digest();
const expectedDigest = digest(apiKey);

function authorized(request: IncomingMessage): boolean {
  const bearer = /^Bearer\s+(.+)$/i.exec(request.headers.authorization ?? "")?.[1];
  const header = request.headers["x-api-key"];
  const given = bearer ?? (typeof header === "string" ? header : undefined);
  // An empty key is never right, whatever the comparison says.
  return !!given && timingSafeEqual(digest(given.trim()), expectedDigest);
}

function reply(response: ServerResponse, status: number, body: string, headers: Record<string, string> = {}): void {
  if (response.headersSent) return;
  response.writeHead(status, {"Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", ...headers});
  response.end(body);
}

const jsonRpcError = (response: ServerResponse, status: number, code: number, message: string, headers: Record<string, string> = {}) =>
  reply(response, status, JSON.stringify({jsonrpc: "2.0", error: {code, message}, id: null}), {"Content-Type": "application/json", ...headers});

class TooLarge extends Error {}

// The whole body as text, refused past the limit without reading on.
function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    if (Number(request.headers["content-length"]) > MAX_BODY_BYTES) {
      reject(new TooLarge());
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        request.removeAllListeners("data");
        reject(new TooLarge());
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

async function handleMcp(request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (!authorized(request)) {
    reply(response, 401, "Unauthorized: send the server's key as `Authorization: Bearer <key>` or `X-API-Key: <key>`.\n",
      {"WWW-Authenticate": 'Bearer realm="perfboard-mcp"'});
    return;
  }
  // Stateless, so no stream for server-sent messages to open and no session to end.
  if (request.method !== "POST") {
    reply(response, 405, "Method not allowed: POST JSON-RPC messages to /mcp.\n", {Allow: "POST"});
    return;
  }

  let body: string;
  try {
    body = await readBody(request);
  } catch (error) {
    if (error instanceof TooLarge) {
      jsonRpcError(response, 413, -32600, `Request body over ${MAX_BODY_BYTES / 1024 / 1024} MiB.`);
      // The rest of the upload isn't wanted, but closing the connection while the client is still sending makes
      // it see a reset instead of this answer (which is why this is no `Connection: close`): read and drop what's
      // left, and give up on a client that keeps sending.
      request.resume();
      const giveUp = setTimeout(() => request.destroy(), DRAIN_MS);
      giveUp.unref();
      request.once("close", () => clearTimeout(giveUp));
      return;
    }
    throw error;
  }

  const started = Date.now();
  // Which tools the request calls and nothing else from it: arguments hold boards, and a projectId
  // grants write access to its project (request-log.ts).
  const {calls, bytes} = summarizeMcpRequest(body);
  response.once("close", () => console.log(JSON.stringify({calls, bytes, status: response.statusCode, ms: Date.now() - started})));

  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    jsonRpcError(response, 400, -32700, "Parse error: the body is not JSON.");
    return;
  }

  const server = createServer({
    simulationFlag: process.env.PERFBOARD_MCP_SIMULATION,
    editorUrl: process.env.PERFBOARD_EDITOR_URL,
    imageUrl,
    storage,
    projectServer,
  });
  const transport = new StreamableHTTPServerTransport({sessionIdGenerator: undefined, enableJsonResponse: true});
  response.once("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(request, response, parsed);
}

const httpServer = createHttpServer(async (request, response) => {
  const {pathname} = new URL(request.url ?? "/", "http://localhost");
  try {
    if (pathname === "/healthz" && (request.method === "GET" || request.method === "HEAD")) reply(response, 200, "ok");
    else if (pathname === "/mcp") await handleMcp(request, response);
    else reply(response, 404, "Not found: the MCP server is at /mcp.\n");
  } catch (error) {
    // Only the kind of failure: a message can hold what a tool was given.
    console.error(JSON.stringify({error: error instanceof Error ? error.name : "unknown", path: pathname}));
    jsonRpcError(response, 500, -32603, "Internal server error.");
  }
});

httpServer.listen(port, host, () => {
  const address = httpServer.address();
  console.log(`perfboard-designer MCP server listening on ${typeof address === "object" && address ? `${address.address}:${address.port}` : address}`);
});

let stopping = false;
function stop(): void {
  if (stopping) return;
  stopping = true;
  const forced = setTimeout(() => process.exit(1), SHUTDOWN_GRACE_MS);
  forced.unref();
  httpServer.close(() => process.exit(0));
  httpServer.closeIdleConnections();
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
