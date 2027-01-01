import assert from "node:assert/strict";
import {readdirSync, readFileSync} from "node:fs";
import {after, afterEach, beforeEach, test} from "node:test";
import {fileURLToPath} from "node:url";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {InMemoryTransport} from "@modelcontextprotocol/sdk/inMemory.js";
import {createServer} from "vite";

// save_to_server against the real storage server (server/), started in this process on a port of its
// own over an in-memory database, and called as an agent's client calls it.
const file = path => readFileSync(new URL(path, import.meta.url));
// What build.mjs bakes in, as far as these tools need it.
const ICONS = "../../assets/icons/components/", FONTS = "../fonts/";
Object.assign(globalThis, {
  SERVER_VERSION: "0.0.0", SHARE_LINKS_DOC: "", PROJECT_FILE_SOURCE: "", BOARD_VIEW_HTML: "", EXAMPLE_PROJECTS: {},
  COMPONENT_ICONS: Object.fromEntries(readdirSync(new URL(ICONS, import.meta.url)).filter(name => name.endsWith(".svg")).map(name => [name, file(ICONS + name).toString()])),
  PNG_FONTS: readdirSync(new URL(FONTS, import.meta.url)).filter(name => name.endsWith(".ttf")).sort().map(name => file(FONTS + name).toString("base64")),
});
const vite = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)), configFile: false, logLevel: "error",
  server: {middlewareMode: true, hmr: false, watch: {ignored: "**/*"}}, optimizeDeps: {disabled: true},
  ssr: {external: ["zod", "@modelcontextprotocol/sdk/server/mcp.js", "@modelcontextprotocol/ext-apps/server", "@resvg/resvg-wasm"]},
});
const {createServer: createMcpServer} = await vite.ssrLoadModule("/mcp/src/create-server.ts");
const {readProjectFile} = await vite.ssrLoadModule("/src/project-file/read-project-file.ts");
// The storage server is plain TypeScript with no dependencies, which Node runs as it is.
const {startServer} = await import("../../server/src/server.ts");

const clients = [];
async function connect(options) {
  const client = new Client({name: "test", version: "0.0.0"});
  const [here, there] = InMemoryTransport.createLinkedPair();
  await Promise.all([createMcpServer({autoplaceEffort: "fast", ...options}).connect(there), client.connect(here)]);
  clients.push(client);
  return client;
}
after(async () => {
  await Promise.all(clients.map(client => client.close()));
  await vite.close();
});

let running, url, client;
beforeEach(async () => {
  running = await startServer({port: 0, host: "127.0.0.1", file: ":memory:", log: () => undefined});
  url = `http://127.0.0.1:${running.port}`;
  // A trailing slash on the setting is no matter.
  client = await connect({projectServer: `${url}/`});
});
afterEach(() => running?.close().catch(() => undefined));

async function called(name, args, using = client) {
  const {content, isError} = await using.callTool({name, arguments: args});
  const text = content.filter(item => item.type === "text").map(item => item.text).join("\n");
  let data = text;
  try {
    data = JSON.parse(text);
  } catch { /* words */ }
  return {data, text, isError: !!isError};
}
async function call(name, args, using) {
  const reply = await called(name, args, using);
  assert.ok(!reply.isError, `${name}: ${reply.text}`);
  return reply.data;
}
async function refused(name, args, using) {
  const reply = await called(name, args, using);
  assert.ok(reply.isError, `${name} wasn't refused: ${reply.text.slice(0, 300)}`);
  return reply.text;
}
const newProject = async name => (await call("new_project", {cols: 12, rows: 8, ...(name ? {name} : {})})).projectId;
const describe = (projectId, text) => call("edit_project", {projectId, ops: [{op: "set_description", text}]});
const api = async (path, init) => {
  const response = await fetch(`${url}${path}`, init);
  return {status: response.status, body: await response.json()};
};

