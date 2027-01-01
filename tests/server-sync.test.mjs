import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {after, beforeEach, test} from "node:test";
import {createServer} from "vite";

// The sync between this browser's stored projects and the editor's own server (src/features/server/),
// against a fake server of the same contract (server/README.md) held in memory, and the editor's real
// project store over a fake localStorage.
const storage = new Map();
// Keys the browser refuses to write (its storage full), as the test says.
let refuseWrites = () => false;
Object.defineProperty(globalThis, "localStorage", {configurable: true, value: {
  get length() {
    return storage.size;
  },
  key: index => [...storage.keys()][index] ?? null,
  getItem: key => storage.get(key) ?? null,
  setItem: (key, value) => {
    if (refuseWrites(key)) throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    storage.set(key, String(value));
  },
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
const {decide} = await load("features/server/server-reconcile");
const {syncPass, backoffDelay} = await load("features/server/server-sync");
const {ServerError} = await load("features/server/server-api");
const {projectHash, sha256} = await load("features/server/server-hash");
const {isBlankProject} = await load("features/server/blank-project");
const {emptyProjectOn, lastNewBoard} = await load("features/project/new-board");
const {DEFAULT_PROJECT_NAME, storedChangeAction} = await load("features/project/current-project");
const store = await load("features/project/project-store");
const {ProjectState} = await load("state/ProjectState");

// --- The fake server: the contract's semantics, and a few ways for it to misbehave.

function fakeServer() {
  const rows = new Map();
  const calls = [];
  let clock = 1000;
  const server = {
    rows, calls,
    // Every request fails as if the network were down.
    down: false,
    // Every request is answered with this status.
    status: 0,
    // Runs after the next list is made, before it's handed over.
    afterList: undefined,
    // Runs at the start of the next put, to change the server as another browser would.
    beforePut: undefined,
    // The next put is applied but its answer never arrives.
    loseNextPutReply: false,
    // Ids whose puts are refused with this status.
    refuse: new Map(),
    // Another browser saves.
    save(id, name, project, base) {
      const row = rows.get(id);
      const json = JSON.stringify(project);
      if (!row) rows.set(id, {name, revision: 1, updatedAt: ++clock, deleted: false, json, history: [{revision: 1, name, json, updatedAt: clock}]});
      else {
        assert.equal(base, row.revision);
        Object.assign(row, {name, revision: row.revision + 1, updatedAt: ++clock, deleted: false, json});
        row.history.push({revision: row.revision, name, json, updatedAt: clock});
      }
      return rows.get(id).revision;
    },
    // Another browser deletes.
    tombstone(id) {
      const row = rows.get(id);
      Object.assign(row, {revision: row.revision + 1, updatedAt: ++clock, deleted: true});
    },
  };
  const enter = (what, id) => {
    calls.push(id === undefined ? what : `${what} ${id}`);
    if (server.down) throw new ServerError("The server couldn't be reached.", 0);
    if (server.status) throw new ServerError("Server trouble.", server.status);
  };
  const head = (id, row) => ({id, name: row.name, revision: row.revision, updatedAt: row.updatedAt, project: JSON.parse(row.json)});
  server.backend = {
    async list() {
      enter("list");
      const entries = [...rows].map(([id, row]) => ({id, name: row.name, revision: row.revision, updatedAt: row.updatedAt, deleted: row.deleted, size: row.deleted ? 0 : row.json.length}));
      const hook = server.afterList;
      server.afterList = undefined;
      hook?.();
      return entries;
    },
    async get(id) {
      enter("get", id);
      const row = rows.get(id);
      if (!row) return {kind: "missing"};
      if (row.deleted) return {kind: "deleted", revision: row.revision, updatedAt: row.updatedAt};
      return {kind: "live", ...head(id, row)};
    },
    async put(id, name, projectJson, base) {
      enter("put", `${id} base ${base}`);
      const refused = server.refuse.get(id);
      if (refused) throw new ServerError("Refused.", refused);
      const hook = server.beforePut;
      server.beforePut = undefined;
      hook?.();
      const row = rows.get(id);
      const json = JSON.stringify(JSON.parse(projectJson));
      let reply;
      if (!row) reply = base > 0 ? {kind: "missing"} : {kind: "saved", revision: server.save(id, name, JSON.parse(json), 0), updatedAt: clock};
      else if (base !== row.revision) reply = {kind: "conflict", revision: row.revision, updatedAt: row.updatedAt, name: row.name};
      else if (!row.deleted && row.json === json && row.name === name) reply = {kind: "saved", revision: row.revision, updatedAt: row.updatedAt};
      else reply = {kind: "saved", revision: server.save(id, name, JSON.parse(json), base), updatedAt: clock};
      if (server.loseNextPutReply) {
        server.loseNextPutReply = false;
        throw new ServerError("The server couldn't be reached.", 0);
      }
      return reply;
    },
    async remove(id, base) {
      enter("delete", `${id} base ${base}`);
      const row = rows.get(id);
      if (!row) return {kind: "missing"};
      if (row.deleted && row.revision === base) return {kind: "removed", revision: row.revision};
      if (row.revision !== base) return {kind: "conflict", revision: row.revision};
      server.tombstone(id);
      return {kind: "removed", revision: row.revision};
    },
    async revisions(id) {
      enter("revisions", id);
      return (rows.get(id)?.history ?? []).map(({revision, name, updatedAt, json}) => ({revision, name, updatedAt, size: json.length})).reverse();
    },
    async revision(id, n) {
      enter("revision", `${id} ${n}`);
      const entry = rows.get(id)?.history.find(h => h.revision === n);
      return entry && {id, name: entry.name, revision: n, updatedAt: entry.updatedAt, project: JSON.parse(entry.json)};
    },
  };
  return server;
}

let server;
beforeEach(() => {
  storage.clear();
  refuseWrites = () => false;
  ProjectState.current = undefined;
  server = fakeServer();
});

const board = n => ({version: 3, board: {cols: 10, rows: 10}, marker: n});
const addLocal = (name, n = 1) => store.createStoredProject(name, JSON.stringify(board(n))).id;
const editLocal = (id, n, name) => {
  store.writeStoredProjectFile(id, JSON.stringify(board(n)), name ?? store.getStoredProject(id).name);
};
const localMarker = id => JSON.parse(store.readStoredProjectFile(id)).marker;
const puts = () => server.calls.filter(call => call.startsWith("put"));
const sync = () => syncPass(server.backend);
const namesHere = () => store.listStoredProjects().map(project => project.name).sort();

// --- The decision table

const entry = (revision, deleted = false) => ({id: "p", name: "P", revision, updatedAt: 1, deleted, size: 1});

test("decide: the table of what to do with each project", () => {
  const here = {hash: "h1"};
  const edited = {hash: "h2"};
  const last = {revision: 3, hash: "h1"};
  // Nothing here.
  assert.deepEqual(decide(undefined, undefined, entry(2)), {kind: "import"});
  assert.deepEqual(decide(undefined, undefined, undefined), {kind: "none"});
  assert.deepEqual(decide(undefined, undefined, entry(5, true)), {kind: "none"});
  // (a) Never sent: as a new project, or over a tombstone or a project it finds there.
  assert.deepEqual(decide(here, undefined, undefined), {kind: "put", baseRevision: 0});
  assert.deepEqual(decide(here, undefined, entry(4, true)), {kind: "put", baseRevision: 4});
  assert.deepEqual(decide(here, undefined, entry(4)), {kind: "keep-both"});
  // (c) Changed here only.
  assert.deepEqual(decide(edited, last, entry(3)), {kind: "put", baseRevision: 3});
  assert.deepEqual(decide(here, last, entry(3)), {kind: "none"});
  // (d) Changed there only.
  assert.deepEqual(decide(here, last, entry(4)), {kind: "pull"});
  // (e) Both.
  assert.deepEqual(decide(edited, last, entry(4)), {kind: "keep-both"});
  // The server is behind what this browser had from it (restored from a backup): sent again.
  assert.deepEqual(decide(here, last, entry(2)), {kind: "put", baseRevision: 2});
  assert.deepEqual(decide(here, last, undefined), {kind: "put", baseRevision: 0});
  // (f) The server's tombstone: unchanged here goes too, changed here revives it.
  assert.deepEqual(decide(here, last, entry(4, true)), {kind: "delete-local"});
  assert.deepEqual(decide(here, last, entry(3, true)), {kind: "delete-local"});
  assert.deepEqual(decide(edited, last, entry(4, true)), {kind: "put", baseRevision: 4});
  assert.deepEqual(decide(here, last, entry(2, true)), {kind: "put", baseRevision: 2});
});

// --- Blank projects: the empty one a fresh browser opens with is left alone

const blankFile = () => emptyProjectOn(lastNewBoard());

test("isBlankProject: empty and default-named is blank, anything on it or in its name is not", () => {
  const blank = blankFile();
  assert.equal(isBlankProject(blank, DEFAULT_PROJECT_NAME), true);
  assert.equal(isBlankProject(blank, `${DEFAULT_PROJECT_NAME} 2`), true);
  assert.equal(isBlankProject(blank, `  ${DEFAULT_PROJECT_NAME} `), true);
  // A name of its own.
  assert.equal(isBlankProject(blank, "Blinker"), false);
  assert.equal(isBlankProject(blank, `${DEFAULT_PROJECT_NAME} for the lab`), false);
  // Breadboard and PCB layouts opened but empty, custom chips carried over: still blank.
  assert.equal(isBlankProject({...blank, breadboard: {board: {type: "breadboard"}, pads: [], wires: [], placedIcs: [], placedStandardComponents: [], placedAdvancedComponents: []}, customIcs: [{name: "X"}], description: "  "}, DEFAULT_PROJECT_NAME), true);
  const content = {
    part: {placedStandardComponents: [{}]}, ic: {placedIcs: [{}]}, advanced: {placedAdvancedComponents: [{}]}, wire: {wires: [{}]}, note: {pads: [{}]},
    cut: {board: {...blank.board, type: "stripboard", strips: "rows", cuts: [[1, 1]]}}, panels: {board: {...blank.board, panels: []}},
    schematic: {schematic: {symbols: []}}, description: {description: "A blinker"}, requirements: {requirements: {components: []}},
    programs: {programs: [{}]}, build: {build: {steps: []}},
    onBreadboard: {breadboard: {board: {}, pads: [], wires: [{}], placedIcs: [], placedStandardComponents: [], placedAdvancedComponents: []}},
    onPcb: {pcb: {board: {}, pads: [], wires: [], placedIcs: [], placedStandardComponents: [{}], placedAdvancedComponents: []}},
  };
  for (const [what, extra] of Object.entries(content)) assert.equal(isBlankProject({...blank, ...extra}, DEFAULT_PROJECT_NAME), false, what);
  assert.equal(isBlankProject(null, DEFAULT_PROJECT_NAME), false);
  assert.equal(isBlankProject("?", DEFAULT_PROJECT_NAME), false);
});

test("decide: a blank default-named project is never acted on, whatever the server holds", () => {
  const blank = {hash: "h1", blank: true};
  const last = {revision: 3, hash: "h1"};
  for (const remote of [undefined, entry(1), entry(4), entry(4, true)]) {
    assert.deepEqual(decide(blank, undefined, remote), {kind: "none"});
    assert.deepEqual(decide(blank, last, remote), {kind: "none"});
  }
});

test("a blank project is not sent, and starts syncing once it has content or a name", async () => {
  const blankJson = JSON.stringify(blankFile());
  const id = store.createStoredProject(DEFAULT_PROJECT_NAME, blankJson).id;
  const second = store.createStoredProject(`${DEFAULT_PROJECT_NAME} 2`, blankJson).id;
  await sync();
  await sync();
  assert.equal(server.rows.size, 0);
  assert.deepEqual(puts(), []);
  const {ServerSyncState} = await load("state/ServerSyncState");
  assert.deepEqual([...ServerSyncState.blank].sort(), [id, second].sort());
  // Something on it: sent.
  store.writeStoredProjectFile(id, JSON.stringify({...blankFile(), wires: [{from: [1, 1], to: [2, 1]}]}), DEFAULT_PROJECT_NAME);
  await sync();
  assert.equal(server.rows.get(id).revision, 1);
  assert.equal(server.rows.has(second), false);
  // A name of its own: sent.
  store.renameStoredProject(second, "Blinker");
  await sync();
  assert.equal(server.rows.get(second).name, "Blinker");
  assert.deepEqual([...ServerSyncState.blank], []);
});

test("a blank project is not a deletion when the server doesn't have it, and not revived from a tombstone", async () => {
  const id = store.createStoredProject(DEFAULT_PROJECT_NAME, JSON.stringify(blankFile())).id;
  store.writeServerRecord(id, {revision: 2, hash: "old"});
  await sync();
  assert.ok(store.getStoredProject(id));
  server.save(id, DEFAULT_PROJECT_NAME, blankFile(), 0);
  server.tombstone(id);
  await sync();
  assert.ok(store.getStoredProject(id));
  assert.deepEqual(puts(), []);
});

test("blank projects already on the server are not brought in, or fetched again until they change", async () => {
  server.save("old1", DEFAULT_PROJECT_NAME, blankFile(), 0);
  server.save("old2", `${DEFAULT_PROJECT_NAME} 2`, blankFile(), 0);
  server.save("real", "Blinker", board(3), 0);
  await sync();
  assert.deepEqual(namesHere(), ["Blinker"]);
  const before = server.calls.length;
  await sync();
  assert.deepEqual(server.calls.slice(before), ["list"]);
  // Someone starts on it elsewhere: it comes in.
  server.save("old1", DEFAULT_PROJECT_NAME, {...board(4), wires: [{}]}, 1);
  await sync();
  assert.equal(localMarker("old1"), 4);
});

test("a blank project on the server under the id of one with content is written over, with no copy", async () => {
  server.save("same", DEFAULT_PROJECT_NAME, blankFile(), 0);
  store.writeProjectFromServer("same", "Mine", JSON.stringify(board(3)), {revision: 0, hash: "x"});
  store.writeServerRecord("same", undefined);
  const result = await sync();
  assert.deepEqual(result.keptBoth, []);
  assert.deepEqual(namesHere(), ["Mine"]);
  assert.equal(server.rows.get("same").revision, 2);
  assert.equal(server.rows.get("same").name, "Mine");
});

test("hashes: the fallback SHA-256 agrees with the platform's, and a name or content change shows", async () => {
  for (const text of ["", "abc", "x".repeat(55), "x".repeat(56), "x".repeat(64), "π ✓ ".repeat(500)]) {
    assert.equal(sha256(new TextEncoder().encode(text)), createHash("sha256").update(text).digest("hex"));
  }
  const a = await projectHash("A", JSON.stringify(board(1)));
  assert.equal(a, await projectHash(" A ", JSON.stringify(board(1), null, 2)));
  assert.notEqual(a, await projectHash("B", JSON.stringify(board(1))));
  assert.notEqual(a, await projectHash("A", JSON.stringify(board(2))));
});

test("backoff: 5 s, doubling, up to 5 minutes", () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 20].map(backoffDelay), [5000, 10000, 20000, 40000, 80000, 160000, 300000, 300000, 300000]);
});

