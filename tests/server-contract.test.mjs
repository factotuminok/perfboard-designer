import assert from "node:assert/strict";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, after, beforeEach, test} from "node:test";
import {createServer} from "vite";

// The editor's sync (src/features/server/) against the real server (server/), started in this
// process on a port of its own over an in-memory database and reached over HTTP with the editor's
// own `httpBackend`: the contract as it is, not as a fake has it. What's stored here is the editor's
// real project store over a fake localStorage; nothing of the editor's UI is loaded.
const storage = new Map();
Object.defineProperty(globalThis, "localStorage", {configurable: true, value: {
  get length() {
    return storage.size;
  },
  key: index => [...storage.keys()][index] ?? null,
  getItem: key => storage.get(key) ?? null,
  setItem: (key, value) => storage.set(key, String(value)),
  removeItem: key => storage.delete(key),
}});
globalThis.matchMedia = () => ({matches: false});
globalThis.window = {clearTimeout, setTimeout};
// The sync logs what it can't do; the tests cause those on purpose.
console.error = () => undefined;

const vite = await createServer({
  configFile: false, define: {__PERFBOARD_SERVER_URL__: JSON.stringify("/api")},
  server: {middlewareMode: true, hmr: false, watch: {ignored: "**/*"}}, optimizeDeps: {disabled: true},
});
after(() => vite.close());
const load = name => vite.ssrLoadModule(`/src/${name}.ts`);
const {syncPass} = await load("features/server/server-sync");
const {httpBackend} = await load("features/server/server-api");
const store = await load("features/project/project-store");
const {ProjectState} = await load("state/ProjectState");
// The server is plain TypeScript with no dependencies, which Node runs as it is.
const {startServer} = await import("../server/src/server.ts");
const {MAX_BODY_BYTES} = await import("../server/src/api.ts");

let running;
let backend;
let url;
beforeEach(async () => {
  storage.clear();
  ProjectState.current = undefined;
  running = await startServer({port: 0, host: "127.0.0.1", file: ":memory:", log: () => undefined});
  url = `http://127.0.0.1:${running.port}`;
  backend = httpBackend(url);
});
afterEach(() => running?.close().catch(() => undefined));

const board = n => ({version: 3, board: {cols: 10, rows: 10}, marker: n});
const addLocal = (name, n = 1) => store.createStoredProject(name, JSON.stringify(board(n))).id;
const editLocal = (id, n, name) => {
  store.writeStoredProjectFile(id, JSON.stringify(board(n)), name ?? store.getStoredProject(id).name);
};
const localMarker = id => JSON.parse(store.readStoredProjectFile(id)).marker;
const sync = () => syncPass(backend, {flush: () => undefined, reloadOpen: () => undefined});
const namesHere = () => store.listStoredProjects().map(project => project.name).sort();
const headOf = async id => {
  const head = await backend.get(id);
  assert.equal(head.kind, "live");
  return head;
};
// Another browser saves: a put over the revision it knows.
const saveElsewhere = async (id, name, n, base) => {
  const saved = await backend.put(id, name, JSON.stringify(board(n)), base);
  assert.equal(saved.kind, "saved");
  return saved.revision;
};

// --- The HTTP layer: what each answer of the server comes to

test("get: a live project, a deleted one (410) and one never stored (404)", async () => {
  assert.deepEqual(await backend.get("nope"), {kind: "missing"});
  await saveElsewhere("p", "P", 1, 0);
  const live = await headOf("p");
  assert.equal(live.name, "P");
  assert.equal(live.revision, 1);
  assert.deepEqual(live.project, board(1));
  const removed = await backend.remove("p", 1);
  assert.equal(removed.kind, "removed");
  const gone = await backend.get("p");
  assert.equal(gone.kind, "deleted");
  assert.equal(gone.revision, removed.revision);
  assert.ok(gone.updatedAt > 0);
  // The list says so too.
  const [entry] = await backend.list();
  assert.equal(entry.id, "p");
  assert.equal(entry.deleted, true);
});

test("put: saved, a conflict over another revision (409) and a missing project (404)", async () => {
  const created = await backend.put("p", "P", JSON.stringify(board(1)), 0);
  assert.equal(created.kind, "saved");
  assert.equal(created.revision, 1);
  const second = await backend.put("p", "P", JSON.stringify(board(2)), 1);
  assert.equal(second.kind, "saved");
  assert.equal(second.revision, 2);
  const stale = await backend.put("p", "P", JSON.stringify(board(3)), 1);
  assert.equal(stale.kind, "conflict");
  assert.equal(stale.revision, 2);
  assert.equal(stale.name, "P");
  assert.deepEqual((await headOf("p")).project, board(2));
  assert.deepEqual(await backend.put("never", "P", JSON.stringify(board(1)), 4), {kind: "missing"});
});

