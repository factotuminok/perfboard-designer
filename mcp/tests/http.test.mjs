import assert from "node:assert/strict";
import {spawn, spawnSync} from "node:child_process";
import {existsSync} from "node:fs";
import {connect} from "node:net";
import {after, before, test} from "node:test";
import {fileURLToPath} from "node:url";

// The Streamable HTTP entry (src/http.ts), as built into dist/http.js: a real server on an ephemeral
// port, called over HTTP as an MCP client does. `npm run build` first.
const ENTRY = fileURLToPath(new URL("../dist/http.js", import.meta.url));
assert.ok(existsSync(ENTRY), "dist/http.js is missing: run `npm run build` in mcp/ first");

const KEY = "test-key-of-at-least-32-characters-long";
const ACCEPT = {"Content-Type": "application/json", Accept: "application/json, text/event-stream"};
const bearer = {...ACCEPT, Authorization: `Bearer ${KEY}`};
const apiKey = {...ACCEPT, "X-API-Key": KEY};

let child, base;
const logged = [];

before(async () => {
  child = spawn(process.execPath, [ENTRY], {
    env: {...process.env, MCP_API_KEY: KEY, PORT: "0", HOST: "127.0.0.1", PERFBOARD_PROJECTS_URL: "off", PERFBOARD_IMAGE_URL: "off"},
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.on("data", data => process.stderr.write(data));
  base = await new Promise((resolve, reject) => {
    child.once("exit", code => reject(new Error(`the server exited with ${code}`)));
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", text => {
      for (const line of text.split("\n")) {
        const listening = /listening on (\S+):(\d+)$/.exec(line);
        if (listening) resolve(`http://${listening[1]}:${listening[2]}`);
        else if (line) logged.push(line);
      }
    });
  });
});

after(async () => {
  if (child.exitCode !== null) return;
  const exited = new Promise(resolve => child.once("exit", (code, signal) => resolve({code, signal})));
  child.kill("SIGTERM");
  // A graceful stop: the process ends by itself with success.
  assert.deepEqual(await exited, {code: 0, signal: null});
});

const rpc = (id, method, params) => ({jsonrpc: "2.0", id, method, params});
const post = (headers, body) => fetch(`${base}/mcp`, {method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body)});

async function called(name, args) {
  const response = await post(bearer, rpc(1, "tools/call", {name, arguments: args}));
  assert.equal(response.status, 200);
  const {result} = await response.json();
  const text = result.content.filter(item => item.type === "text").map(item => item.text).join("\n");
  assert.ok(!result.isError, `${name}: ${text}`);
  return JSON.parse(text);
}

test("/mcp refuses a request without the key or with a wrong one", async () => {
  const missing = await post(ACCEPT, rpc(1, "tools/list"));
  assert.equal(missing.status, 401);
  assert.match(missing.headers.get("www-authenticate"), /^Bearer/);
  for (const headers of [
    {...ACCEPT, Authorization: "Bearer not-the-key"},
    {...ACCEPT, "X-API-Key": "not-the-key"},
    {...ACCEPT, "X-API-Key": KEY.slice(0, -1)},
    {...ACCEPT, "X-API-Key": `${KEY}x`},
    {...ACCEPT, Authorization: "Bearer "},
    {...ACCEPT, "X-API-Key": ""},
  ]) assert.equal((await post(headers, rpc(1, "tools/list"))).status, 401, JSON.stringify(headers));
  // Even a method that would be refused anyway is asked for the key first.
  assert.equal((await fetch(`${base}/mcp`)).status, 401);
});

test("initialize and tools/list answer with either header", async () => {
  for (const headers of [bearer, apiKey]) {
    const init = await post(headers, rpc(1, "initialize", {protocolVersion: "2025-06-18", capabilities: {}, clientInfo: {name: "test", version: "0"}}));
    assert.equal(init.status, 200);
    assert.match(init.headers.get("content-type"), /^application\/json/);
    const {result: started} = await init.json();
    assert.equal(started.serverInfo.name, "perfboard-designer");

    const list = await post(headers, rpc(2, "tools/list"));
    assert.equal(list.status, 200);
    const names = (await list.json()).result.tools.map(tool => tool.name);
    for (const name of ["new_project", "edit_project", "export_gerber", "autoroute"]) assert.ok(names.includes(name), `${name} in ${names.join(", ")}`);
  }
});