// --- The sync

test("(a) a project never sent is put from revision 0, once", async () => {
  const id = addLocal("Blinker");
  const result = await sync();
  assert.equal(result.outcome, "ok");
  assert.deepEqual(puts(), [`put ${id} base 0`]);
  const row = server.rows.get(id);
  assert.equal(row.revision, 1);
  assert.equal(row.name, "Blinker");
  assert.deepEqual(JSON.parse(row.json), board(1));
  assert.equal(store.readServerRecord(id).revision, 1);
  // Nothing changed: nothing more is sent.
  await sync();
  assert.equal(puts().length, 1);
});

test("(b) a project only the server has comes in with its own id, not opened", async () => {
  server.save("remote1", "From elsewhere", board(7), 0);
  server.save("gone", "Deleted there", board(8), 0);
  server.tombstone("gone");
  const result = await sync();
  assert.equal(result.outcome, "ok");
  assert.equal(store.getStoredProject("remote1").name, "From elsewhere");
  assert.equal(localMarker("remote1"), 7);
  assert.equal(store.readServerRecord("remote1").revision, 1);
  assert.equal(store.getStoredProject("gone"), undefined);
  assert.equal(ProjectState.current, undefined);
  assert.deepEqual(puts(), []);
});

test("(c) a project changed here is put over the revision it was in step at, a rename too", async () => {
  const id = addLocal("Blinker");
  await sync();
  editLocal(id, 2);
  await sync();
  assert.deepEqual(puts(), [`put ${id} base 0`, `put ${id} base 1`]);
  assert.equal(server.rows.get(id).revision, 2);
  store.renameStoredProject(id, "Blinker v2");
  await sync();
  assert.equal(server.rows.get(id).revision, 3);
  assert.equal(server.rows.get(id).name, "Blinker v2");
});