test("A new board is saved under a fresh id, listed by name and stored exactly as held", async () => {
  const projectId = await newProject("Blinker");
  await call("edit_project", {projectId, ops: [{op: "add_part", part: "resistor", from: [1, 1], to: [4, 1]}]});
  const held = (await call("get_project", {projectId})).project;
  const saved = await call("save_to_server", {projectId});
  assert.match(saved.serverId, /^mcp-[a-z0-9]{12}$/);
  assert.equal(saved.name, "Blinker");
  assert.equal(saved.revision, 1);
  assert.equal(saved.saved, "new");
  assert.match(saved.note, /File > Projects/);
  assert.match(saved.note, /Restore Earlier Version/);
  const {body: list} = await api("/projects");
  assert.deepEqual(list.projects.map(({id, name, revision}) => ({id, name, revision})), [{id: saved.serverId, name: "Blinker", revision: 1}]);
  const {body: stored} = await api(`/projects/${saved.serverId}`);
  assert.deepEqual(stored.project, held);
  // What the editor reads from the list is the whole board, nothing left out.
  const read = readProjectFile(stored.project);
  assert.equal(read.skipped, 0);
  assert.equal(read.project.placedStandardComponents.length, 1);
});

test("A name is given or falls back to Untitled; a board given whole is saved as given, with no handle to update", async () => {
  const named = await call("save_to_server", {projectId: await newProject("Held name"), name: "  Chosen  "});
  assert.equal(named.name, "Chosen");
  const project = (await call("get_project", {projectId: await newProject()})).project;
  const unnamed = await call("save_to_server", {project});
  assert.equal(unnamed.name, "Untitled (from MCP)");
  const again = await call("save_to_server", {project});
  assert.notEqual(again.serverId, unnamed.serverId, "a whole file has no handle, so each call is a new project");
  assert.match(await refused("save_to_server", {project, name: "x".repeat(201)}), /1 to 200 characters/);
  assert.match(await refused("save_to_server", {project, name: "   "}), /1 to 200 characters/);
  assert.match(await refused("save_to_server", {}), /Give the project/);
});

test("Saving the same projectId after an edit updates the same server project; unchanged saves nothing new", async () => {
  const projectId = await newProject("Board");
  const first = await call("save_to_server", {projectId});
  const unchanged = await call("save_to_server", {projectId});
  assert.equal(unchanged.serverId, first.serverId);
  assert.equal(unchanged.saved, "unchanged");
  assert.equal(unchanged.revision, 1);
  await describe(projectId, "Blinks an LED.");
  const second = await call("save_to_server", {projectId});
  assert.equal(second.serverId, first.serverId);
  assert.equal(second.saved, "updated");
  assert.equal(second.revision, 2);
  assert.equal(second.name, "Board", "the name is kept");
  const {body: stored} = await api(`/projects/${first.serverId}`);
  assert.equal(stored.project.description, "Blinks an LED.");
  assert.equal((await api("/projects")).body.projects.length, 1);
  assert.equal((await api(`/projects/${first.serverId}/revisions`)).body.revisions.length, 2);
  const renamed = await call("save_to_server", {projectId, name: "Renamed"});
  assert.deepEqual([renamed.saved, renamed.revision, renamed.name], ["updated", 3, "Renamed"]);
});

test("An explicit serverId overwrites that project, whichever projectId made it", async () => {
  const one = await call("save_to_server", {projectId: await newProject("One")});
  const other = await newProject("Other");
  await describe(other, "Another board.");
  const over = await call("save_to_server", {projectId: other, serverId: one.serverId});
  assert.equal(over.serverId, one.serverId);
  assert.equal(over.saved, "updated");
  assert.equal(over.revision, 2);
  assert.equal(over.name, "Other");
  assert.equal((await api(`/projects/${one.serverId}`)).body.project.description, "Another board.");
  // The handle now follows it: the next call for `other` updates the same one.
  await describe(other, "Changed again.");
  assert.equal((await call("save_to_server", {projectId: other})).revision, 3);
});

test("An update keeps the server's name when the project has none here", async () => {
  const project = (await call("get_project", {projectId: await newProject()})).project;
  const first = await call("save_to_server", {project, name: "Kept on the server"});
  const later = await call("save_to_server", {project: {...project, description: "More."}, serverId: first.serverId});
  assert.equal(later.name, "Kept on the server");
  assert.equal(later.revision, 2);
});