test("a project made by one request is found by another", async () => {
  const made = await called("new_project", {type: "pcb", name: "Over HTTP"});
  assert.match(made.projectId, /^p-[0-9a-z]{10}$/);
  const read = await called("get_project", {projectId: made.projectId});
  assert.equal(read.projectId, made.projectId);
  assert.deepEqual(read.project, made.project);
});

test("the request log names the tools and never their arguments", async () => {
  await called("new_project", {type: "perfboard", name: "Secret name 0xC0FFEE"});
  await new Promise(resolve => setTimeout(resolve, 100));
  const lines = logged.join("\n");
  assert.match(lines, /tools\/call new_project/);
  assert.doesNotMatch(lines, /0xC0FFEE|Secret name/);
});

test("/healthz answers without a key and anything else is not found", async () => {
  const health = await fetch(`${base}/healthz`);
  assert.equal(health.status, 200);
  assert.equal(await health.text(), "ok");
  assert.equal((await fetch(`${base}/`)).status, 404);
  assert.equal((await fetch(`${base}/mcp/extra`, {headers: bearer})).status, 404);
  assert.equal(health.headers.get("access-control-allow-origin"), null);
});

test("GET and DELETE on /mcp are not allowed", async () => {
  for (const method of ["GET", "DELETE"]) {
    const response = await fetch(`${base}/mcp`, {method, headers: bearer});
    assert.equal(response.status, 405, method);
    assert.equal(response.headers.get("allow"), "POST");
  }
});

test("a body over 4 MiB is refused", async () => {
  const response = await post(bearer, "x".repeat(4 * 1024 * 1024 + 1));
  assert.equal(response.status, 413);
  const under = await post(bearer, JSON.stringify(rpc(1, "tools/list")) + " ".repeat(1024));
  assert.equal(under.status, 200);
});

// A client that is still sending when it's refused (chunked, so the limit can't be seen from a Content-Length)
// has to get the 413, not a reset: the server drops the rest of the upload instead of closing the connection.
test("a client still uploading past the limit is answered 413, not reset", async () => {
  const {port, hostname} = new URL(base);
  const chunk = Buffer.alloc(256 * 1024, 120);
  const results = [];
  for (let attempt = 0; attempt < 20; attempt++) {
    results.push(await new Promise(resolve => {
      const socket = connect(Number(port), hostname);
      let received = "", reset = false;
      socket.on("data", data => {
        received += data;
        if (received.includes(" 413 ")) socket.destroy();
      });
      socket.on("error", () => { reset = true; });
      socket.on("close", () => resolve({answered: received.includes(" 413 "), reset}));
      socket.write(`POST /mcp HTTP/1.1\r\nHost: test\r\nAuthorization: Bearer ${KEY}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n`);
      for (let sent = 0; sent < 24 * 1024 * 1024 && socket.writable; sent += chunk.length) {
        socket.write(`${chunk.length.toString(16)}\r\n`);
        socket.write(chunk);
        socket.write("\r\n");
      }
      if (socket.writable) socket.write("0\r\n\r\n");
    }));
  }
  assert.deepEqual(results.filter(result => !result.answered || result.reset), [], "every upload past the limit gets its 413");
});

test("a body that is not JSON is a parse error", async () => {
  const response = await post(bearer, "not json");
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.code, -32700);
});

test("it refuses to start without a key of 32 characters", () => {
  for (const key of [undefined, "", "a".repeat(31)]) {
    const env = {...process.env, PORT: "0", HOST: "127.0.0.1"};
    delete env.MCP_API_KEY;
    if (key !== undefined) env.MCP_API_KEY = key;
    const run = spawnSync(process.execPath, [ENTRY], {env, encoding: "utf8", timeout: 20000});
    assert.equal(run.status, 1, `key ${JSON.stringify(key)}`);
    assert.match(run.stderr, /MCP_API_KEY must be set to a key of at least 32 characters/);
  }
});