test("(d) a project changed on the server only replaces this copy", async () => {
  const id = addLocal("Blinker");
  await sync();
  server.save(id, "Blinker (renamed)", board(5), 1);
  const result = await sync();
  assert.equal(result.outcome, "ok");
  assert.equal(localMarker(id), 5);
  assert.equal(store.getStoredProject(id).name, "Blinker (renamed)");
  assert.equal(store.readServerRecord(id).revision, 2);
  assert.equal(puts().length, 1);
  assert.deepEqual(result.keptBoth, []);
});

test("(e) changed here and on the server: both kept, the server's as a new project", async () => {
  const id = addLocal("Blinker");
  await sync();
  editLocal(id, 2);
  server.save(id, "Blinker", board(9), 1);
  const result = await sync();
  assert.equal(result.outcome, "ok");
  assert.deepEqual(result.keptBoth, [{project: "Blinker", copy: "Blinker (server copy)"}]);
  // This one went over the head.
  assert.equal(server.rows.get(id).revision, 3);
  assert.equal(JSON.parse(server.rows.get(id).json).marker, 2);
  assert.equal(localMarker(id), 2);
  // The server's version is a project here, with an id of its own, and is on the server too.
  const copy = store.listStoredProjects().find(project => project.name === "Blinker (server copy)");
  assert.ok(copy && copy.id !== id);
  assert.equal(localMarker(copy.id), 9);
  assert.equal(JSON.parse(server.rows.get(copy.id).json).marker, 9);
  assert.deepEqual(puts(), [`put ${id} base 0`, `put ${id} base 2`, `put ${copy.id} base 0`]);
  // And then it's all in step.
  const before = server.calls.length;
  await sync();
  assert.deepEqual(server.calls.slice(before), ["list"]);
});