test("remove: removed, a conflict (409) and missing (404)", async () => {
  await saveElsewhere("p", "P", 1, 0);
  await saveElsewhere("p", "P", 2, 1);
  assert.deepEqual(await backend.remove("p", 1), {kind: "conflict", revision: 2});
  assert.deepEqual(await backend.remove("never", 1), {kind: "missing"});
  assert.equal((await backend.remove("p", 2)).kind, "removed");
});

test("revisions: listed newest first, each readable, and an unknown one or project gives nothing", async () => {
  await saveElsewhere("p", "First", 1, 0);
  await saveElsewhere("p", "Second", 2, 1);
  const list = await backend.revisions("p");
  assert.deepEqual(list.map(entry => [entry.revision, entry.name]), [[2, "Second"], [1, "First"]]);
  assert.ok(list.every(entry => entry.size > 0 && entry.updatedAt > 0));
  const first = await backend.revision("p", 1);
  assert.equal(first.name, "First");
  assert.deepEqual(first.project, board(1));
  assert.equal(await backend.revision("p", 9), undefined);
  assert.deepEqual(await backend.revisions("never"), []);
});

test("a body past the server's limit is refused (413), the connection is still good, and nothing is stored", async () => {
  const big = JSON.stringify({...board(1), filler: "x".repeat(MAX_BODY_BYTES + 1024)});
  await assert.rejects(backend.put("big", "Big", big, 0), err => err.status === 413);
  assert.deepEqual(await backend.get("big"), {kind: "missing"});
  assert.equal((await backend.put("small", "Small", JSON.stringify(board(1)), 0)).kind, "saved");
});

// --- The sync through it

test("(a) a project never sent goes over as a new one, once, and the server's copy is the project", async () => {
  const id = addLocal("Blinker");
  const result = await sync();
  assert.equal(result.outcome, "ok");
  const head = await headOf(id);
  assert.equal(head.revision, 1);
  assert.equal(head.name, "Blinker");
  assert.deepEqual(head.project, board(1));
  assert.equal(store.readServerRecord(id).revision, 1);
  await sync();
  assert.equal((await headOf(id)).revision, 1);
  assert.equal((await backend.revisions(id)).length, 1);
});

test("(b) a project another browser saved comes in with its id, and a later save there replaces it", async () => {
  await saveElsewhere("remote1", "From elsewhere", 7, 0);
  await sync();
  assert.equal(store.getStoredProject("remote1").name, "From elsewhere");
  assert.equal(localMarker("remote1"), 7);
  await saveElsewhere("remote1", "From elsewhere 2", 8, 1);
  const result = await sync();
  assert.deepEqual(result.keptBoth, []);
  assert.equal(localMarker("remote1"), 8);
  assert.equal(store.getStoredProject("remote1").name, "From elsewhere 2");
  assert.equal(store.readServerRecord("remote1").revision, 2);
});

test("(c) a change and a rename made here go over the revision the project was in step at", async () => {
  const id = addLocal("Blinker");
  await sync();
  editLocal(id, 2);
  await sync();
  assert.equal((await headOf(id)).revision, 2);
  store.renameStoredProject(id, "Blinker v2");
  await sync();
  const head = await headOf(id);
  assert.equal(head.revision, 3);
  assert.equal(head.name, "Blinker v2");
  assert.deepEqual(head.project, board(2));
  assert.equal(store.readServerRecord(id).revision, 3);
  // In step: nothing more goes.
  await sync();
  assert.equal((await headOf(id)).revision, 3);
});

test("(e) changed here and there: both kept, the server's as a new project that goes up as its own", async () => {
  const id = addLocal("Blinker");
  await sync();
  editLocal(id, 2);
  await saveElsewhere(id, "Blinker", 9, 1);
  const result = await sync();
  assert.equal(result.outcome, "ok");
  assert.deepEqual(result.keptBoth, [{project: "Blinker", copy: "Blinker (server copy)"}]);
  const head = await headOf(id);
  assert.deepEqual(head.project, board(2));
  assert.equal(head.revision, 3);
  const copy = store.listStoredProjects().find(project => project.name === "Blinker (server copy)");
  assert.ok(copy && copy.id !== id);
  assert.equal(localMarker(copy.id), 9);
  assert.deepEqual((await headOf(copy.id)).project, board(9));
  // Then it's all in step: nothing is sent or copied again.
  const again = await sync();
  assert.deepEqual(again.keptBoth, []);
  assert.equal((await headOf(id)).revision, 3);
  assert.equal(namesHere().length, 2);
});

test("(e) a project here that the server already has under its id, never synced, keeps both", async () => {
  await saveElsewhere("same", "Theirs", 4, 0);
  store.writeProjectFromServer("same", "Mine", JSON.stringify(board(3)), {revision: 0, hash: "x"});
  store.writeServerRecord("same", undefined);
  const result = await sync();
  assert.equal(result.keptBoth.length, 1);
  assert.equal((await headOf("same")).name, "Mine");
  assert.ok(namesHere().includes("Theirs (server copy)"));
});