test("A serverId the server never stored is refused with what to do; a deleted one stays deleted", async () => {
  const projectId = await newProject("Board");
  assert.match(await refused("save_to_server", {projectId, serverId: "nope"}), /no project "nope".*without serverId/);
  const {serverId, revision} = await call("save_to_server", {projectId});
  assert.equal((await api(`/projects/${serverId}?baseRevision=${revision}`, {method: "DELETE"})).status, 200);
  assert.match(await refused("save_to_server", {projectId: await newProject(), serverId}), /deleted.*stays deleted.*without serverId/);
});

test("A held project whose server copy was deleted is saved as a new project instead of failing", async () => {
  const projectId = await newProject("Board");
  const first = await call("save_to_server", {projectId});
  await api(`/projects/${first.serverId}?baseRevision=${first.revision}`, {method: "DELETE"});
  const next = await call("save_to_server", {projectId});
  assert.notEqual(next.serverId, first.serverId);
  assert.equal(next.saved, "new");
  assert.equal(next.revision, 1);
  assert.equal((await api(`/projects/${next.serverId}`)).status, 200);
  // And it's that one now.
  assert.equal((await call("save_to_server", {projectId})).serverId, next.serverId);
});

test("Someone saving between the tool's read and its write gets one retry over the new head", async () => {
  const projectId = await newProject("Board");
  const {serverId} = await call("save_to_server", {projectId});
  await describe(projectId, "Mine.");
  const realFetch = globalThis.fetch;
  let interfered = 0;
  globalThis.fetch = async (input, init) => {
    if (init?.method === "PUT" && interfered++ === 0) {
      // Another browser saves first, over the revision the tool just read.
      const theirs = await realFetch(`${url}/projects/${serverId}`, {
        method: "PUT", headers: {"Content-Type": "application/json"},
        body: JSON.stringify({name: "Board", project: {board: {cols: 1, rows: 1}, theirs: true}, baseRevision: 1}),
      });
      assert.equal(theirs.status, 200);
    }
    return realFetch(input, init);
  };
  try {
    const saved = await call("save_to_server", {projectId});
    assert.deepEqual([saved.saved, saved.revision], ["updated", 3]);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal((await api(`/projects/${serverId}`)).body.project.description, "Mine.");
});

test("A board with errors is still saved, and the reply counts them", async () => {
  const projectId = await newProject("Broken");
  await call("edit_project", {projectId, ops: [{op: "add_part", part: "resistor", from: [1, 1], to: [4, 1]}]});
  const held = (await call("get_project", {projectId})).project;
  // A part reaching off the board is an error.
  const broken = structuredClone(held);
  broken.placedStandardComponents[0].to = [40, 1];
  const saved = await call("save_to_server", {project: broken});
  assert.match(saved.check, /^The board has \d+ errors? /);
  assert.equal(saved.saved, "new");
  assert.equal((await api(`/projects/${saved.serverId}`)).status, 200);
});

test("A project over the server's 6 MiB limit is refused with its size", async () => {
  const project = (await call("get_project", {projectId: await newProject()})).project;
  const text = await refused("save_to_server", {project: {...project, description: "x".repeat(7 * 1024 * 1024)}});
  assert.match(text, /too big.*at most 6 MiB.*7\.\d MiB/);
  assert.equal((await api("/projects")).body.projects.length, 0);
});

test("A server that answers with a refusal has its message passed on", async () => {
  const text = await refused("save_to_server", {project: {not: "a project"}});
  assert.match(text, /error 400.*board/);
});

test("A server that isn't there is named", async () => {
  const closed = await startServer({port: 0, host: "127.0.0.1", file: ":memory:", log: () => undefined});
  const gone = `http://127.0.0.1:${closed.port}`;
  await closed.close();
  const lonely = await connect({projectServer: gone});
  const text = await refused("save_to_server", {projectId: await newProject("Board")}, lonely);
  assert.equal(text, `The project storage server isn't reachable at ${gone}.`);
});

test("The tool is offered only where a project server is set", async () => {
  const names = async using => (await using.listTools()).tools.map(tool => tool.name);
  assert.ok((await names(client)).includes("save_to_server"));
  assert.ok(!(await names(await connect({}))).includes("save_to_server"));
  assert.ok(!(await names(await connect({projectServer: "  "}))).includes("save_to_server"));
  const tool = (await client.listTools()).tools.find(({name}) => name === "save_to_server");
  assert.equal(tool.title, "Save to the editor's project list");
});