test("(e) a project never synced that the server already has under its id keeps both too", async () => {
  server.save("same", "Theirs", board(4), 0);
  store.writeProjectFromServer("same", "Mine", JSON.stringify(board(3)), {revision: 0, hash: "x"});
  store.writeServerRecord("same", undefined);
  const result = await sync();
  assert.equal(result.keptBoth.length, 1);
  assert.equal(server.rows.get("same").name, "Mine");
  assert.ok(namesHere().includes("Theirs (server copy)"));
});

test("a send whose answer was lost is recognised afterwards, with no copy made", async () => {
  const id = addLocal("Blinker");
  server.loseNextPutReply = true;
  const first = await sync();
  assert.equal(first.outcome, "offline");
  assert.equal(store.readServerRecord(id), undefined);
  assert.equal(server.rows.get(id).revision, 1);
  const second = await sync();
  assert.equal(second.outcome, "ok");
  assert.deepEqual(second.keptBoth, []);
  assert.deepEqual(namesHere(), ["Blinker"]);
  assert.equal(store.readServerRecord(id).revision, 1);
});

test("(f) the server's tombstone deletes an unchanged project here, and is revived by a changed one", async () => {
  const a = addLocal("Unchanged");
  const b = addLocal("Changed");
  await sync();
  server.tombstone(a);
  server.tombstone(b);
  editLocal(b, 2);
  const result = await sync();
  assert.equal(result.outcome, "ok");
  assert.equal(store.getStoredProject(a), undefined);
  assert.equal(store.readServerRecord(a), undefined);
  assert.equal(server.rows.get(a).deleted, true);
  // Kept, and the server has it again at the revision after the tombstone's.
  assert.equal(localMarker(b), 2);
  assert.equal(server.rows.get(b).deleted, false);
  assert.equal(server.rows.get(b).revision, 3);
  assert.equal(store.readServerRecord(b).revision, 3);
  // Deleting it here because the server did is not a deletion to tell the server again.
  assert.deepEqual(store.pendingServerDeletions(), []);
});