test("(f) the server's tombstone deletes an unchanged project here and is revived by a changed one", async () => {
  const a = addLocal("Unchanged");
  const b = addLocal("Changed");
  await sync();
  assert.equal((await backend.remove(a, 1)).kind, "removed");
  assert.equal((await backend.remove(b, 1)).kind, "removed");
  editLocal(b, 2);
  const result = await sync();
  assert.equal(result.outcome, "ok");
  assert.equal(store.getStoredProject(a), undefined);
  assert.equal((await backend.get(a)).kind, "deleted");
  assert.deepEqual(store.pendingServerDeletions(), []);
  const revived = await headOf(b);
  assert.deepEqual(revived.project, board(2));
  assert.equal(revived.revision, 3);
  assert.equal(localMarker(b), 2);
  assert.equal(store.readServerRecord(b).revision, 3);
});

test("(g) a project deleted here is deleted there at the revision it had, and stays deleted", async () => {
  const id = addLocal("Blinker");
  await sync();
  editLocal(id, 2);
  await sync();
  store.deleteStoredProject(id);
  assert.deepEqual(store.pendingServerDeletions(), [{id, revision: 2}]);
  const result = await sync();
  assert.equal(result.outcome, "ok");
  assert.equal((await backend.get(id)).kind, "deleted");
  assert.deepEqual(store.pendingServerDeletions(), []);
  await sync();
  assert.equal(store.getStoredProject(id), undefined);
  assert.equal((await backend.get(id)).kind, "deleted");
});

test("(g) deleted here but saved elsewhere meanwhile: the server's version is kept and comes back", async () => {
  const id = addLocal("Blinker");
  await sync();
  store.deleteStoredProject(id);
  await saveElsewhere(id, "Blinker", 6, 1);
  await sync();
  assert.deepEqual(store.pendingServerDeletions(), []);
  assert.equal((await headOf(id)).revision, 2);
  assert.equal(localMarker(id), 6);
});

test("(h) with the server unreachable nothing here changes, and the next pass catches up", async () => {
  // Its own server, over a file, so it can be stopped and started again with what it held.
  await running.close();
  const dir = mkdtempSync(join(tmpdir(), "perfboard-contract-"));
  const file = join(dir, "projects.sqlite");
  const start = port => startServer({port, host: "127.0.0.1", file, log: () => undefined});
  running = await start(0);
  const {port} = running;
  backend = httpBackend(`http://127.0.0.1:${port}`);
  try {
    const keep = addLocal("Synced");
    const edited = addLocal("Edited");
    const fresh = addLocal("Fresh");
    await sync();
    editLocal(edited, 2);
    store.deleteStoredProject(keep);
    await saveElsewhere("remote1", "Theirs", 7, 0);
    const before = new Map(storage);
    await running.close();
    const result = await sync();
    assert.equal(result.outcome, "offline");
    assert.equal(result.stopped, true);
    assert.deepEqual(storage, before);
    // Back, with what it held: everything goes through.
    running = await start(port);
    const after = await sync();
    assert.equal(after.outcome, "ok");
    assert.equal(after.stopped, false);
    assert.equal((await backend.get(keep)).kind, "deleted");
    assert.equal((await headOf(edited)).revision, 2);
    assert.equal((await headOf(fresh)).revision, 1);
    assert.equal(localMarker("remote1"), 7);
  } finally {
    await running.close();
    rmSync(dir, {recursive: true, force: true});
  }
});

test("(h) a project too big for the server is refused for that project only, and stays as it is", async () => {
  const big = store.createStoredProject("Too big", JSON.stringify({...board(1), filler: "x".repeat(MAX_BODY_BYTES + 1024)})).id;
  const fine = addLocal("Fine");
  const result = await sync();
  assert.equal(result.outcome, "error");
  assert.equal(result.stopped, false);
  assert.deepEqual(result.refused.map(refused => refused.project), ["Too big"]);
  assert.equal((await backend.get(fine)).kind, "live");
  assert.equal((await backend.get(big)).kind, "missing");
  assert.equal(store.readServerRecord(big), undefined);
  assert.equal(localMarker(big), 1);
});

test("(h) a server that lost everything is sent its projects again from revision 0", async () => {
  const id = addLocal("Blinker");
  await sync();
  await running.close();
  running = await startServer({port: 0, host: "127.0.0.1", file: ":memory:", log: () => undefined});
  backend = httpBackend(`http://127.0.0.1:${running.port}`);
  await sync();
  assert.equal((await headOf(id)).revision, 1);
  assert.equal(store.readServerRecord(id).revision, 1);
});
