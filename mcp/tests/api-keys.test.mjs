import assert from "node:assert/strict";
import {spawn, spawnSync} from "node:child_process";
import {existsSync} from "node:fs";
import {createServer as createHttpServer} from "node:http";
import {connect} from "node:net";
import {after, before, test} from "node:test";
import {fileURLToPath} from "node:url";
import {deflateRawSync} from "node:zlib";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
import {startAuthServer} from "../../server/tests/auth-support.mjs";
// Node reads these as they are.
import {peopleStores} from "../src/people-store.ts";

// People's own API keys: the built HTTP and stdio servers (`npm run build` first) against the real
// storage server (server/) with accounts on, called over HTTP and stdio as MCP clients call them.
const HTTP = fileURLToPath(new URL("../dist/http.js", import.meta.url));
const STDIO = fileURLToPath(new URL("../dist/server.js", import.meta.url));
assert.ok(existsSync(HTTP) && existsSync(STDIO), "dist/ is missing: run `npm run build` in mcp/ first");

const pause = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms));
// Waits for what happens in another process, however slow the machine.
async function until(condition, what) {
  for (const end = Date.now() + 30_000; !condition(); await pause()) assert.ok(Date.now() < end, `waited for ${what}`);
}
const unknownKey = letter => `pbd_${letter.repeat(43)}`;

// Only what's named here, so nothing of the machine's settings reaches the server.
const environment = extra => ({PATH: process.env.PATH, PORT: "0", HOST: "127.0.0.1", PERFBOARD_PROJECTS_URL: "off", PERFBOARD_IMAGE_URL: "off", ...extra});

// Everything any server printed or answered, which no key may be in.
const printed = [];
const answered = [];
const children = [];

async function startMcp(env, nodeOptions = []) {
  const child = spawn(process.execPath, [...nodeOptions, HTTP], {env: environment(env), stdio: ["ignore", "pipe", "pipe"]});
  children.push(child);
  const lines = [];
  const base = await new Promise((resolve, reject) => {
    child.once("exit", code => reject(new Error(`the server exited with ${code}: ${lines.join("\n")}`)));
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", text => {
        for (const line of text.split("\n").filter(Boolean)) {
          lines.push(line);
          printed.push(line);
          const listening = /listening on (\S+):(\d+)$/.exec(line);
          if (listening) resolve(`http://${listening[1]}:${listening[2]}`);
        }
      });
    }
  });
  return {base, lines};
}

// A stand-in storage server, for what the real one doesn't do.
const stubs = [];
async function stub(handle) {
  const server = createHttpServer(handle);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  stubs.push(server);
  return `http://127.0.0.1:${server.address().port}`;
}
const sendJson = (response, status, body, headers = {}) => {
  response.writeHead(status, {"Content-Type": "application/json", ...headers});
  response.end(JSON.stringify(body));
};

async function request(base, key, body, {method = "POST", headers = {}} = {}) {
  const response = await fetch(`${base}/mcp`, {
    method,
    headers: {
      "Content-Type": "application/json", Accept: "application/json, text/event-stream",
      ...(key ? {Authorization: `Bearer ${key}`} : {}), ...headers,
    },
    ...(body === undefined ? {} : {body: typeof body === "string" ? body : JSON.stringify(body)}),
  });
  const text = await response.text();
  answered.push(text);
  return {status: response.status, headers: response.headers, text};
}

async function rpc(base, key, method, params) {
  const reply = await request(base, key, {jsonrpc: "2.0", id: 1, method, params});
  assert.equal(reply.status, 200, `${method}: ${reply.status} ${reply.text.slice(0, 300)}`);
  return JSON.parse(reply.text);
}

async function called(base, key, name, args = {}) {
  const {result, error} = await rpc(base, key, "tools/call", {name, arguments: args});
  assert.ok(result, `${name}: ${error?.message}`);
  const text = result.content.filter(item => item.type === "text").map(item => item.text).join("\n");
  let data = text;
  try {
    data = JSON.parse(text);
  } catch { /* words */ }
  return {data, text, isError: !!result.isError};
}
async function call(base, key, name, args) {
  const reply = await called(base, key, name, args);
  assert.ok(!reply.isError, `${name}: ${reply.text}`);
  return reply.data;
}
async function refused(base, key, name, args) {
  const reply = await called(base, key, name, args);
  assert.ok(reply.isError, `${name} wasn't refused: ${reply.text.slice(0, 300)}`);
  return reply.text;
}
const toolsOf = async (base, key) => (await rpc(base, key, "tools/list")).result.tools;

let storage, mcp, ann, bob, root;
const keys = [];
async function keyOf(page, scope = "write") {
  const made = await page.post("/me/keys", {name: `agent ${keys.length}`, scope});
  assert.equal(made.status, 200, made.text);
  keys.push(made.json.key);
  return made.json;
}

before(async () => {
  storage = await startAuthServer();
  root = storage.seed("root", {admin: true});
  ann = {page: storage.seed("ann")};
  bob = {page: storage.seed("bob")};
  for (const person of [ann, bob]) person.key = (await keyOf(person.page)).key;
  mcp = await startMcp({PERFBOARD_SERVER_URL: storage.url, PERFBOARD_MCP_SIMULATION: "1"});
});

after(async () => {
  await Promise.all(children.filter(child => child.exitCode === null).map(child => {
    const exited = new Promise(resolve => child.once("exit", resolve));
    child.kill("SIGKILL");
    return exited;
  }));
  for (const server of stubs) {
    server.closeAllConnections();
    server.close();
  }
  await storage.close();
});