test("(g) a project deleted here is deleted on the server at the revision it had, and the note cleared", async () => {
  const id = addLocal("Blinker");
  await sync();
  editLocal(id, 2);
  await sync();
  store.deleteStoredProject(id);
  assert.deepEqual(store.pendingServerDeletions(), [{id, revision: 2}]);
  const result = await sync();
  assert.equal(result.outcome, "ok");
  assert.ok(server.calls.includes(`delete ${id} base 2`));
  assert.equal(server.rows.get(id).deleted, true);
  assert.deepEqual(store.pendingServerDeletions(), []);
  // The tombstone doesn't bring it back, and isn't deleted again.
  const before = server.calls.length;
  await sync();
  assert.deepEqual(server.calls.slice(before), ["list"]);
  assert.equal(store.getStoredProject(id), undefined);
});

test("(g) deleted here, changed on the server meanwhile: the server's version wins and comes back", async () => {
  const id = addLocal("Blinker");
  await sync();
  store.deleteStoredProject(id);
  server.save(id, "Blinker", board(6), 1);
  await sync();
  assert.deepEqual(store.pendingServerDeletions(), []);
  assert.equal(server.rows.get(id).deleted, false);
  assert.equal(localMarker(id), 6);
});

test("a project never sent that is deleted here leaves nothing to tell the server", async () => {
  const id = addLocal("Scratch");
  store.deleteStoredProject(id);
  assert.deepEqual(store.pendingServerDeletions(), []);
  await sync();
  assert.equal(server.rows.size, 0);
});

