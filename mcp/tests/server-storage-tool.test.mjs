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

// list_server_projects, load_from_server and server_project_history: what the server holds, read.
const pause = () => new Promise(resolve => setTimeout(resolve, 5));
// A project the way the editor saves it: under an id of its own, straight to the server.
async function editorSaves(id, name, project) {
  const {status} = await api(`/projects/${id}`, {
    method: "PUT", headers: {"Content-Type": "application/json"}, body: JSON.stringify({name, project, baseRevision: 0}),
  });
  assert.equal(status, 200);
  await pause();
}
const blank = async () => (await call("get_project", {projectId: await newProject()})).project;

test("list_server_projects lists agents' and the editor's boards, newest first, and cuts at the limit", async () => {
  assert.deepEqual(await call("list_server_projects", {}), {projects: [], total: 0, shown: 0, note: "Nothing matches."});
  const board = await blank();
  await editorSaves("editor-one", "Amp stage", board);
  const mine = await call("save_to_server", {projectId: await newProject("Mine"), name: "My 555 blinker"});
  await pause();
  await editorSaves("editor-two", "Power supply", board);
  const listed = await call("list_server_projects", {});
  assert.deepEqual(listed.projects.map(item => [item.serverId, item.source]), [["editor-two", "editor"], [mine.serverId, "agent"], ["editor-one", "editor"]]);
  assert.equal(listed.total, 3);
  assert.equal(listed.shown, 3);
  assert.equal(listed.note, undefined);
  const [first] = listed.projects;
  assert.deepEqual([first.name, first.revision], ["Power supply", 1]);
  assert.match(first.updatedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.ok(first.sizeKB > 0);
  assert.equal(first.deleted, undefined);

  // A name's text, in any case.
  const found = await call("list_server_projects", {query: "  BLINKER "});
  assert.deepEqual(found.projects.map(item => item.serverId), [mine.serverId]);
  assert.equal(found.total, 1);
  assert.equal((await call("list_server_projects", {query: "nothing like it"})).shown, 0);

  // The limit cuts the list, and the reply says so.
  const cut = await call("list_server_projects", {limit: 2});
  assert.deepEqual([cut.shown, cut.total, cut.projects.length], [2, 3, 2]);
  assert.deepEqual(cut.projects.map(item => item.serverId), ["editor-two", mine.serverId]);
  assert.match(cut.note, /2 most recently changed of 3/);
  assert.match(await refused("list_server_projects", {limit: 201}), /limit/);
  assert.match(await refused("list_server_projects", {limit: 0}), /limit/);
});

test("list_server_projects leaves deleted projects out unless asked", async () => {
  await editorSaves("kept", "Kept", await blank());
  await editorSaves("gone", "Gone", await blank());
  assert.equal((await api("/projects/gone?baseRevision=1", {method: "DELETE"})).status, 200);
  const plain = await call("list_server_projects", {});
  assert.deepEqual(plain.projects.map(item => item.serverId), ["kept"]);
  assert.equal(plain.total, 1);
  const all = await call("list_server_projects", {includeDeleted: true});
  assert.deepEqual(all.projects.map(item => item.serverId), ["gone", "kept"]);
  const [gone] = all.projects;
  assert.deepEqual([gone.deleted, gone.revision, gone.sizeKB, gone.name], [true, 2, 0, "Gone"]);
  assert.equal((await call("list_server_projects", {includeDeleted: true, query: "kept"})).total, 1);
});

test("load_from_server opens a saved board as it was stored, bound to its server project", async () => {
  const projectId = await newProject("Blinker");
  await call("edit_project", {projectId, ops: [{op: "add_part", part: "resistor", from: [1, 1], to: [4, 1]}]});
  const held = (await call("get_project", {projectId})).project;
  const saved = await call("save_to_server", {projectId});

  // A fresh state: a second connection, its own held projects.
  const fresh = await connect({projectServer: url});
  const loaded = await call("load_from_server", {serverId: saved.serverId}, fresh);
  assert.notEqual(loaded.projectId, projectId);
  assert.deepEqual([loaded.serverId, loaded.name, loaded.revision, loaded.loadedRevision, loaded.head], [saved.serverId, "Blinker", 1, 1, 1]);
  assert.equal(loaded.skipped, undefined);
  assert.match(loaded.note, /current version \(revision 1\)/);
  assert.deepEqual(loaded.project, held);
  assert.deepEqual((await call("get_project", {projectId: loaded.projectId}, fresh)).project, held);
  assert.equal(readProjectFile(loaded.project).skipped, 0);

  // Edited and saved, it updates the same server project.
  await describe(loaded.projectId, "Changed here.");
  await call("edit_project", {projectId: loaded.projectId, ops: [{op: "add_part", part: "resistor", from: [1, 3], to: [4, 3]}]}, fresh);
  const again = await call("save_to_server", {projectId: loaded.projectId}, fresh);
  assert.deepEqual([again.serverId, again.saved, again.revision, again.name], [saved.serverId, "updated", 2, "Blinker"]);
  assert.equal((await api("/projects")).body.projects.length, 1);
  assert.equal((await api(`/projects/${saved.serverId}`)).body.project.description, "Changed here.");
});

test("load_from_server opens a board the editor saved, with what the reader made of it", async () => {
  const board = await blank();
  // An entry no reader keeps: the reply counts it rather than dropping it quietly.
  await editorSaves("drawn-by-hand", "Drawn in the editor", {...board, wires: [{from: [0, 0], to: [99999, 99999]}, ...(board.wires ?? [])]});
  const loaded = await call("load_from_server", {serverId: "drawn-by-hand"});
  assert.equal(loaded.name, "Drawn in the editor");
  assert.ok(loaded.skipped >= 1, `skipped: ${loaded.skipped}`);
  assert.equal(readProjectFile(loaded.project).skipped, 0);
});

test("An earlier revision opens as that version and saving it puts it back as the newest", async () => {
  const projectId = await newProject("Versions");
  const one = await call("save_to_server", {projectId});
  await describe(projectId, "Second.");
  await call("save_to_server", {projectId});
  await describe(projectId, "Third.");
  await call("save_to_server", {projectId});

  const old = await call("load_from_server", {serverId: one.serverId, revision: 1});
  assert.deepEqual([old.revision, old.loadedRevision, old.head, old.name], [1, 1, 3, "Versions"]);
  assert.equal(old.note, "This is revision 1 of 3. Saving it with save_to_server puts it back as the newest version (the later versions stay in the history).");
  assert.equal(old.project.description, undefined);
  const restored = await call("save_to_server", {projectId: old.projectId});
  assert.deepEqual([restored.serverId, restored.saved, restored.revision], [one.serverId, "updated", 4]);
  const {body: head} = await api(`/projects/${one.serverId}`);
  assert.equal(head.project.description, undefined);
  // The later versions are still there.
  assert.equal((await api(`/projects/${one.serverId}/revisions/3`)).body.project.description, "Third.");
  // The head asked for by its number is the head.
  const same = await call("load_from_server", {serverId: one.serverId, revision: 4});
  assert.match(same.note, /current version/);
});

test("Boards, revisions and deletions the server can't open are said plainly", async () => {
  assert.match(await refused("load_from_server", {serverId: "never-saved"}), /no saved project "never-saved".*list_server_projects/);
  assert.match(await refused("load_from_server", {serverId: "  "}), /serverId/);
  assert.match(await refused("server_project_history", {serverId: "never-saved"}), /no saved project "never-saved".*list_server_projects/);

  const projectId = await newProject("Short-lived");
  const {serverId} = await call("save_to_server", {projectId});
  assert.match(await refused("load_from_server", {serverId, revision: 2}), /no revision 2.*newest is 1/);
  await api(`/projects/${serverId}?baseRevision=1`, {method: "DELETE"});
  assert.match(await refused("load_from_server", {serverId}), /deleted in the editor.*can't be opened/);
});

test("A revision the server no longer keeps is said so", async () => {
  const projectId = await newProject("Many");
  const {serverId} = await call("save_to_server", {projectId});
  for (let n = 2; n <= 30; n++) {
    await describe(projectId, `Version ${n}.`);
    await call("save_to_server", {projectId});
  }
  const kept = new Set((await api(`/projects/${serverId}/revisions`)).body.revisions.map(item => item.revision));
  const pruned = [...Array(30).keys()].map(n => n + 1).find(n => !kept.has(n));
  assert.ok(pruned, "the server thinned a project saved 30 times");
  assert.equal(await refused("load_from_server", {serverId, revision: pruned}), "That revision is no longer kept: server_project_history lists what is.");
  const history = await call("server_project_history", {serverId});
  assert.deepEqual(history.revisions.map(item => item.revision), [...kept].sort((a, b) => b - a));
  assert.ok(!history.revisions.some(item => item.revision === pruned));
});

test("server_project_history lists the versions newest first with the current one marked", async () => {
  const projectId = await newProject("Board");
  const {serverId} = await call("save_to_server", {projectId});
  await pause();
  await describe(projectId, "More.");
  await call("save_to_server", {projectId, name: "Board v2"});
  await pause();
  await describe(projectId, "Even more.");
  await call("save_to_server", {projectId});

  const history = await call("server_project_history", {serverId});
  assert.deepEqual([history.serverId, history.name, history.head, history.deleted], [serverId, "Board v2", 3, undefined]);
  assert.deepEqual(history.revisions.map(({revision, name, current}) => [revision, name, current]), [[3, "Board v2", true], [2, "Board v2", false], [1, "Board", false]]);
  for (const item of history.revisions) {
    assert.match(item.updatedAt, /^\d{4}-\d\d-\d\dT/);
    assert.ok(item.sizeKB > 0);
  }
  assert.ok(history.revisions[0].updatedAt >= history.revisions[2].updatedAt);
  assert.match(history.note, /load_from_server's revision.*newest 20.*one per hour for 48 hours.*one per day for 30 days/);
});

test("A deleted project's history still lists its versions, and says it was deleted", async () => {
  const projectId = await newProject("Doomed");
  const {serverId} = await call("save_to_server", {projectId});
  await describe(projectId, "Last words.");
  await call("save_to_server", {projectId});
  assert.equal((await api(`/projects/${serverId}?baseRevision=2`, {method: "DELETE"})).status, 200);

  const history = await call("server_project_history", {serverId});
  assert.equal(history.deleted, true);
  assert.equal(history.head, 2, "the last version saved, as the deletion has none");
  assert.deepEqual(history.revisions.map(item => [item.revision, item.current]), [[2, false], [1, false]]);
  assert.match(history.note, /deleted in the editor \(at revision 3\).*90 days.*makes a new project/);

  // Its versions open as copies; saving one makes a new project, never reviving the deleted one.
  const copy = await call("load_from_server", {serverId, revision: 2});
  assert.equal(copy.head, undefined);
  assert.equal(copy.project.description, "Last words.");
  assert.match(copy.note, /revision 2 of a project that was deleted.*new project/);
  const saved = await call("save_to_server", {projectId: copy.projectId});
  assert.notEqual(saved.serverId, serverId);
  assert.equal(saved.saved, "new");
  assert.equal(saved.name, "Doomed");
});

test("The three tools only read: no request of theirs is anything but a GET", async () => {
  const projectId = await newProject("Read only");
  const {serverId} = await call("save_to_server", {projectId});
  await describe(projectId, "Two.");
  await call("save_to_server", {projectId});
  const realFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (input, init) => {
    sent.push(`${init?.method ?? "GET"} ${new URL(String(input)).pathname}`);
    return realFetch(input, init);
  };
  try {
    await call("list_server_projects", {includeDeleted: true});
    await call("load_from_server", {serverId});
    await call("load_from_server", {serverId, revision: 1});
    await call("server_project_history", {serverId});
    await called("load_from_server", {serverId: "nope"});
    await called("server_project_history", {serverId: "nope"});
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.ok(sent.length >= 6, sent.join("\n"));
  assert.deepEqual(sent.filter(request => !request.startsWith("GET ")), []);
});

test("The three tools name an unreachable server as save_to_server does", async () => {
  const closed = await startServer({port: 0, host: "127.0.0.1", file: ":memory:", log: () => undefined});
  const gone = `http://127.0.0.1:${closed.port}`;
  await closed.close();
  const lonely = await connect({projectServer: gone});
  const message = `The project storage server isn't reachable at ${gone}.`;
  assert.equal(await refused("list_server_projects", {}, lonely), message);
  assert.equal(await refused("load_from_server", {serverId: "x"}, lonely), message);
  assert.equal(await refused("server_project_history", {serverId: "x"}, lonely), message);
});

test("The three tools are offered only where a project server is set, as read-only, with their titles", async () => {
  const wanted = {
    list_server_projects: "List the editor's saved projects",
    load_from_server: "Open a saved project to work on it",
    server_project_history: "Earlier versions of a saved project",
  };
  const without = (await (await connect({})).listTools()).tools.map(tool => tool.name);
  const blankSetting = (await (await connect({projectServer: "  "})).listTools()).tools.map(tool => tool.name);
  const offered = (await client.listTools()).tools;
  for (const [name, title] of Object.entries(wanted)) {
    assert.ok(!without.includes(name) && !blankSetting.includes(name), `${name} offered without the setting`);
    const tool = offered.find(item => item.name === name);
    assert.ok(tool, `${name} missing`);
    assert.equal(tool.title, title);
    assert.equal(tool.annotations.openWorldHint, false);
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.destructiveHint, false);
  }
});
