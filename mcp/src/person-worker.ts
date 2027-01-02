import {readFile, writeFile} from "node:fs/promises";
import {WebStandardStreamableHTTPServerTransport} from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {createServer} from "./create-server";
import {limitBoardSize} from "./board-limit";
import {setResvgWasm} from "./board-png";
import {HeldProject, setProjectStore} from "./project-handles";
import {summarizeMcpRequest} from "./request-log";
import {httpProjectStorage, ProjectStorage, projectsBaseUrl} from "./stored-projects";
import type {FromWorker, ToWorker, WorkerSettings} from "./person-pool";

// One person's MCP requests, in a process of their own (person-pool.ts), so that whatever a call does
// with its board (parsing, checking, routing, drawing), or does wrong, holds up and takes down
// nobody else's; a process rather than a thread, as running out of memory can end the whole process a
// thread is in. The pool sends one request at a time. The boards in progress stay with the server, as
// text: this process asks for them and hands them back.

// A reply over this is refused rather than copied to the server and sent.
const MAX_REPLY_BYTES = 16 * 1024 * 1024;

const send = (message: FromWorker) => void process.send!(message);

// build.mjs puts resvg's WebAssembly next to this file.
setResvgWasm(() => readFile(new URL("./resvg.wasm", import.meta.url)));
limitBoardSize();

// The first message, before any request.
let settings: WorkerSettings;
let storage: ProjectStorage | undefined;

// What the server is asked to do with the boards, waiting for its answer.
const asked = new Map<number, (answer: {text?: string; error?: string}) => void>();
let asks = 0;
function askBoards(id: string, text?: string): Promise<string | undefined> {
  const ask = ++asks;
  const {promise, resolve, reject} = Promise.withResolvers<string | undefined>();
  asked.set(ask, answer => answer.error ? reject(new Error(answer.error)) : resolve(answer.text));
  send({type: "board", ask, id, ...(text === undefined ? {} : {text})});
  return promise;
}
setProjectStore({
  async get(id) {
    const text = await askBoards(id);
    return text === undefined ? undefined : JSON.parse(text) as HeldProject;
  },
  async put(entry) {
    await askBoards(entry.id, JSON.stringify(entry));
  },
  lifetime: "Ids are your own and last only while the server runs (it may have restarted), until a day unused",
});

// The request being served, for the server to give up on.
let gone: AbortController | undefined;

const jsonReply = (status: number, body: unknown) =>
  send({type: "reply", status, headers: {"content-type": "application/json"}, body: JSON.stringify(body)});

async function serve({headers, body, key, readOnly}: Extract<ToWorker, {type: "request"}>): Promise<void> {
  const leaving = new AbortController();
  gone = leaving;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    send({type: "call", calls: ["unreadable"]});
    jsonReply(400, {jsonrpc: "2.0", error: {code: -32700, message: "Parse error: the body is not JSON."}, id: null});
    return;
  }
  const {id, method}: {id?: unknown; method?: unknown} = parsed && typeof parsed === "object" ? parsed : {};
  const callId = typeof id === "string" || typeof id === "number" ? id : undefined;
  // Told first, so the log and an answer can name the call even if this process never finishes it.
  send({type: "call", calls: summarizeMcpRequest(body).calls, id: callId, tool: method === "tools/call"});

  const server = createServer({
    simulationFlag: settings.simulationFlag,
    editorUrl: settings.editorUrl,
    imageUrl: settings.imageUrl,
    storage,
    projectServer: settings.projectServer,
    projectKey: {key, readOnly},
    gone: leaving.signal,
    // Whoever calls is no friend of this network, and where a link takes a board is not theirs to say.
    fetchLinks: false,
    editorUrlInput: false,
  });
  const transport = new WebStandardStreamableHTTPServerTransport({sessionIdGenerator: undefined, enableJsonResponse: true});
  try {
    await server.connect(transport);
    const response = await transport.handleRequest(new Request("http://localhost/mcp", {method: "POST", headers}), {parsedBody: parsed});
    const text = await response.text();
    if (Buffer.byteLength(text) > MAX_REPLY_BYTES) {
      const message = `The answer is over ${MAX_REPLY_BYTES / 1024 / 1024} MiB, too big to send. Ask for less of it: a part of the board, or fewer entries.`;
      jsonReply(200, method === "tools/call"
        ? {jsonrpc: "2.0", id: callId, result: {content: [{type: "text", text: message}], isError: true}}
        : {jsonrpc: "2.0", id: callId ?? null, error: {code: -32603, message}});
    } else {
      send({type: "reply", status: response.status, headers: Object.fromEntries(response.headers), body: text});
    }
  } finally {
    await transport.close();
    await server.close();
  }
}

process.on("message", (message: ToWorker) => {
  if (message.type === "settings") {
    settings = message.settings;
    storage = settings.projectsUrl ? httpProjectStorage(projectsBaseUrl(settings.projectsUrl)) : undefined;
  } else if (message.type === "request") {
    // Only the kind of failure: a message can hold what a tool was given.
    serve(message).catch(error => {
      console.error(JSON.stringify({error: error instanceof Error ? error.name : "unknown", path: "/mcp"}));
      jsonReply(500, {jsonrpc: "2.0", error: {code: -32603, message: "Internal server error."}, id: null});
    });
  } else if (message.type === "abort") {
    gone?.abort();
  } else {
    asked.get(message.ask)?.(message);
    asked.delete(message.ask);
  }
});

// The server ends this process when it's done with it: a signal meant for both is its to act on.
process.on("SIGINT", () => undefined);
process.on("SIGTERM", () => undefined);
process.on("disconnect", () => process.exit());
process.on("uncaughtException", error => {
  console.error(JSON.stringify({error: error.name, path: "/mcp"}));
  process.exit(1);
});
// Where the machine runs out of memory, Linux should take one of these and not the server.
writeFile("/proc/self/oom_score_adj", "500").catch(() => undefined);