test("(h) with the server unreachable nothing here changes, and the next sync catches up", async () => {
  const keep = addLocal("Synced");
  const edited = addLocal("Edited");
  const fresh = addLocal("Fresh");
  await sync();
  editLocal(edited, 2);
  store.deleteStoredProject(keep);
  server.save("remote1", "Theirs", board(7), 0);
  const before = new Map(storage);
  server.down = true;
  const result = await sync();
  assert.equal(result.outcome, "offline");
  assert.equal(result.stopped, true);
  assert.deepEqual(storage, before);
  // Back: everything goes through.
  server.down = false;
  const after = await sync();
  assert.equal(after.outcome, "ok");
  assert.equal(after.stopped, false);
  assert.equal(server.rows.get(keep).deleted, true);
  assert.equal(server.rows.get(edited).revision, 2);
  assert.equal(server.rows.get(fresh).revision, 1);
  assert.equal(localMarker("remote1"), 7);
});

test("(h) a server that answers with an error stops the sync and changes nothing here", async () => {
  const id = addLocal("Blinker");
  await sync();
  editLocal(id, 2);
  server.save("remote1", "Theirs", board(7), 0);
  const before = new Map(storage);
  server.status = 503;
  const result = await sync();
  assert.equal(result.outcome, "error");
  assert.equal(result.stopped, true);
  assert.deepEqual(storage, before);
});

test("(h) a project the server refuses doesn't hold up the others, and stays as it is", async () => {
  const big = addLocal("Too big");
  const fine = addLocal("Fine");
  server.refuse.set(big, 413);
  const result = await sync();
  assert.equal(result.outcome, "error");
  assert.equal(result.stopped, false);
  assert.deepEqual(result.refused.map(refused => refused.project), ["Too big"]);
  assert.equal(server.rows.has(fine), true);
  assert.equal(store.readServerRecord(big), undefined);
  assert.equal(localMarker(big), 1);
});

test("a 409 on put is settled again from what the server holds now", async () => {
  const id = addLocal("Blinker");
  await sync();
  editLocal(id, 2);
  // Another browser saves between this one's list and its put.
  server.beforePut = () => server.save(id, "Blinker", board(8), 1);
  const result = await sync();
  assert.equal(result.outcome, "ok");
  assert.equal(result.keptBoth.length, 1);
  assert.equal(JSON.parse(server.rows.get(id).json).marker, 2);
  assert.equal(server.rows.get(id).revision, 3);
  assert.equal(localMarker(id), 2);
  assert.ok(namesHere().includes("Blinker (server copy)"));
});

test("a 409 on put over a project the other browser deleted revives it", async () => {
  const id = addLocal("Blinker");
  await sync();
  editLocal(id, 2);
  server.beforePut = () => server.tombstone(id);
  await sync();
  assert.equal(server.rows.get(id).deleted, false);
  assert.equal(JSON.parse(server.rows.get(id).json).marker, 2);
  assert.equal(server.rows.get(id).revision, 3);
  assert.equal(localMarker(id), 2);
});

test("a server that lost a project it had is sent it again from revision 0", async () => {
  const id = addLocal("Blinker");
  await sync();
  server.rows.clear();
  await sync();
  assert.equal(server.rows.get(id).revision, 1);
  assert.equal(store.readServerRecord(id).revision, 1);
});

test("a change made while a project is on its way is still a change afterwards", async () => {
  const id = addLocal("Blinker");
  server.beforePut = () => editLocal(id, 2);
  await sync();
  assert.equal(server.rows.get(id).revision, 1);
  await sync();
  assert.equal(server.rows.get(id).revision, 2);
  assert.equal(JSON.parse(server.rows.get(id).json).marker, 2);
});

test("a project that isn't a project file is left alone, not sent and not replaced", async () => {
  const id = addLocal("Blinker");
  await sync();
  store.writeStoredProjectFile(id, "{not json", "Blinker");
  server.save(id, "Blinker", board(5), 1);
  const before = new Map(storage);
  const result = await sync();
  assert.equal(result.outcome, "ok");
  assert.deepEqual(storage, before);
});

test("the projects in step are told, for the Projects dialog", async () => {
  const {ServerSyncState} = await load("state/ServerSyncState");
  const a = addLocal("A");
  const b = addLocal("B");
  server.refuse.set(b, 400);
  await sync();
  assert.deepEqual([...ServerSyncState.inStep], [a]);
});

