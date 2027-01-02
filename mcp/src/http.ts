import {createHash, timingSafeEqual} from "node:crypto";
import {readFile} from "node:fs/promises";
import {createServer as createHttpServer, IncomingMessage, ServerResponse} from "node:http";
import {StreamableHTTPServerTransport} from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {createServer} from "./create-server";
import {setResvgWasm} from "./board-png";
import {summarizeMcpRequest} from "./request-log";
import {httpProjectStorage, projectsBaseUrl} from "./stored-projects";
import {peopleStores} from "./people-store";
import {Call, personPool} from "./person-pool";
import {clientAddress, keyCheckLimits} from "./address-limits";
import {checkKey, KEY_FORM, storageBase} from "./tools/server-storage-api";

// The same MCP server as server.ts and worker.ts, over Streamable HTTP from a plain Node process, for
// a private deployment (a container behind an ingress). POST /mcp takes JSON-RPC messages and answers
// with JSON: stateless, as on the Worker, so every request gets a fresh server and transport. The
// projects agents work on stay in memory, which suits the one process this is meant to be and is lost
// when it restarts. GET /healthz answers without a key, for probes. No CORS headers: nothing calls it
// from a page.
//
// Who may call it is one of two things. With MCP_API_KEY, whoever has that one shared key, and all
// share the projects in progress (project-handles.ts's default store). Without it and with a project
// storage server that has accounts, whoever sends an API key of one of them: the storage server is
// asked whose it is on every request, each person's projects in progress are their own
// (people-store.ts), and the storage tools see and save only theirs. Those people are not trusted
// with the process: each one's requests are served in a child process of their own (person-pool.ts),
// and this one only does HTTP, keys, limits and keeping their boards as text.
//
// Settings, all environment variables: MCP_API_KEY (at least 32 characters; required unless
// PERFBOARD_SERVER_URL is set), PORT (8090), HOST (0.0.0.0), PERFBOARD_EDITOR_URL (where share links
// open), PERFBOARD_IMAGE_URL and PERFBOARD_PROJECTS_URL (the hosted extras, left off unless set),
// PERFBOARD_SERVER_URL (the project storage server in server/, e.g.
// http://perfboard-designer-server:8081: with it, save_to_server puts boards in the user's editor
// project list; left off unless set), PERFBOARD_MCP_SIMULATION; and with people's own keys
// TRUST_PROXY (how many proxies are in front, 0), MCP_WORKERS (child processes at once, 16),
// MCP_WORKER_MEMORY_MB (each one's heap, 256) and MCP_REQUEST_SECONDS (a request's deadline, 60).

const MIN_KEY_LENGTH = 32;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
// How long an oversized upload may keep sending after it was refused.
const DRAIN_MS = 10_000;
// Lets the requests in flight finish on SIGTERM, but not forever.
const SHUTDOWN_GRACE_MS = 10_000;
// With people's own keys: requests of one person being served at once, and how long the storage
// server has to say whose a key is. What may be asked of it at once is address-limits.ts's.
const REQUESTS_PER_PERSON = 4;
const KEY_CHECK_TIMEOUT_MS = 10_000;
const SWEEP_MS = 10 * 60 * 1000;

// A setting that's a whole number of at least `least`.
function wholeSetting(name: string, fallback: number, least = 1): number {
  const value = Number(process.env[name]?.trim() || fallback);
  if (!Number.isInteger(value) || value < least) {
    console.error(`${name} must be a whole number of at least ${least}, not "${process.env[name]}".`);
    process.exit(1);
  }
  return value;
}

// The hosted extras are off unless a setting names them.
const optional = (setting: string | undefined) => {
  const value = setting?.trim();
  return value && value !== "off" ? value : undefined;
};
const projectServer = optional(process.env.PERFBOARD_SERVER_URL);