test("Only a working key gets in, and nothing of anyone else's request is read", async () => {
  for (const headers of [
    {},
    {Authorization: "Bearer nonsense"},
    {Authorization: `Bearer ${unknownKey("A")}`},
    {Authorization: `Bearer ${ann.key}x`},
    {Authorization: "Basic dXNlcjpwYXNz"},
    {"X-API-Key": ann.key.slice(0, -1)},
  ]) {
    const reply = await request(mcp.base, undefined, {jsonrpc: "2.0", id: 1, method: "tools/list"}, {headers});
    assert.equal(reply.status, 401, JSON.stringify(headers));
    assert.match(reply.headers.get("www-authenticate"), /^Bearer/);
  }
  // Over the size limit, and not looked at: the answer is about the key.
  assert.equal((await request(mcp.base, unknownKey("B"), "x".repeat(5 * 1024 * 1024))).status, 401);
  assert.equal((await request(mcp.base, unknownKey("B"), undefined, {method: "GET"})).status, 401);
  assert.equal((await request(mcp.base, ann.key, undefined, {method: "GET"})).status, 405);
  assert.equal((await fetch(`${mcp.base}/healthz`)).status, 200);
  const byHeader = await request(mcp.base, undefined, {jsonrpc: "2.0", id: 1, method: "tools/list"}, {headers: {"X-API-Key": ann.key}});
  assert.equal(byHeader.status, 200);
  assert.equal(byHeader.headers.get("content-type"), "application/json");
  assert.equal(byHeader.headers.get("cache-control"), "no-store");
});

// What each tool that takes a projectId needs beside it. One that isn't here is called with the
// projectId alone, and fails the test below until its arguments are added.
const ARGUMENTS = {edit_project: {ops: [{op: "set_description", text: "Changed by somebody else."}]}, get_part: {ref: "R1"}};

test("Somebody else's projectId is unknown to every tool that takes one, in the words for one that doesn't exist", async () => {
  const {projectId} = await call(mcp.base, ann.key, "new_project", {cols: 12, rows: 8, name: "Ann's"});
  await call(mcp.base, ann.key, "edit_project", {projectId, ops: [{op: "add_part", part: "resistor", ref: "R1", from: [1, 1], to: [4, 1]}]});
  const held = (await call(mcp.base, ann.key, "get_project", {projectId})).project;
  const taking = (await toolsOf(mcp.base, ann.key)).filter(tool => tool.inputSchema.properties?.projectId).map(tool => tool.name);
  for (const name of ["edit_project", "get_project", "save_to_server", "autoroute", "simulate", "make_share_link"]) assert.ok(taking.includes(name), name);

  const nobody = "p-0000000000";
  for (const name of taking) {
    const theirs = await called(mcp.base, bob.key, name, {projectId, ...ARGUMENTS[name]});
    const none = await called(mcp.base, bob.key, name, {projectId: nobody, ...ARGUMENTS[name]});
    assert.ok(theirs.isError, `${name} gave bob ann's project`);
    assert.ok(theirs.text.startsWith(`There's no project "${projectId}" here.`), `${name}: ${theirs.text}`);
    assert.equal(theirs.text.replaceAll(projectId, nobody), none.text, name);
  }
  assert.deepEqual((await call(mcp.base, ann.key, "get_project", {projectId})).project, held, "nothing of it was changed");
  assert.deepEqual((await call(mcp.base, bob.key, "list_server_projects")).projects, [], "nor saved to bob's account");
});

test("list, load, history and save see only the caller's own saved projects", async () => {
  const made = await call(mcp.base, ann.key, "new_project", {cols: 12, rows: 8, name: "Ann's amp"});
  const {serverId} = await call(mcp.base, ann.key, "save_to_server", {projectId: made.projectId});
  assert.deepEqual((await call(mcp.base, ann.key, "list_server_projects")).projects.map(item => item.serverId), [serverId]);
  assert.equal((await call(mcp.base, bob.key, "list_server_projects", {includeDeleted: true})).total, 0);
  assert.match(await refused(mcp.base, bob.key, "load_from_server", {serverId}), /no saved project/);
  assert.match(await refused(mcp.base, bob.key, "load_from_server", {serverId, revision: 1}), /no saved project/);
  assert.match(await refused(mcp.base, bob.key, "server_project_history", {serverId}), /no saved project/);
  const mine = await call(mcp.base, bob.key, "new_project", {cols: 5, rows: 5, name: "Bob's"});
  for (const extra of [{}, {overwrite: true}]) {
    assert.match(await refused(mcp.base, bob.key, "save_to_server", {projectId: mine.projectId, serverId, ...extra}), /has no project/);
  }
  const {json} = await ann.page.get(`/projects/${serverId}`);
  assert.deepEqual([json.name, json.revision], ["Ann's amp", 1]);
});