// --- A full browser, a project deleted meanwhile, the open project, the server's time

test("a project this browser won't store is refused for that project only, and the rest of the pass goes on", async () => {
  server.save("remote1", "One", board(1), 0);
  server.save("remote2", "Two", board(2), 0);
  server.save("remote3", "Three", board(3), 0);
  const local = addLocal("Mine");
  refuseWrites = key => key.endsWith("remote2");
  const result = await sync();
  assert.equal(result.outcome, "error");
  assert.equal(result.stopped, false);
  assert.deepEqual(result.refused, [{project: "Two", message: "this browser's storage is full", here: true}]);
  assert.match(result.problem, /storage is full/);
  assert.equal(localMarker("remote1"), 1);
  assert.equal(localMarker("remote3"), 3);
  assert.equal(store.getStoredProject("remote2"), undefined);
  assert.equal(store.readStoredProjectFile("remote2"), null);
  assert.equal(server.rows.get(local).revision, 1);
  // Room again: it comes in.
  refuseWrites = () => false;
  assert.equal((await sync()).outcome, "ok");
  assert.equal(localMarker("remote2"), 2);
});

test("a full browser leaves a project it couldn't bring up to date exactly as it was", async () => {
  const id = addLocal("Blinker");
  await sync();
  const record = store.readServerRecord(id);
  server.save(id, "Blinker 2", board(5), 1);
  const before = new Map(storage);
  // The file fits, the name beside it doesn't.
  refuseWrites = key => key === `project-meta:${id}`;
  const result = await sync();
  assert.equal(result.refused.length, 1);
  assert.deepEqual(storage, before);
  assert.deepEqual(store.readServerRecord(id), record);
  refuseWrites = () => false;
  await sync();
  assert.equal(localMarker(id), 5);
});

test("a project deleted here during the pass is not brought back from the server's list", async () => {
  const id = addLocal("Blinker");
  await sync();
  // After the server's list is made, and the deletions sent: the user deletes it.
  server.afterList = () => store.deleteStoredProject(id);
  await sync();
  assert.equal(store.getStoredProject(id), undefined);
  assert.equal(store.readStoredProjectFile(id), null);
  assert.deepEqual(store.pendingServerDeletions(), [{id, revision: 1}]);
  // The next pass tells the server.
  await sync();
  assert.equal(server.rows.get(id).deleted, true);
  assert.equal(store.getStoredProject(id), undefined);
});

test("a project remote-only that was deleted here meanwhile is not imported", async () => {
  // The server has it, this browser doesn't: the user deleted it here meanwhile.
  server.save("remote1", "Theirs", board(1), 0);
  server.afterList = () => store.noteServerDeletion("remote1", 1);
  await sync();
  assert.equal(store.getStoredProject("remote1"), undefined);
});

const openProject = id => {
  ProjectState.current = {id, name: store.getStoredProject(id).name};
};

test("the server's tombstone never deletes the open project: it goes after the user moves on, and an edit revives it", async () => {
  const a = addLocal("Open");
  const b = addLocal("Other");
  await sync();
  server.tombstone(a);
  openProject(a);
  const hooks = {flush: () => undefined, reloadOpen: () => assert.fail("nothing was replaced")};
  const result = await syncPass(server.backend, hooks);
  assert.equal(result.outcome, "ok");
  assert.equal(localMarker(a), 1);
  assert.ok(store.readServerRecord(a));
  assert.equal(server.rows.get(a).deleted, true);
  assert.ok(store.getStoredProject(b));
  // The user goes to another project: the next pass deletes it.
  openProject(b);
  await syncPass(server.backend, hooks);
  assert.equal(store.getStoredProject(a), undefined);
  assert.deepEqual(store.pendingServerDeletions(), []);
  // Editing it while it's open revives it, as before.
  const c = addLocal("Revived");
  await sync();
  server.tombstone(c);
  openProject(c);
  editLocal(c, 2);
  await syncPass(server.backend, hooks);
  assert.equal(server.rows.get(c).deleted, false);
  assert.equal(JSON.parse(server.rows.get(c).json).marker, 2);
  assert.equal(localMarker(c), 2);
});