const sharedKey = process.env.MCP_API_KEY ?? "";
// Set when callers bring their own keys.
const keyServer = !sharedKey && projectServer ? storageBase(projectServer) : undefined;
if (!keyServer && sharedKey.length < MIN_KEY_LENGTH) {
  console.error(`MCP_API_KEY must be set to a key of at least ${MIN_KEY_LENGTH} characters (it is ${sharedKey.length ? `${sharedKey.length}` : "not set"}), or PERFBOARD_SERVER_URL to a project storage server with accounts, for each person's own key.`);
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

const imageUrl = optional(process.env.PERFBOARD_IMAGE_URL);
const projectsUrl = optional(process.env.PERFBOARD_PROJECTS_URL);
const storage = projectsUrl ? httpProjectStorage(projectsBaseUrl(projectsUrl)) : undefined;

// Digests of one length, so the comparison takes the same time whatever the key a caller sends.
const digest = (text: string) => createHash("sha256").update(text).digest();
const expectedDigest = digest(sharedKey);

// With people's own keys: their boards, their processes and what an address may ask of the key check.
const personal = keyServer ? personalServing(keyServer) : undefined;

function personalServing(projectServer: string) {
  const trustProxy = wholeSetting("TRUST_PROXY", 0, 0);
  const requestSeconds = wholeSetting("MCP_REQUEST_SECONDS", 60);
  const stores = peopleStores();
  const checks = keyCheckLimits();
  const pool = personPool({
    // build.mjs puts the child process's bundle next to this file.
    script: new URL("./person-worker.js", import.meta.url),
    settings: {
      simulationFlag: process.env.PERFBOARD_MCP_SIMULATION,
      editorUrl: process.env.PERFBOARD_EDITOR_URL,
      imageUrl,
      projectsUrl,
      projectServer,
    },
    most: wholeSetting("MCP_WORKERS", 16),
    deadlineMs: requestSeconds * 1000,
    memoryMb: wholeSetting("MCP_WORKER_MEMORY_MB", 256, 128),
  });
  setInterval(() => {
    stores.sweep();
    checks.sweep();
  }, SWEEP_MS).unref();
  process.on("exit", () => pool.stop());
  return {trustProxy, requestSeconds, checks, stores, pool};
}

// Who a request is from: nobody in particular with the shared key, else a person and their key.
interface Caller {
  person?: {id: string; username: string; key: string; readOnly: boolean};
}
interface Refusal {
  status: number;
  message: string;
  headers?: Record<string, string>;
}

const UNAUTHORIZED: Refusal = {
  status: 401,
  message: keyServer
    ? "Unauthorized: send your API key (made in the editor's account dialog) as `Authorization: Bearer <key>` or `X-API-Key: <key>`."
    : "Unauthorized: send the server's key as `Authorization: Bearer <key>` or `X-API-Key: <key>`.",
  headers: {"WWW-Authenticate": 'Bearer realm="perfboard-mcp"'},
};
const busy = (status: number, message: string): Refusal => ({status, message, headers: {"Retry-After": "5"}});

// What's answered when a key may not be checked now.
const NO_TURN = {
  address: {status: 429, message: "Too many keys from your address. Try again later."},
  person: {status: 429, message: "Too many requests at once with your keys. Try again in a moment."},
  full: {status: 503, message: "Too many keys are being checked. Try again in a moment."},
};

let warnedOfProxy = false;

// Whose request this is, asked of nothing but its headers, and with people's own keys of the storage
// server, every time, so a deleted key or a blocked person stops at once.
async function admit(request: IncomingMessage): Promise<Caller | Refusal> {
  const bearer = /^Bearer\s+(.+)$/i.exec(request.headers.authorization ?? "")?.[1];
  const header = request.headers["x-api-key"];
  const key = (bearer ?? (typeof header === "string" ? header : undefined))?.trim();
  if (!keyServer || !personal) {
    // An empty key is never right, whatever the comparison says.
    return key && timingSafeEqual(digest(key), expectedDigest) ? {} : UNAUTHORIZED;
  }
  if (!warnedOfProxy && personal.trustProxy === 0 && request.headers["x-forwarded-for"] !== undefined) {
    warnedOfProxy = true;
    console.error("warning: a request came through a proxy but TRUST_PROXY is 0, so every sender counts as one address and one stranger can use up everyone's key checks. Set TRUST_PROXY to the number of proxies in front (usually 1).");
  }
  if (!key || !KEY_FORM.test(key)) return UNAUTHORIZED;
  const turn = personal.checks.start(clientAddress(request, personal.trustProxy), key);
  if ("why" in turn) return {...NO_TURN[turn.why], headers: {"Retry-After": `${turn.wait}`}};
  const check = await checkKey({base: keyServer, key}, KEY_CHECK_TIMEOUT_MS);
  turn.done(check.kind === "ok" ? {person: check.userId} : check.kind === "bad-key" ? "bad-key" : "unknown");
  switch (check.kind) {
    case "ok":
      return {person: {id: check.userId, username: check.username, key, readOnly: check.scope === "read"}};
    case "bad-key":
      return UNAUTHORIZED;
    case "blocked":
      return {status: 403, message: "This account is blocked."};
    case "no-accounts":
      console.error(JSON.stringify({error: "key-check", storage: "no-accounts"}));
      return busy(503, "The project storage server has no accounts (or PERFBOARD_SERVER_URL isn't its address), so nobody can be let in.");
    case "unavailable":
      console.error(JSON.stringify({error: "key-check", storage: check.status ?? "unreachable"}));
      return busy(503, "The project storage server couldn't be asked about this key. Try again in a moment.");
  }
}

// Each person's requests being served.
const serving = new Map<string, number>();

// Counts this request as one of the person's until its response is done with; false when they have
// as many as they may.
function takeTurn(userId: string, response: ServerResponse): boolean {
  const count = serving.get(userId) ?? 0;
  if (count >= REQUESTS_PER_PERSON) return false;
  serving.set(userId, count + 1);
  response.once("close", () => {
    const left = serving.get(userId)! - 1;
    if (left) serving.set(userId, left);
    else serving.delete(userId);
  });
  return true;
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

// A request made with a person's own key, served in their process.
async function servePerson(
  {pool, stores, requestSeconds}: NonNullable<typeof personal>, person: NonNullable<Caller["person"]>,
  request: IncomingMessage, response: ServerResponse, body: string,
): Promise<void> {
  const started = Date.now();
  let call: Call = {calls: ["unreadable"]};
  let failed: string | undefined;
  const leaving = new AbortController();
  response.once("close", () => {
    leaving.abort();
    console.log(JSON.stringify({user: person.username, calls: call.calls, bytes: body.length, status: response.statusCode, ms: Date.now() - started, failed}));
  });
  // A batch would be many calls in one request, past every limit that counts requests.
  if (body.trimStart().startsWith("[")) {
    call = {calls: ["batch"]};
    jsonRpcError(response, 400, -32600, "Batches aren't accepted: send one message in each request.");
    return;
  }
  const headers: Record<string, string> = {};
  for (const name of ["content-type", "accept", "mcp-protocol-version"]) {
    const value = request.headers[name];
    if (typeof value === "string") headers[name] = value;
  }
  // Boards are kept for the person and the key's scope, so a read key can't push out the others'.
  // The process is the person's, whichever key: one thing of theirs is worked on at a time.
  const boards = stores.of(`${person.id} ${person.readOnly ? "read" : "write"}`);
  const outcome = await pool.serve(person.id, boards, {headers, body, key: person.key, readOnly: person.readOnly}, leaving.signal, told => call = told);
  switch (outcome.kind) {
    case "reply":
      // The process's own headers as they are: reply()'s Content-Type would be sent beside theirs.
      response.writeHead(outcome.status, {"cache-control": "no-store", ...outcome.headers});
      response.end(outcome.body);
      break;
    case "busy":
      jsonRpcError(response, 503, -32603, "The server is busy with other people's requests. Try again in a moment.", {"Retry-After": "5"});
      break;
    case "failed": {
      failed = outcome.why;
      const why = outcome.why === "deadline" ? `That took more than ${requestSeconds} seconds, so it was stopped.`
        : outcome.why === "memory" ? "That needed more memory than this server allows, so it was stopped."
          : "That stopped unexpectedly and was abandoned.";
      const message = `${why} Your boards in progress are kept. Ask for less at once: a smaller board, fewer ops, or autoroute and autoplace on only some of it.`;
      if (call.tool && call.id !== undefined) {
        reply(response, 200, JSON.stringify({jsonrpc: "2.0", id: call.id, result: {content: [{type: "text", text: message}], isError: true}}), {"Content-Type": "application/json"});
      } else {
        reply(response, call.id === undefined ? 500 : 200, JSON.stringify({jsonrpc: "2.0", error: {code: -32603, message}, id: call.id ?? null}), {"Content-Type": "application/json"});
      }
    }
  }
}

async function handleMcp(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const caller = await admit(request);
  if ("status" in caller) {
    reply(response, caller.status, `${caller.message}\n`, caller.headers);
    return;
  }
  // Gone while the key was checked: nothing would ever end its turn or its upload.
  if (request.socket.destroyed) return;
  // Stateless, so no stream for server-sent messages to open and no session to end.
  if (request.method !== "POST") {
    reply(response, 405, "Method not allowed: POST JSON-RPC messages to /mcp.\n", {Allow: "POST"});
    return;
  }
  const {person} = caller;
  if (person && !takeTurn(person.id, response)) {
    reply(response, 429, `Too many requests at once: at most ${REQUESTS_PER_PERSON}.\n`, {"Retry-After": "1"});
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

  if (person) return servePerson(personal!, person, request, response, body);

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
    fetchLinks: true,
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
  // The path alone, compared as text: parsing what a stranger sends as a URL can throw.
  const pathname = (request.url ?? "/").split("?", 1)[0];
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