test("Requests of two people at the same time each keep to their own", async () => {
  for (const [person, name] of [[ann, "Ann's interleaved"], [bob, "Bob's interleaved"]]) {
    const {projectId} = await call(mcp.base, person.key, "new_project", {cols: 8, rows: 8, name});
    person.serverId = (await call(mcp.base, person.key, "save_to_server", {projectId})).serverId;
    person.name = name;
    person.ids = [];
  }
  for (let round = 0; round < 3; round++) {
    await Promise.all([ann, bob, ann, bob, ann, bob].map(async person => {
      // Loading waits for the storage server, so the others' requests are served in between.
      const loaded = await call(mcp.base, person.key, "load_from_server", {serverId: person.serverId});
      assert.equal(loaded.name, person.name);
      person.ids.push(loaded.projectId);
    }));
  }
  for (const [person, other] of [[ann, bob], [bob, ann]]) {
    for (const projectId of person.ids.slice(0, 3)) {
      await call(mcp.base, person.key, "get_project", {projectId});
      assert.match(await refused(mcp.base, other.key, "get_project", {projectId}), /There's no project/);
    }
  }
});

test("A deleted key and a blocked person stop at the next request", async () => {
  const cat = storage.seed("cat");
  const {key, id} = await keyOf(cat);
  const spare = (await keyOf(cat)).key;
  const {projectId} = await call(mcp.base, key, "new_project", {cols: 5, rows: 5});
  await call(mcp.base, spare, "get_project", {projectId});

  assert.equal((await cat.call("DELETE", `/me/keys/${id}`)).status, 200);
  assert.equal((await request(mcp.base, key, {jsonrpc: "2.0", id: 1, method: "tools/list"})).status, 401);
  await call(mcp.base, spare, "get_project", {projectId});

  const block = blocked => root.call("PATCH", `/admin/users/${cat.me.id}`, {body: {blocked}});
  assert.equal((await block(true)).status, 200);
  const reply = await request(mcp.base, spare, {jsonrpc: "2.0", id: 1, method: "tools/list"});
  assert.equal(reply.status, 403);
  assert.match(reply.text, /blocked/);
  assert.equal((await block(false)).status, 200);
  await call(mcp.base, spare, "get_project", {projectId});
});

test("A read key can read what's saved and isn't offered save_to_server", async () => {
  const {key} = await keyOf(ann.page, "read");
  const names = (await toolsOf(mcp.base, key)).map(tool => tool.name);
  assert.ok(!names.includes("save_to_server"), names.join(", "));
  for (const name of ["list_server_projects", "load_from_server", "server_project_history", "new_project"]) assert.ok(names.includes(name), name);
  const {projects: [saved]} = await call(mcp.base, key, "list_server_projects");
  const loaded = await call(mcp.base, key, "load_from_server", {serverId: saved.serverId});
  assert.match(loaded.note, /read-only/);
  const {error, result} = await rpc(mcp.base, key, "tools/call", {name: "save_to_server", arguments: {projectId: loaded.projectId}});
  assert.match(error?.message ?? result.content[0].text, /save_to_server/);
  assert.ok(error || result.isError);
  assert.equal((await ann.page.get(`/projects/${saved.serverId}`)).json.revision, saved.revision);
});

test("The log names who called and which tools, never a key", async () => {
  await call(mcp.base, ann.key, "list_server_projects");
  // Somebody else's earlier line may be the last one until hers arrives.
  await until(() => mcp.lines.map(text => text.startsWith("{") ? JSON.parse(text) : {})
    .findLast(entry => entry.calls?.[0] === "tools/call list_server_projects")?.user === "ann", "ann's log line");
});

test("A request path that isn't a URL is answered, not a way to stop the server", async () => {
  const {port, hostname} = new URL(mcp.base);
  const answer = await new Promise((resolve, reject) => {
    const socket = connect(Number(port), hostname);
    let received = "";
    socket.on("data", data => {
      received += data;
      socket.destroy();
    });
    socket.on("error", reject);
    socket.on("close", () => resolve(received));
    socket.write("GET //[ HTTP/1.1\r\nHost: test\r\nConnection: close\r\n\r\n");
  });
  assert.match(answer, /^HTTP\/1\.1 404 /);
  assert.equal((await fetch(`${mcp.base}/healthz`)).status, 200);
});

// A listener on this network that a caller would like the server to visit.
async function listener() {
  const seen = [];
  const url = await stub((incoming, response) => {
    seen.push(`${incoming.method} ${incoming.url}`);
    sendJson(response, 200, {version: 3, board: {cols: 5, rows: 5}});
  });
  return {url, seen};
}

test("With people's own keys, nothing is fetched from an address a caller names", async () => {
  const inside = await listener();
  const hosted = await listener();
  const {base} = await startMcp({PERFBOARD_SERVER_URL: storage.url, PERFBOARD_PROJECTS_URL: hosted.url});
  // Every input a tool takes an address in: one added later fails here until it's covered.
  const addresses = (await toolsOf(base, ann.key)).flatMap(tool =>
    Object.keys(tool.inputSchema.properties ?? {}).filter(name => /url|link|src|href/i.test(name)).map(name => `${tool.name}.${name}`));
  assert.deepEqual(addresses, ["read_share_link.link"]);

  const target = encodeURIComponent(`${inside.url}/board.json`);
  for (const link of [`#src=${target}`, `https://perfboarddesigner.com/app/#name=x&src=${target}`, `src=${inside.url}/board.json`]) {
    const text = await refused(base, ann.key, "read_share_link", {link});
    assert.match(text, /doesn't fetch.*Download the file yourself and pass its contents as `project`/, link);
  }
  // A snapshot or live link has no address of its own, and nothing in it makes one.
  for (const link of [`#p=${target}`, `#live=${target}`, "#p=..%2F..%2Fsecret", "#live=../../secret"]) {
    await refused(base, ann.key, "read_share_link", {link});
  }
  // Nor does the address in front of one: its id is looked up in the configured storage.
  await call(base, ann.key, "read_share_link", {link: `${inside.url}/app/#p=a-board`});
  await call(base, ann.key, "read_share_link", {link: "#p=a-board"});
  await call(base, ann.key, "read_share_link", {link: "#live=abcdefgh1234"});
  // A src= link to the configured storage is its snapshot, asked for by its id.
  await call(base, ann.key, "read_share_link", {link: `#src=${encodeURIComponent(`${hosted.url}/other-board.json`)}`});

  const project = (await call(base, ann.key, "new_project", {cols: 5, rows: 5})).project;
  // Nor may a caller say where a link opens, which would take the board there when it's clicked.
  const {link} = await call(base, ann.key, "make_share_link", {project, editorUrl: `${inside.url}/app/`});
  assert.ok(link.startsWith("https://perfboarddesigner.com/app/#"), link);

  // A link that carries the project in itself needs nothing fetched.
  await call(base, ann.key, "read_share_link", {link});
  await call(base, ann.key, "read_share_link", {link: `#json=${JSON.stringify(project)}`});

  assert.deepEqual(inside.seen, []);
  assert.deepEqual(hosted.seen, ["GET /a-board.json", "GET /a-board.json", "GET /live/abcdefgh1234.json", "GET /other-board.json"]);
  const description = (await toolsOf(base, ann.key)).find(tool => tool.name === "read_share_link").description;
  assert.match(description, /doesn't fetch the file a src= link points at/);
});

test("With the shared key a src= link is still fetched", async () => {
  const shared = "a-shared-key-of-at-least-32-characters";
  const inside = await listener();
  const {base} = await startMcp({MCP_API_KEY: shared});
  await call(base, shared, "read_share_link", {link: `#src=${encodeURIComponent(`${inside.url}/board.json`)}`});
  assert.deepEqual(inside.seen, ["GET /board.json"]);
});

test("A caller who goes away takes the storage request made for them", async () => {
  let asked, ended;
  const started = new Promise(resolve => asked = resolve);
  const closed = new Promise(resolve => ended = resolve);
  // Answers whose the key is, and never the list.
  const url = await stub((incoming, response) => {
    if (incoming.url === "/key") return sendJson(response, 200, {user: {id: "1", username: "ann"}, scope: "write"});
    response.once("close", ended);
    asked();
  });
  const {base} = await startMcp({PERFBOARD_SERVER_URL: url});
  const leaving = new AbortController();
  const gaveUp = fetch(`${base}/mcp`, {
    method: "POST", signal: leaving.signal,
    headers: {"Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${unknownKey("H")}`},
    body: JSON.stringify({jsonrpc: "2.0", id: 1, method: "tools/call", params: {name: "list_server_projects", arguments: {}}}),
  }).catch(() => "gone");
  await started;
  leaving.abort();
  assert.equal(await gaveUp, "gone");
  // Before the 20 seconds the request would otherwise be given.
  assert.equal(await Promise.race([closed.then(() => "closed"), pause(15_000).then(() => "still asking")]), "closed");
});

// A request left half sent, so it stays one being served.
function halfSent(base, key) {
  const {port, hostname} = new URL(base);
  const socket = connect(Number(port), hostname);
  const sent = {socket, answered: false};
  socket.on("error", () => undefined);
  socket.on("data", () => sent.answered = true);
  socket.write(`POST /mcp HTTP/1.1\r\nHost: test\r\nAuthorization: Bearer ${key}\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{`);
  return sent;
}

test("One person gets at most four requests at once, without holding up another", async () => {
  const held = [];
  const list = {jsonrpc: "2.0", id: 1, method: "tools/list"};
  // Until four half-sent ones are being served: one of these tries can take a turn just as one of
  // those arrives, which is then turned away and sent again.
  let fifth;
  for (let attempt = 0; attempt < 100 && fifth?.status !== 429; attempt++) {
    while (held.filter(sent => !sent.answered).length < 4) held.push(halfSent(mcp.base, ann.key));
    await pause(200);
    fifth = await request(mcp.base, ann.key, list);
  }
  assert.equal(fifth.status, 429);
  assert.match(fifth.text, /Too many requests at once: at most 4/);
  assert.ok(Number(fifth.headers.get("retry-after")) > 0);
  assert.equal((await request(mcp.base, bob.key, list)).status, 200);
  held.findLast(sent => !sent.answered).socket.destroy();
  let again;
  for (let attempt = 0; attempt < 100 && again?.status !== 200; attempt++, await pause(100)) again = await request(mcp.base, ann.key, list);
  assert.equal(again.status, 200);
  for (const {socket} of held) socket.destroy();
});

const LIST = {jsonrpc: "2.0", id: 1, method: "tools/list"};
// A tools/list as it arrives through one proxy from `address`.
const from = (base, key, address) => request(base, key, LIST, {headers: {"X-Forwarded-For": address}});

test("Keys being checked are limited for each address and in all, and each request asks again", async () => {
  const asked = [];
  const url = await stub((incoming, response) => asked.push({response, authorization: incoming.headers.authorization}));
  const {base} = await startMcp({PERFBOARD_SERVER_URL: url, TRUST_PROXY: "1"});
  const no = response => sendJson(response, 401, {error: "bad-key", message: "No."});
  const reached = count => until(() => asked.length >= count, `${count} checks`);

  const waiting = Array.from({length: 4}, () => from(base, unknownKey("C"), "203.0.113.1"));
  await reached(4);
  const fifth = await from(base, unknownKey("C"), "203.0.113.1");
  assert.equal(fifth.status, 429);
  assert.ok(Number(fifth.headers.get("retry-after")) > 0);
  // Seven more addresses fill the 32; one more address has to wait.
  for (let n = 2; n <= 8; n++) waiting.push(...Array.from({length: 4}, () => from(base, unknownKey("C"), `203.0.113.${n}`)));
  await reached(32);
  assert.equal((await from(base, unknownKey("D"), "203.0.113.99")).status, 503);
  assert.equal(asked.length, 32);
  for (const {response, authorization} of asked) {
    assert.equal(authorization, `Bearer ${unknownKey("C")}`);
    no(response);
  }
  assert.deepEqual([...new Set((await Promise.all(waiting)).map(reply => reply.status))], [401]);
  const again = from(base, unknownKey("C"), "203.0.113.1");
  await reached(33);
  no(asked[32].response);
  assert.equal((await again).status, 401);
});

test("A key accepted lately waits behind no stranger's or neighbour's checks, only its own person's", async () => {
  const [lea, leas, max] = ["L", "M", "N"].map(unknownKey);
  const whose = {[lea]: "lea", [leas]: "lea", [max]: "max"};
  // A stranger's two keys: one refused at once, one whose check is never answered until the end.
  const bad = unknownKey("O"), slow = unknownKey("P");
  const held = [];
  let holding = false;
  const accept = (response, person) => sendJson(response, 200, {user: {id: person, username: person}, scope: "write"});
  const url = await stub((incoming, response) => {
    const key = incoming.headers.authorization.slice("Bearer ".length);
    const person = whose[key];
    if (key === slow || (person && holding)) held.push({response, person});
    else if (person) accept(response, person);
    else sendJson(response, 401, {error: "bad-key", message: "No."});
  });
  const {base} = await startMcp({PERFBOARD_SERVER_URL: url, TRUST_PROXY: "1"});
  const reached = count => until(() => held.length >= count, `${count} checks`);
  const home = "203.0.113.1";
  for (const key of [lea, leas, max]) assert.equal((await from(base, key, home)).status, 200);

  // The address's failures, and then its four places, all used up.
  for (let n = 0; n < 26; n++) assert.equal((await from(base, bad, home)).status, 401);
  const stuck = Array.from({length: 4}, () => from(base, slow, home));
  await reached(4);
  assert.equal((await from(base, bad, home)).status, 429);
  assert.equal((await from(base, max, home)).status, 200);
  // And the 32 places all unknown keys share, filled from other addresses.
  for (let n = 2; n <= 8; n++) stuck.push(...Array.from({length: 4}, () => from(base, slow, `203.0.113.${n}`)));
  await reached(32);
  assert.equal((await from(base, slow, "203.0.113.99")).status, 503);
  assert.equal((await from(base, max, home)).status, 200);

  // One person's flood, with both their keys: 8 are checked at once, the rest turned away, and
  // another person's key still gets its check.
  holding = true;
  const turnedAway = [];
  const flood = Array.from({length: 12}, (_, n) => from(base, n % 2 ? lea : leas, home).then(reply => {
    if (reply.status === 429) turnedAway.push(reply);
    return reply;
  }));
  await reached(40);
  await until(() => turnedAway.length === 4, "the rest of the flood");
  for (const reply of turnedAway) assert.match(reply.text, /Too many requests at once with your keys/);
  const other = from(base, max, "203.0.113.7");
  await reached(41);
  assert.equal(held[40].person, "max");
  accept(held[40].response, "max");
  assert.equal((await other).status, 200);
  assert.equal(held.length, 41);

  for (const {response, person} of held.slice(0, 40)) {
    if (person) accept(response, person);
    else sendJson(response, 401, {error: "bad-key", message: "No."});
  }
  await Promise.all([...stuck, ...flood]);
});

test("An address that keeps sending bad keys is turned away, and others are not", async () => {
  const fay = storage.seed("fay");
  const recent = (await keyOf(fay)).key, later = (await keyOf(fay)).key;
  const {base} = await startMcp({PERFBOARD_SERVER_URL: storage.url, TRUST_PROXY: "1"});
  const stranger = "198.51.100.7";
  assert.equal((await from(base, recent, stranger)).status, 200);
  for (let n = 0; n < 30; n++) assert.equal((await from(base, unknownKey("I"), stranger)).status, 401, `bad key ${n}`);
  const barred = await from(base, unknownKey("I"), stranger);
  assert.equal(barred.status, 429);
  assert.ok(Number(barred.headers.get("retry-after")) > 60);
  // A neighbour's key that was accepted a moment ago still gets in; one that wasn't must wait.
  assert.equal((await from(base, recent, stranger)).status, 200);
  assert.equal((await from(base, later, stranger)).status, 429);
  assert.equal((await from(base, later, "198.51.100.8")).status, 200);
  // What a caller claims further left in the header is not their address.
  assert.equal((await from(base, unknownKey("I"), `192.0.2.1, ${stranger}`)).status, 429);
  // An IPv6 sender has a whole /48.
  for (let n = 0; n < 30; n++) await from(base, unknownKey("J"), `2001:db8:1:${n}::1`);
  assert.equal((await from(base, unknownKey("J"), "2001:db8:1:ffff::9")).status, 429);
  assert.equal((await from(base, unknownKey("J"), "2001:db8:2::1")).status, 401);
});

test("Behind a proxy without TRUST_PROXY, every sender is one address, said once", async () => {
  const {base, lines} = await startMcp({PERFBOARD_SERVER_URL: storage.url});
  await from(base, ann.key, "203.0.113.5");
  await from(base, ann.key, "203.0.113.6");
  // Both requests' own lines are in, so a second warning would be too.
  await until(() => lines.filter(line => line.includes('"user":"ann"')).length === 2, "both requests' log lines");
  await pause(100);
  assert.equal(lines.filter(line => line.includes("TRUST_PROXY")).length, 1);
});

test("A storage server that's down, has no accounts or answers oddly lets nobody in", async () => {
  const list = {jsonrpc: "2.0", id: 1, method: "tools/list"};
  const followed = [];
  const elsewhere = await stub((incoming, response) => {
    followed.push(incoming.headers.authorization);
    sendJson(response, 200, {user: {id: "1", username: "eve"}, scope: "write"});
  });
  let answer;
  const odd = await stub((incoming, response) => answer(response));
  const {base, lines} = await startMcp({PERFBOARD_SERVER_URL: odd});
  const person = {id: "1", username: "ann"};
  for (const [what, respond] of Object.entries({
    "a 500": response => sendJson(response, 500, {error: "server-error", message: "boom"}),
    "a page": response => response.end("<!doctype html>"),
    "no scope": response => sendJson(response, 200, {user: person}),
    "no user": response => sendJson(response, 200, {scope: "write"}),
    "a 401 that isn't about the key": response => sendJson(response, 401, {message: "proxy password"}),
    "a redirect": response => sendJson(response, 302, {}, {Location: `${elsewhere}/key`}),
  })) {
    answer = respond;
    const reply = await request(base, unknownKey("E"), list);
    assert.equal(reply.status, 503, what);
    assert.doesNotMatch(reply.text, /"tools"/);
  }
  assert.deepEqual(followed, [], "the key follows no redirect");
  await until(() => lines.some(line => line.includes('"key-check"')), "the log of a check that failed");

  const plain = await (await import("../../server/src/server.ts")).startServer({port: 0, host: "127.0.0.1", file: ":memory:", log: () => undefined});
  const without = await startMcp({PERFBOARD_SERVER_URL: `http://127.0.0.1:${plain.port}`});
  const noAccounts = await request(without.base, ann.key, list);
  assert.equal(noAccounts.status, 503);
  assert.match(noAccounts.text, /no accounts/);
  await plain.close();
  // The same server, now gone.
  assert.equal((await request(without.base, ann.key, list)).status, 503);
});

test("With MCP_API_KEY set it's the one shared key, as before, and no key goes to the storage server", async () => {
  const shared = "a-shared-key-of-at-least-32-characters";
  const seen = [];
  const url = await stub((incoming, response) => {
    seen.push({url: incoming.url, authorization: incoming.headers.authorization});
    sendJson(response, 200, {projects: []});
  });
  const {base} = await startMcp({MCP_API_KEY: shared, PERFBOARD_SERVER_URL: url});
  assert.equal((await request(base, ann.key, {jsonrpc: "2.0", id: 1, method: "tools/list"})).status, 401);
  assert.deepEqual((await call(base, shared, "list_server_projects")).projects, []);
  assert.deepEqual(seen, [{url: "/projects", authorization: undefined}]);
  const short = spawnSync(process.execPath, [HTTP], {env: environment({MCP_API_KEY: "short", PERFBOARD_SERVER_URL: url}), encoding: "utf8", timeout: 20000});
  assert.equal(short.status, 1, "a shared key that's too short doesn't fall back to people's keys");
});

test("A person's boards in progress are limited in number and size, and push out nobody else's", async () => {
  const dee = (await keyOf(storage.seed("dee"))).key;
  const theirs = (await call(mcp.base, bob.key, "new_project", {cols: 5, rows: 5})).projectId;
  const make = async name => (await call(mcp.base, dee, "new_project", {cols: 5, rows: 5, ...(name ? {name} : {})})).projectId;
  const ids = [];
  for (let n = 0; n < 51; n++) ids.push(await make());
  assert.match(await refused(mcp.base, dee, "get_project", {projectId: ids[0]}), /There's no project/);
  await call(mcp.base, dee, "get_project", {projectId: ids[1]});

  // Ten boards of 3.5 MiB each are more than 32 MiB; nine aren't.
  const large = [];
  for (let n = 0; n < 10; n++) large.push(await make("x".repeat(3.5 * 1024 * 1024)));
  assert.match(await refused(mcp.base, dee, "get_project", {projectId: large[0]}), /There's no project/);
  assert.match(await refused(mcp.base, dee, "get_project", {projectId: ids[50]}), /There's no project/);
  await call(mcp.base, dee, "get_project", {projectId: large[1]});
  await call(mcp.base, bob.key, "get_project", {projectId: theirs});
});

test("A person's boards are dropped after a day unused", () => {
  const DAY = 24 * 60 * 60 * 1000;
  let time = 0;
  const people = peopleStores(() => time);
  for (const person of ["ann", "bob"]) people.of(person).put("p-1", person);
  time = DAY - 1;
  assert.equal(people.of("ann").get("p-1"), "ann");
  time = DAY + 1;
  people.sweep();
  assert.equal(people.of("ann").get("p-1"), "ann", "used since, so kept");
  assert.equal(people.of("bob").get("p-1"), undefined);
  time += DAY;
  assert.equal(people.of("ann").get("p-1"), undefined);
});

test("A read key's boards push out none of what was made with a writing one", async () => {
  const gus = storage.seed("gus");
  const writing = (await keyOf(gus)).key, reading = (await keyOf(gus, "read")).key;
  const {projectId} = await call(mcp.base, writing, "new_project", {cols: 5, rows: 5});
  for (let n = 0; n < 51; n++) await call(mcp.base, reading, "new_project", {cols: 5, rows: 5});
  await call(mcp.base, writing, "get_project", {projectId});
  assert.match(await refused(mcp.base, reading, "get_project", {projectId}), /There's no project/);
  const saving = (await toolsOf(mcp.base, writing)).find(tool => tool.name === "save_to_server");
  assert.equal(saving.annotations.destructiveHint, true);
});

// A project file with this many short wires, as an attacker would send it.
const wired = count => ({
  version: 10, board: {type: "perfboard", cols: 100, rows: 100},
  wires: Array.from({length: count}, (_, i) => ({from: [i % 99, (i >> 7) % 99], to: [i % 99 + 1, (i >> 7) % 99]})),
});

test("A board of 100,000 wires is turned away at once, however it arrives", async () => {
  const hal = storage.seed("hal");
  const {key} = await keyOf(hal);
  const project = wired(100_000);
  const tooBig = /too big for this server: it has 100000 wires, and at most 3000 are taken/;
  for (const [name, args] of [
    ["validate_project", {project}], ["edit_project", {project, ops: [{op: "set_description", text: "x"}]}],
    ["make_share_link", {project}], ["render_board", {project: JSON.stringify(project)}], ["save_to_server", {project}],
    // The same board as a link carries it, a few hundred kilobytes that unpack to megabytes.
    ["read_share_link", {link: `#z=${deflateRawSync(JSON.stringify(project)).toString("base64url")}`}],
  ]) assert.match(await refused(mcp.base, key, name, args), tooBig, name);
  assert.equal((await hal.get("/projects")).json.projects.length, 0, "none of it was saved");

  // One the editor saved is refused when it's loaded.
  assert.equal((await hal.put("huge", {name: "Huge", project, baseRevision: 0})).status, 200);
  assert.match(await refused(mcp.base, key, "load_from_server", {serverId: "huge"}), tooBig);

  // Nor can ops grow one past the limit.
  const {projectId} = await call(mcp.base, key, "new_project", {cols: 100, rows: 100});
  await call(mcp.base, key, "edit_project", {projectId, ops: wired(3000).wires.map(wire => ({op: "add_wire", ...wire}))});
  assert.match(await refused(mcp.base, key, "edit_project", {projectId, ops: [{op: "add_wire", from: [0, 99], to: [1, 99]}]}),
    /3001 wires.*No change was made|No change was made.*3001 wires/s);
  assert.equal((await call(mcp.base, key, "get_project", {projectId})).project.wires.length, 3000);
});

// Long wires across and down, every one crossing every one the other way.
const crossing = each => ({
  version: 10, board: {type: "perfboard", cols: 200, rows: 200},
  wires: [
    ...Array.from({length: each}, (_, i) => ({from: [0, 1 + i % 198], to: [199, 1 + i % 198]})),
    ...Array.from({length: each}, (_, i) => ({from: [1 + i % 198, 0], to: [1 + i % 198, 199]})),
  ],
});

test("A board whose wires or parts would pile up into millions is refused, and others carry on", async () => {
  const kim = (await keyOf(storage.seed("kim"))).key;
  const theirs = (await call(mcp.base, bob.key, "new_project", {cols: 5, rows: 5})).projectId;
  // 1,500 across and 1,500 down are 2.25 million crossings from a few hundred kilobytes; 400 and 400,
  // 160,000 of them, which only the crossings' own limit catches.
  for (const [board, why] of [
    [crossing(1500), /pass over more than 200000 holes/],
    [crossing(400), /wires cross, touch or lie along each other more than 50000 times/],
  ]) {
    for (const [name, args] of [["validate_project", {}], ["render_board", {format: "png"}], ["get_build_steps", {}], ["save_to_server", {}]]) {
      assert.match(await refused(mcp.base, kim, name, {project: board, ...args}), why, name);
      await call(mcp.base, bob.key, "get_project", {projectId: theirs});
    }
  }
  const over = {version: 10, board: {type: "perfboard", cols: 100, rows: 100}};
  const resistor = {definitionId: "resistor", from: [1, 1], to: [4, 1]};
  const built = (await call(mcp.base, kim, "new_project", {type: "breadboard"})).project;
  built.breadboard.wires = Array.from({length: 400}, () => ({from: [0, 2], to: [25, 2]}));
  for (const [project, why] of [
    // Lying along one another, on a build of the board.
    [built, /lie along each other/],
    // Every part in the same two holes.
    [{...over, placedStandardComponents: Array.from({length: 900}, () => resistor)}, /parts are on top of one another more than 50000 times/],
    [{...over, wires: Array.from({length: 900}, () => ({from: [0, 0], to: [99, 0], via: Array.from({length: 8}, (_, n) => [n, 5])}))}, /more than 8000 straight stretches/],
    [{...over, schematic: {symbols: [], labels: Array.from({length: 1001}, () => ({}))}}, /1001 labels, and at most 1000/],
    [{...over, requirements: {components: [], nets: Array.from({length: 2001}, () => ({})), unused: []}}, /2001 nets, and at most 2000/],
    [{...over, pads: Array.from({length: 3001}, () => ({at: [1, 1]}))}, /3001 pads and notes/],
  ]) assert.match(await refused(mcp.base, kim, "validate_project", {project}), why);
  // A board with a lot of crossings, but not past the limits, is taken.
  await call(mcp.base, kim, "validate_project", {project: crossing(200)});
});

test("A batch is refused before anything in it is read", async () => {
  const batch = Array.from({length: 100}, (_, n) => ({jsonrpc: "2.0", id: n, method: "tools/call", params: {name: "autoroute", arguments: {}}}));
  for (const body of [batch, ` \n[${"1,".repeat(2_000_000)}1]`]) {
    const reply = await request(mcp.base, ann.key, body);
    assert.equal(reply.status, 400);
    assert.match(reply.text, /Batches aren't accepted/);
  }
  const batches = () => mcp.lines.filter(line => line.includes('"batch"'));
  await until(() => batches().length === 2, "their log lines");
  assert.ok(batches().every(line => line.length < 300));
});

test("One person asking for a big board over and over doesn't hold up another", async () => {
  const ivy = (await keyOf(storage.seed("ivy"))).key;
  const {projectId} = await call(mcp.base, ivy, "validate_project", {project: wired(3000)});
  // Bob's process is there before the flood, so what's measured is the waiting, not its start.
  await call(mcp.base, bob.key, "new_project", {cols: 5, rows: 5});
  const served = [];
  const flood = Array.from({length: 60}, () => request(mcp.base, ivy,
    {jsonrpc: "2.0", id: 1, method: "tools/call", params: {name: "validate_project", arguments: {projectId}}}).then(reply => {
    if (reply.status === 200) served.push(performance.now());
    return reply;
  }));
  await call(mcp.base, bob.key, "new_project", {cols: 5, rows: 5});
  const answeredAt = performance.now();
  const statuses = (await Promise.all(flood)).map(reply => reply.status);
  assert.ok(statuses.includes(200) && statuses.includes(429), statuses.join(" "));
  // Checking that board over and over takes seconds: bob didn't wait for it.
  assert.ok(Math.max(...served) > answeredAt, "bob was answered before the last of ivy's were");
});

// Loaded into a server started with it and into its child processes: in a child, asking the storage
// server for one of three projects never comes back, or eats memory until there's none, a little at
// a time or all in one piece (which ends the whole process, not just a thread). It says so when it
// hangs, so a test knows the child is there.
const FAULTS = `data:text/javascript,${encodeURIComponent(`
  import {writeSync} from "node:fs";
  if (process.send) {
    const real = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      if (String(input).includes("/projects/hang-forever")) {
        writeSync(2, "FAULT hang\\n");
        for (;;);
      }
      if (String(input).includes("/projects/eat-memory")) {
        const hoard = [];
        for (;;) hoard.push(new Array(10000).fill(hoard.length));
      }
      if (String(input).includes("/projects/one-big-piece")) new Array(6e7).fill(0.5);
      return real(input, init);
    };
  }
`)}`;

// A server with the faults, and a board each of ann's and bob's on it.
async function faulty(env) {
  const server = await startMcp({PERFBOARD_SERVER_URL: storage.url, ...env}, ["--import", FAULTS]);
  const make = async key => (await call(server.base, key, "new_project", {cols: 5, rows: 5})).projectId;
  return {...server, anns: await make(ann.key), bobs: await make(bob.key)};
}
const hangs = lines => lines.filter(line => line === "FAULT hang").length;
const failedAs = (lines, why) => lines.filter(line => line.includes('"user":"ann"') && line.includes(`"failed":"${why}"`)).length;

test("A person's process gets Node's own settings and nothing else of the server's environment", async () => {
  const tell = `data:text/javascript,${encodeURIComponent(
    'if (process.send) console.error("CHILD ENV " + Object.keys(process.env).sort().join(" "));')}`;
  const {base, lines} = await startMcp(
    {PERFBOARD_SERVER_URL: storage.url, SOME_SECRET: "hush", NODE_EXTRA_CA_CERTS: fileURLToPath(new URL("./no-such.pem", import.meta.url))},
    ["--import", tell]);
  await call(base, ann.key, "new_project", {cols: 5, rows: 5});
  const told = () => lines.find(line => line.startsWith("CHILD ENV"));
  await until(told, "the process to say what it has");
  const names = told().split(" ").slice(2);
  assert.ok(names.includes("NODE_EXTRA_CA_CERTS"), told());
  // NODE_CHANNEL_* is how Node connects the two.
  assert.deepEqual(names.filter(name => !name.startsWith("NODE_")), [], told());
});

test("A process that hangs is ended, and only its own request is lost", async () => {
  const {base, lines, anns, bobs} = await faulty({MCP_REQUEST_SECONDS: "10"});
  let over = false;
  const doomed = called(base, ann.key, "load_from_server", {serverId: "hang-forever"}).finally(() => over = true);
  await until(() => hangs(lines) === 1, "the hang");
  // One of the same person waiting behind it, and one of another's.
  const behind = call(base, ann.key, "get_project", {projectId: anns});
  await call(base, bob.key, "get_project", {projectId: bobs});
  assert.ok(!over, "bob was answered while ann's process hung");
  const reply = await doomed;
  assert.ok(reply.isError);
  assert.match(reply.text, /more than 10 seconds.*boards in progress are kept/);
  assert.equal((await behind).projectId, anns, "served by a new process, her board still there");
  await until(() => failedAs(lines, "deadline") === 1, "its log line");
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
});

// With the usual deadline, which filling the memory stays well inside on a slow machine too.
test("A process that runs out of memory is ended, and only its own request is lost", async () => {
  const {base, lines, anns, bobs} = await faulty({MCP_WORKER_MEMORY_MB: "128"});
  for (const serverId of ["eat-memory", "one-big-piece"]) {
    const doomed = called(base, ann.key, "load_from_server", {serverId});
    const behind = call(base, ann.key, "get_project", {projectId: anns});
    assert.equal((await call(base, bob.key, "get_project", {projectId: bobs})).projectId, bobs);
    const reply = await doomed;
    assert.ok(reply.isError, serverId);
    assert.match(reply.text, /more memory than this server allows/, serverId);
    assert.equal((await behind).projectId, anns, "her board is still there");
  }
  await until(() => failedAs(lines, "memory") === 2, "their log lines");
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
});

test("A person's two keys are served one at a time, and take one process between them", async () => {
  const {base, lines} = await startMcp({PERFBOARD_SERVER_URL: storage.url, MCP_WORKERS: "2", MCP_REQUEST_SECONDS: "5"}, ["--import", FAULTS]);
  const reading = (await keyOf(ann.page, "read")).key;
  const started = Date.now();
  const first = called(base, ann.key, "load_from_server", {serverId: "hang-forever"});
  await until(() => hangs(lines) === 1, "the first hang");
  const second = called(base, reading, "load_from_server", {serverId: "hang-forever"});
  await pause(700);
  // The other of the two places is free.
  await call(base, bob.key, "new_project", {cols: 5, rows: 5});
  await first;
  await second;
  assert.ok(Date.now() - started >= 10_000, "the second started when the first was stopped");
});

test("Only so many processes: an idle one makes room, and with all busy it's 503", async () => {
  const {base, lines} = await startMcp({PERFBOARD_SERVER_URL: storage.url, MCP_WORKERS: "2", MCP_REQUEST_SECONDS: "10"}, ["--import", FAULTS]);
  const jo = (await keyOf(storage.seed("jo"))).key;
  const anns = (await call(base, ann.key, "new_project", {cols: 5, rows: 5})).projectId;
  await call(base, bob.key, "new_project", {cols: 5, rows: 5});
  // A third person takes the place of the one idle longest, whose boards stay.
  await call(base, jo, "new_project", {cols: 5, rows: 5});
  await call(base, ann.key, "get_project", {projectId: anns});

  const stuck = [ann.key, bob.key].map(key => called(base, key, "load_from_server", {serverId: "hang-forever"}));
  await until(() => hangs(lines) === 2, "both hangs");
  const turnedAway = await request(base, jo, LIST);
  assert.equal(turnedAway.status, 503);
  assert.match(turnedAway.text, /busy/);
  for (const reply of await Promise.all(stuck)) assert.match(reply.text, /more than 10 seconds/);
  await call(base, jo, "new_project", {cols: 5, rows: 5});
  await call(base, ann.key, "get_project", {projectId: anns});
});

test("An answer too big to send is said so", async () => {
  const url = await stub((incoming, response) => sendJson(response, 200, incoming.url === "/key"
    ? {user: {id: "1", username: "ann"}, scope: "write"}
    : {projects: Array.from({length: 200}, (_, n) => ({id: `b${n}`, name: "n".repeat(100_000), revision: 1, updatedAt: 1, deleted: false, size: 1}))}));
  const {base} = await startMcp({PERFBOARD_SERVER_URL: url});
  assert.match(await refused(base, unknownKey("K"), "list_server_projects", {limit: 200}), /over 16 MiB/);
});

test("Over stdio, PERFBOARD_API_KEY is who it saves as, and a read key can't save", async () => {
  const eve = storage.seed("eve");
  const using = async key => {
    const client = new Client({name: "test", version: "0.0.0"});
    const transport = new StdioClientTransport({
      command: process.execPath, args: [STDIO], stderr: "pipe",
      env: environment({PERFBOARD_SERVER_URL: storage.url, PERFBOARD_API_KEY: key}),
    });
    await client.connect(transport);
    transport.stderr.on("data", data => printed.push(String(data)));
    const tool = async (name, args = {}) => {
      const {content, isError} = await client.callTool({name, arguments: args});
      answered.push(content[0].text);
      return {text: content[0].text, isError: !!isError};
    };
    return {client, tool, names: (await client.listTools()).tools.map(item => item.name)};
  };

  const writing = await using((await keyOf(eve)).key);
  const reading = await using((await keyOf(eve, "read")).key);
  const stranger = await using(unknownKey("F"));
  try {
    assert.ok(writing.names.includes("save_to_server"));
    assert.ok(!reading.names.includes("save_to_server"));
    assert.ok(reading.names.includes("load_from_server"));
    const made = JSON.parse((await writing.tool("new_project", {cols: 5, rows: 5, name: "Over stdio"})).text);
    const saved = JSON.parse((await writing.tool("save_to_server", {projectId: made.projectId})).text);
    const {json} = await eve.get("/projects");
    assert.deepEqual(json.projects.map(item => [item.id, item.name]), [[saved.serverId, "Over stdio"]]);
    assert.match((await reading.tool("list_server_projects")).text, /Over stdio/);
    const refusal = await stranger.tool("list_server_projects");
    assert.ok(refusal.isError);
    assert.match(refusal.text, /doesn't accept the API key/);
  } finally {
    await Promise.all([writing, reading, stranger].map(each => each.client.close()));
  }

  for (const key of ["pbd_too-short", `${unknownKey("G")}=`, "not a key at all, but a secret"]) {
    const run = spawnSync(process.execPath, [STDIO], {
      env: environment({PERFBOARD_SERVER_URL: storage.url, PERFBOARD_API_KEY: key}), encoding: "utf8", timeout: 20000,
    });
    assert.equal(run.status, 1, key);
    assert.match(run.stderr, /PERFBOARD_API_KEY isn't an API key/);
    assert.ok(!run.stderr.includes(key), "the message doesn't repeat it");
  }
});

// Last: over everything the tests above made the servers print and answer.
test("No key is in anything a server printed or answered", () => {
  assert.ok(printed.length > 10 && answered.length > 100);
  const everything = [...printed, ...answered, ...storage.lines].join("\n");
  assert.deepEqual(keys.filter(key => everything.includes(key)), []);
  assert.doesNotMatch(everything, /pbd_[A-Za-z0-9_-]{43}/);
});