test("a project brought in from the server keeps the time the server has for it", async () => {
  server.save("remote1", "Theirs", board(1), 0);
  server.save("remote2", "Newer", board(2), 0);
  await sync();
  assert.equal(store.getStoredProject("remote1").updatedAt, server.rows.get("remote1").updatedAt);
  assert.equal(store.getStoredProject("remote2").updatedAt, server.rows.get("remote2").updatedAt);
  assert.deepEqual(store.listStoredProjects().map(project => project.id), ["remote2", "remote1"]);
});

// --- The open project: what's on the board and not saved yet counts

// A board whose unsaved edit `hooks.flush` writes when there is one. `whileAsked` runs when the
// sync asks the server for a project's head, as an edit made on the board meanwhile would.
function openBoard(id) {
  openProject(id);
  const board = {unsaved: undefined, reloads: 0, reloaded: undefined};
  const hooks = {
    flush() {
      if (board.unsaved === undefined) return;
      editLocal(id, board.unsaved);
      board.unsaved = undefined;
    },
    reloadOpen() {
      board.reloads++;
      board.reloaded = localMarker(id);
    },
  };
  const backend = {...server.backend, async get(asked) {
    board.whileAsked?.();
    return server.backend.get(asked);
  }};
  return {board, hooks, run: () => syncPass(backend, hooks)};
}

test("an edit not yet saved is flushed before the pass decides, and kept with the server's as a conflict", async () => {
  const id = addLocal("Blinker");
  await sync();
  server.save(id, "Blinker", board(9), 1);
  const {board: open, run} = openBoard(id);
  open.unsaved = 2;
  const result = await run();
  assert.deepEqual(result.keptBoth, [{project: "Blinker", copy: "Blinker (server copy)"}]);
  assert.equal(JSON.parse(server.rows.get(id).json).marker, 2);
  assert.equal(localMarker(id), 2);
  assert.equal(open.reloads, 0);
  const copy = store.listStoredProjects().find(project => project.name === "Blinker (server copy)");
  assert.equal(localMarker(copy.id), 9);
});

test("an edit made while a pull is on its way is not written over: the pull waits and the next pass keeps both", async () => {
  const id = addLocal("Blinker");
  await sync();
  server.save(id, "Blinker", board(9), 1);
  const {board: open, run} = openBoard(id);
  open.whileAsked = () => {
    open.unsaved = 2;
  };
  const first = await run();
  assert.deepEqual(first.keptBoth, []);
  assert.equal(localMarker(id), 2);
  assert.equal(open.reloads, 0);
  assert.equal(server.rows.get(id).revision, 2);
  open.whileAsked = undefined;
  const second = await run();
  assert.equal(second.keptBoth.length, 1);
  assert.equal(JSON.parse(server.rows.get(id).json).marker, 2);
  assert.equal(localMarker(id), 2);
});

test("an edit made while both-kept is being settled is not sent in its place: it waits for the next pass", async () => {
  const id = addLocal("Blinker");
  await sync();
  editLocal(id, 2);
  server.save(id, "Blinker", board(9), 1);
  const {board: open, run} = openBoard(id);
  open.whileAsked = () => {
    open.unsaved = 3;
  };
  const before = puts().length;
  const first = await run();
  assert.equal(puts().length, before);
  assert.deepEqual(first.keptBoth, []);
  assert.equal(namesHere().length, 1);
  assert.equal(localMarker(id), 3);
  open.whileAsked = undefined;
  await run();
  assert.equal(JSON.parse(server.rows.get(id).json).marker, 3);
});

test("the open project is shown again when a newer version replaced it, and only then", async () => {
  const id = addLocal("Open");
  const other = addLocal("Other");
  await sync();
  server.save(id, "Open", board(9), 1);
  server.save(other, "Other", board(8), 1);
  const {board: open, run} = openBoard(id);
  const result = await run();
  assert.equal(result.outcome, "ok");
  // Once, after the open project's file was replaced; the other one is no business of the board.
  assert.equal(open.reloads, 1);
  assert.equal(open.reloaded, 9);
  assert.equal(localMarker(other), 8);
  // Nothing more to bring in: no reload.
  await run();
  assert.equal(open.reloads, 1);
});

test("another tab's save of the open project is shown, unless it's what this tab has or an edit is waiting", () => {
  assert.equal(storedChangeAction("{new}", "{old}", false), "reload");
  assert.equal(storedChangeAction("{same}", "{same}", false), "ignore");
  assert.equal(storedChangeAction("{new}", "{old}", true), "ignore");
  assert.equal(storedChangeAction(null, "{old}", false), "ignore");
  assert.equal(storedChangeAction("{new}", undefined, false), "reload");
});
