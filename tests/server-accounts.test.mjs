import assert from "node:assert/strict";
import {after, beforeEach, test} from "node:test";
import {createServer} from "vite";

// The sync with accounts (src/features/server/): whose each project is, signing in and out, and what
// is never sent. Against a fake server of the same contract (server/README.md) behind a fake
// `fetch`, and the editor's real project store over a fake localStorage.
const storage = new Map();
// Writes the browser refuses (its storage full), as the test says.
let full;
Object.defineProperty(globalThis, "localStorage", {configurable: true, value: {
  get length() {
    return storage.size;
  },
  key: index => [...storage.keys()][index] ?? null,
  getItem: key => storage.get(key) ?? null,
  setItem: (key, value) => {
    if (full?.(key, String(value))) throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    storage.set(key, String(value));
  },
  removeItem: key => void storage.delete(key),
}});
globalThis.matchMedia = () => ({matches: false});
// A retry waiting mustn't keep the test run alive.
globalThis.window = {clearTimeout, setTimeout: (run, ms) => setTimeout(run, ms).unref()};
console.error = () => undefined;

const vite = await createServer({
  configFile: false, define: {__PERFBOARD_SERVER_URL__: JSON.stringify("/api")},
  server: {middlewareMode: true, hmr: false, watch: {ignored: "**/*"}}, optimizeDeps: {disabled: true},
});
after(() => vite.close());
const load = name => vite.ssrLoadModule(`/src/${name}.ts`);
const {syncPass, requestSync, syncNow, keepProjectsInAccount} = await load("features/server/server-sync");
const {httpBackend} = await load("features/server/server-api");
const account = await load("features/server/server-account");
const accountApi = await load("features/server/server-account-api");
const {signOutOfServer} = await load("features/server/server-sign-out");
const session = await load("features/server/server-session");
const ownership = await load("features/server/server-ownership");
const store = await load("features/project/project-store");
const {emptyProjectOn, lastNewBoard} = await load("features/project/new-board");
const current = await load("features/project/current-project");
const {DEFAULT_PROJECT_NAME, deleteProjects} = current;
const restore = await load("features/server/server-restore");
const {DescriptionState} = await load("state/DescriptionState");
const {answerQuestion, openQuestion} = await load("features/ask-dialog");
const {ProjectState} = await load("state/ProjectState");
const {ServerAccountState} = await load("state/ServerAccountState");
const {ServerSyncState} = await load("state/ServerSyncState");
const {openServerDialogs} = await load("ui/dialogs/open-server-dialogs");
const {closeDialog, dialogStore} = await load("ui/dialogs/dialog-store");

const ALICE = "u-alice";
const SECRET = `pbd_${"s3cr3t".repeat(7)}x`;
const BOB = "u-bob";
const NAMES = {[ALICE]: "alice", [BOB]: "bob"};

// --- The fake server: the contract's rules for who may see and change what.

function fakeApi() {
  const api = {
    // Whether it has accounts (AUTH=on).
    auth: true,
    // Who the browser's cookie says this is.
    cookie: null,
    down: false,
    // The next /me is answered 404 by something in front of the server.
    proxy404: false,
    blocked: new Set(),
    rows: new Map(),
    calls: [],
    // Runs once, before the first request that starts with this text is answered.
    before: undefined,
    // Refusals by "METHOD id": [status, error].
    refuse: new Map(),
    put(id, owner, name, project, revision = 1) {
      api.rows.set(id, {owner, name, revision, updatedAt: revision, deleted: false, json: JSON.stringify(project)});
    },
  };
  const reply = (status, body) => new Response(JSON.stringify(body), {status});
  const refused = (status, error) => reply(status, {error, message: `Refused: ${error}`});
  globalThis.fetch = async (url, {method, headers = {}, body}) => {
    const path = url.slice("/api".length);
    const call = `${method} ${path}`;
    api.calls.push(headers["X-Perfboard-User"] ? `${call} as ${headers["X-Perfboard-User"]}` : call);
    if (api.before && call.startsWith(api.before.call)) {
      const {run} = api.before;
      api.before = undefined;
      run();
    }
    if (api.down) throw new TypeError("fetch failed");
    if (path === "/me") {
      if (api.proxy404) {
        api.proxy404 = false;
        return reply(404, {});
      }
      if (!api.auth) return reply(200, {auth: false});
      const id = api.cookie && !api.blocked.has(api.cookie) ? api.cookie : null;
      return reply(200, {auth: true, providers: [], user: id && {id, username: NAMES[id], admin: false, hasPassword: true, logins: []}});
    }
    if (path === "/sign-in" || path === "/invites/use") {
      const {username} = JSON.parse(body);
      api.cookie = Object.keys(NAMES).find(id => NAMES[id] === username);
      return reply(200, {user: {id: api.cookie, username, admin: false, hasPassword: true, logins: []}});
    }
    if (path === "/sign-out") {
      api.cookie = null;
      return reply(200, {});
    }
    if (path.startsWith("/me/") || path.startsWith("/admin/")) {
      if (!api.cookie) return refused(401, "signed-out");
      if (api.blocked.has(api.cookie)) return refused(403, "blocked");
      if (path.startsWith("/admin/")) return refused(403, "not-admin");
      if (method === "GET") return reply(200, {keys: [{id: "k1", name: "Laptop", scope: "write", last4: "wxyz", createdAt: 1, lastUsedAt: null}]});
      if (method === "POST") return reply(200, {key: SECRET, id: "k1", name: "Laptop", scope: "write", last4: "wxyz", createdAt: 1, lastUsedAt: null});
      return reply(200, {});
    }
    const user = api.auth ? api.cookie : undefined;
    if (api.auth) {
      if (!user) return refused(401, "signed-out");
      if (api.blocked.has(user)) return refused(403, "blocked");
      if (!headers["X-Perfboard-User"]) return refused(400, "user-required");
      if (headers["X-Perfboard-User"] !== user) return refused(409, "other-user");
    }
    const [, , rawId] = path.split("?")[0].split("/");
    const id = rawId && decodeURIComponent(rawId);
    const refusal = api.refuse.get(`${method} ${id}`);
    if (refusal) return refused(...refusal);
    const own = row => !api.auth || row.owner === user;
    if (method === "GET" && !id) {
      return reply(200, {projects: [...api.rows].filter(([, row]) => own(row))
        .map(([key, row]) => ({id: key, name: row.name, revision: row.revision, updatedAt: row.updatedAt, deleted: row.deleted}))});
    }
    const row = api.rows.get(id);
    if (method === "PUT") {
      const {name, project, baseRevision} = JSON.parse(body);
      if (row && !own(row)) return refused(403, "id-taken");
      if (!row && baseRevision > 0) return refused(404, "not-found");
      if (row && row.revision !== baseRevision) return reply(409, {error: "conflict", revision: row.revision, updatedAt: row.updatedAt});
      // As the server does, a save never changes whose a project is.
      api.put(id, row ? row.owner : user, name, project, (row?.revision ?? 0) + 1);
      return reply(200, {revision: api.rows.get(id).revision, updatedAt: 1});
    }
    if (!row || !own(row)) return refused(404, "not-found");
    if (method === "DELETE") {
      const base = Number(new URL(`http://x${path}`).searchParams.get("baseRevision"));
      if (row.revision !== base) return reply(409, {error: "conflict", revision: row.revision});
      Object.assign(row, {deleted: true, revision: row.revision + 1});
      return reply(200, {revision: row.revision});
    }
    if (row.deleted) return reply(410, {error: "deleted", revision: row.revision, updatedAt: row.updatedAt});
    return reply(200, {id, name: row.name, revision: row.revision, updatedAt: row.updatedAt, project: JSON.parse(row.json)});
  };
  return api;
}

let api;
beforeEach(async () => {
  // Notices left from the test before, so that the next one isn't queued behind them.
  while (openQuestion()) {
    answerQuestion(null);
    await new Promise(setImmediate);
  }
  storage.clear();
  full = undefined;
  ProjectState.current = undefined;
  DescriptionState.current = undefined;
  Object.assign(ServerAccountState, {status: "unknown", user: undefined, providers: [], unreachable: false, invite: undefined, askToKeep: false});
  Object.assign(ServerSyncState, {status: "off", problem: undefined, keptBoth: [], inStep: new Set(), blank: new Set()});
  api = fakeApi();
});

const board = n => ({version: 3, board: {cols: 10, rows: 10}, marker: n});
const blankFile = () => JSON.stringify(emptyProjectOn(lastNewBoard()));
const addLocal = (name, n = 1) => store.createStoredProject(name, JSON.stringify(board(n))).id;
const editLocal = (id, n) => store.writeStoredProjectFile(id, JSON.stringify(board(n)), store.getStoredProject(id).name);
const signIn = async user => {
  api.cookie = user;
  await account.checkAccount();
};
// As the sync makes its pass: for whoever this browser says is signed in.
const sync = () => syncPass(httpBackend("/api", session.accountUser()));
const projectCalls = () => api.calls.filter(call => call.includes("/projects"));
const writes = () => api.calls.filter(call => call.startsWith("PUT") || call.startsWith("DELETE"));
const markerOnServer = id => JSON.parse(api.rows.get(id).json).marker;
const localMarker = id => JSON.parse(store.readStoredProjectFile(id)).marker;
// The next question the editor asks, waited for a short while.
const question = async () => {
  for (const until = Date.now() + 2000; !openQuestion();) {
    if (Date.now() > until) throw new Error("The editor asked nothing.");
    await new Promise(setImmediate);
  }
  return openQuestion();
};
// Answers it, and gives it.
const answer = async reply => {
  const asked = await question();
  answerQuestion(reply);
  return asked;
};

test("signed out of a server with accounts, nothing under /projects is asked", async () => {
  addLocal("Guest's");
  await account.checkAccount();
  await requestSync(true);
  await sync();
  assert.deepEqual(projectCalls(), []);
  assert.equal(ServerSyncState.status, "off");
});

test("a guest's project is never sent until it's kept in an account", async () => {
  await account.checkAccount();
  const guest = addLocal("Guest's");
  await signIn(ALICE);
  await syncNow();
  assert.equal(ServerAccountState.askToKeep, true);
  editLocal(guest, 2);
  await sync();
  assert.deepEqual(writes(), []);
  assert.equal(ownership.serverStanding(guest), "browser-only");
  const mine = addLocal("Mine", 3);
  await sync();
  assert.deepEqual(writes(), [`PUT /projects/${mine} as ${ALICE}`]);
  keepProjectsInAccount([guest]);
  await syncNow();
  assert.equal(markerOnServer(guest), 2);
  assert.equal(api.rows.get(guest).owner, ALICE);
});

test("one account's projects and deletions are never sent as another's", async () => {
  await signIn(ALICE);
  const kept = addLocal("Alice's", 1);
  const deleted = addLocal("Alice's other", 1);
  await sync();
  // Changed and deleted, neither sent yet, then Bob signs in on the same browser.
  editLocal(kept, 2);
  deleteProjects([deleted]);
  await signIn(BOB);
  const before = api.calls.length;
  const own = addLocal("Bob's", 5);
  await sync();
  await sync();
  assert.deepEqual(api.calls.slice(before).filter(call => call.startsWith("PUT") || call.startsWith("DELETE")), [`PUT /projects/${own} as ${BOB}`]);
  assert.equal(markerOnServer(kept), 1);
  assert.equal(api.rows.get(deleted).deleted, false);
  assert.equal(ownership.serverStanding(kept), "other-account");
  assert.deepEqual(ownership.guestProjects(), []);
  // Bob deleting her copy takes it out of this browser only.
  deleteProjects([kept]);
  assert.deepEqual(store.pendingServerDeletions().map(note => note.id), [deleted]);
  // She comes back: her deletion is sent, and her project is still there.
  await signIn(ALICE);
  await sync();
  assert.equal(api.rows.get(deleted).deleted, true);
  assert.equal(api.rows.get(kept).deleted, false);
  assert.ok(store.getStoredProject(kept));
});

test("who is signed in changing while a pass runs stops it, sending and writing nothing more", async () => {
  await signIn(ALICE);
  const first = addLocal("Alice's", 1);
  api.put("remote", ALICE, "Elsewhere", board(7));
  api.before = {call: "GET /projects", run: () => {
    // Another tab signs Bob in.
    api.cookie = BOB;
    session.startSession({id: BOB, username: "bob"});
  }};
  const result = await sync();
  assert.equal(result.account, true);
  assert.equal(result.stopped, true);
  assert.deepEqual(writes(), []);
  assert.equal(store.getStoredProject("remote"), undefined);
  assert.equal(store.readServerRecord(first).user, ALICE);
});

test("signing out while a project is on its way leaves no record of it and no deletion", async () => {
  await signIn(ALICE);
  const id = addLocal("Alice's");
  api.before = {call: `PUT /projects/${id}`, run: () => {
    session.clearSession();
    store.deleteStoredProject(id, false);
  }};
  assert.equal((await sync()).account, true);
  assert.deepEqual(store.pendingServerDeletions(), []);
  assert.equal(store.readServerRecord(id), undefined);
});

test("another tab's sign-in (409), a session ended (401) and a block (403) stop the pass at once and lose nothing", async () => {
  await signIn(ALICE);
  const id = addLocal("Alice's");
  addLocal("Alice's other");
  for (const [cookie, blocked] of [[BOB, false], [null, false], [ALICE, true]]) {
    api.cookie = cookie;
    api.blocked = new Set(blocked ? [ALICE] : []);
    const before = api.calls.length;
    const result = await sync();
    assert.equal(result.account, true);
    assert.deepEqual(result.refused, []);
    assert.equal(api.calls.length - before, 1);
    assert.equal(api.rows.size, 0);
    assert.equal(store.readServerRecord(id).user, ALICE);
  }
});

test("a save or a deletion refused as another user's (409) is no conflict: nothing is written or settled", async () => {
  await signIn(ALICE);
  const deleted = addLocal("Alice's other");
  await sync();
  deleteProjects([deleted]);
  api.before = {call: "DELETE", run: () => {
    api.cookie = BOB;
  }};
  assert.equal((await sync()).account, true);
  assert.equal(store.pendingServerDeletions().length, 1);
  api.cookie = ALICE;
  const id = addLocal("Alice's");
  api.before = {call: `PUT /projects/${id}`, run: () => {
    api.cookie = BOB;
  }};
  const result = await sync();
  assert.equal(result.account, true);
  assert.deepEqual(result.keptBoth, []);
  assert.equal(api.rows.has(id), false);
  assert.equal(store.readServerRecord(id).revision, 0);
});

test("another user signed in on the server's cookie is found and synced for, as themselves", async () => {
  await signIn(ALICE);
  const id = addLocal("Alice's");
  api.cookie = BOB;
  await syncNow();
  assert.equal(ServerAccountState.user.id, BOB);
  assert.equal(api.rows.has(id), false);
  assert.equal(ServerSyncState.status, "idle");
});

test("a session that ends by itself removes nothing and says so", async () => {
  await signIn(ALICE);
  const id = addLocal("Alice's");
  await syncNow();
  api.cookie = null;
  await syncNow();
  assert.equal(ServerSyncState.status, "signed-out");
  assert.ok(store.getStoredProject(id));
  assert.equal(session.readSession().ended, true);
  // Made while signed out: nobody's.
  assert.equal(store.readServerRecord(addLocal("New")), undefined);
  await signIn(ALICE);
  await sync();
  assert.equal(api.rows.get(id).revision, 1);
});

test("adopting a project with an old record keeps its revision, and without one sends it as new", async () => {
  // From before accounts: in step with the server, which gave it to Alice.
  api.auth = false;
  const old = addLocal("Old", 1);
  const changed = addLocal("Old and changed", 1);
  const never = addLocal("Never sent", 1);
  api.refuse.set(`PUT ${never}`, [413, "payload-too-large"]);
  await account.checkAccount();
  await sync();
  api.refuse.clear();
  api.auth = true;
  for (const row of api.rows.values()) row.owner = ALICE;
  editLocal(changed, 2);
  await signIn(ALICE);
  assert.deepEqual(ownership.guestProjects().map(project => project.id).sort(), [old, changed, never].sort());
  const before = api.calls.length;
  ownership.keepInAccount([old, changed, never], ALICE);
  const result = await sync();
  assert.deepEqual(result.keptBoth, []);
  assert.deepEqual(api.calls.slice(before).filter(call => call.startsWith("PUT")).sort(), [`PUT /projects/${changed} as ${ALICE}`, `PUT /projects/${never} as ${ALICE}`].sort());
  assert.equal(api.rows.size, 3);
  assert.equal(api.rows.get(old).revision, 1);
  assert.equal(markerOnServer(changed), 2);
  assert.equal(store.readServerRecord(old).user, ALICE);
});

test("an id that is somebody else's: the copy here takes a new one, with all that's kept beside it, the open one too", async () => {
  await signIn(ALICE);
  api.put("taken", BOB, "Bob's", board(9));
  store.createStoredProject("Mine", JSON.stringify(board(1)), "taken");
  store.writeShortLinks("taken", [{id: "abcd", madeAt: 1, board: "b"}]);
  store.writeBuildProgress("taken", {on: true, step: 2, done: ["a"]});
  store.writeSeeThroughParts("taken", ["u1"]);
  store.writeProjectMode("taken", "preview");
  store.writeSimulationRecord("taken", {channels: ["x"]});
  store.writeProjectPost("taken", {remixOf: "zz"});
  store.setLastOpenProjectId("taken");
  ProjectState.current = {id: "taken", name: "Mine"};
  const result = await syncPass(httpBackend("/api", ALICE), {flush: () => undefined});
  assert.equal(result.outcome, "ok");
  const id = ProjectState.current.id;
  assert.notEqual(id, "taken");
  assert.equal(store.getLastOpenProjectId(), id);
  assert.equal(api.rows.get(id).owner, ALICE);
  assert.equal(markerOnServer(id), 1);
  assert.equal(markerOnServer("taken"), 9);
  assert.deepEqual([...storage.keys()].filter(key => key.endsWith(":taken")), []);
  assert.equal(store.readShortLinks(id).length, 1);
  assert.equal(store.readBuildProgress(id).step, 2);
  assert.deepEqual(store.readSeeThroughParts(id), ["u1"]);
  assert.equal(store.readProjectMode(id), "preview");
  assert.deepEqual(store.readSimulationRecord(id).channels, ["x"]);
  assert.equal(store.readProjectPost(id).remixOf, "zz");
  assert.deepEqual(store.pendingServerDeletions(), []);
  assert.equal(writes().some(call => call.startsWith("DELETE")), false);
  assert.deepEqual(JSON.parse(storage.get(store.NOTICE_KEY)).moved, {from: "taken", to: id});
});

test("a refused deletion keeps its note; only done, gone and changed-since settle it", async () => {
  await signIn(ALICE);
  const id = addLocal("Alice's");
  await sync();
  deleteProjects([id]);
  api.cookie = null;
  assert.equal((await sync()).account, true);
  assert.equal(store.pendingServerDeletions().length, 1);
  api.cookie = ALICE;
  api.refuse.set(`DELETE ${id}`, [403, "bad-origin"]);
  await sync();
  assert.equal(store.pendingServerDeletions().length, 1);
  // Not brought back meanwhile.
  assert.equal(store.getStoredProject(id), undefined);
  api.refuse.clear();
  await sync();
  assert.equal(api.rows.get(id).deleted, true);
  assert.deepEqual(store.pendingServerDeletions(), []);
});

test("a full account refuses that project only, and says why", async () => {
  await signIn(ALICE);
  const full = addLocal("Too many");
  const other = addLocal("Fine");
  api.refuse.set(`PUT ${full}`, [413, "project-limit"]);
  const result = await sync();
  assert.equal(result.stopped, false);
  assert.deepEqual(result.refused, [{project: "Too many", message: "Refused: project-limit"}]);
  assert.match(result.problem, /project-limit/);
  assert.equal(api.rows.has(other), true);
});

test("signing in claims the blank project, so what's drawn in it is saved", async () => {
  await account.checkAccount();
  const blank = store.createStoredProject(DEFAULT_PROJECT_NAME, blankFile()).id;
  await signIn(ALICE);
  assert.equal(ServerAccountState.askToKeep, false);
  assert.equal(store.readServerRecord(blank).user, ALICE);
  await sync();
  assert.deepEqual(writes(), []);
  store.writeStoredProjectFile(blank, JSON.stringify({...board(4), wires: [{}]}), DEFAULT_PROJECT_NAME);
  await sync();
  assert.equal(markerOnServer(blank), 4);
});

test("signing out sends what it can, takes those projects out without deleting them, and keeps unsent ones", async () => {
  await account.checkAccount();
  const guest = addLocal("Guest's");
  await signIn(ALICE);
  const sent = addLocal("Sent", 1);
  const stuck = addLocal("Stuck", 1);
  await sync();
  editLocal(sent, 2);
  editLocal(stuck, 2);
  api.refuse.set(`PUT ${stuck}`, [413, "storage-full"]);
  const done = signOutOfServer();
  assert.equal((await answer("")).title, "Take your projects out of this browser?");
  assert.equal(await done, true);
  assert.match((await answer("")).title, /Stuck/);
  assert.equal(markerOnServer(sent), 2);
  assert.equal(store.getStoredProject(sent), undefined);
  assert.ok(store.getStoredProject(stuck));
  assert.ok(store.getStoredProject(guest));
  assert.equal(session.readSession(), undefined);
  assert.deepEqual(store.pendingServerDeletions(), []);
  assert.equal(writes().some(call => call.startsWith("DELETE")), false);
  assert.equal(api.rows.get(sent).deleted, false);
  // Signed in again: it comes back.
  await signIn(ALICE);
  await sync();
  assert.ok(store.getStoredProject(sent));
});

test("signing out with the server unreachable leaves everything as it was", async () => {
  await signIn(ALICE);
  const id = addLocal("Alice's");
  await syncNow();
  api.down = true;
  const done = signOutOfServer();
  assert.equal((await answer("")).title, "Couldn't sign out");
  assert.equal(await done, false);
  assert.ok(store.getStoredProject(id));
  assert.equal(session.accountUser(), ALICE);
});

test("a browser that had accounts, started with the server out of reach, syncs nothing until it hears who's signed in", async () => {
  session.startSession({id: ALICE, username: "alice"});
  api.down = true;
  const offline = addLocal("Made offline");
  await requestSync(true);
  assert.deepEqual(projectCalls(), []);
  assert.equal(ServerSyncState.status, "offline");
  assert.equal(ownership.ownerOf(offline), undefined);
  // Back, and the session has run out meanwhile: still nothing, and the project is nobody's.
  api.down = false;
  await requestSync(true);
  assert.deepEqual(projectCalls(), []);
  assert.equal(ServerSyncState.status, "signed-out");
  assert.equal(store.readServerRecord(offline), undefined);
  await signIn(ALICE);
  await requestSync(true);
  assert.equal(api.rows.has(offline), false);
});

test("a server without accounts, or from before them, is synced with as ever", async () => {
  api.auth = false;
  const id = addLocal("Anyone's");
  await requestSync(true);
  assert.equal(ServerAccountState.status, "off");
  assert.deepEqual(writes(), [`PUT /projects/${id}`]);
  assert.equal(store.readServerRecord(id).user, undefined);
  assert.equal(session.readSession(), undefined);
  // An older server doesn't know /me, and says so in its own words.
  const real = globalThis.fetch;
  globalThis.fetch = (url, init) => url.endsWith("/me")
    ? Promise.resolve(new Response(JSON.stringify({error: "not-found"}), {status: 404})) : real(url, init);
  ServerAccountState.status = "unknown";
  assert.equal(await account.checkAccount(), true);
  assert.equal(ServerAccountState.status, "off");
});

test("an invite or a sign-in result is taken out of the address", async () => {
  let address = "";
  globalThis.history = {replaceState: (_state, _title, url) => {
    address = url;
  }};
  globalThis.location = {hash: "#invite=s3cret", pathname: "/app/", search: ""};
  account.takeAccountLink();
  assert.equal(address, "/app/");
  assert.equal(ServerAccountState.invite, "s3cret");
  globalThis.location = {hash: "#auth=no-account", pathname: "/app/", search: ""};
  account.takeAccountLink();
  assert.equal((await answer("")).title, "No account");
  globalThis.location = {hash: "#name=x&json=1", pathname: "/app/", search: ""};
  address = "untouched";
  account.takeAccountLink();
  assert.equal(address, "untouched");
});


// --- A copy only goes when the server has just confirmed it, or it was asked to be deleted.

// A project from before accounts: in step with the server, which has no accounts yet.
async function fromBefore(name) {
  api.auth = false;
  await account.checkAccount();
  const id = addLocal(name);
  await syncNow();
  api.auth = true;
  return id;
}
// The open project, stored with `text` as its description.
function openWithDescription(text) {
  const id = store.createStoredProject("Mine", JSON.stringify({...JSON.parse(blankFile()), description: "v1"})).id;
  DescriptionState.current = text;
  ProjectState.current = {id, name: "Mine"};
  current.saveNow();
  return id;
}
const projectsFull = (key, value) => key.startsWith("project:") && value.length > (storage.get(key) ?? "").length;
const signOut = async () => {
  const done = signOutOfServer();
  await answer("");
  return done;
};
const idsHere = () => store.listStoredProjects().map(project => project.id).sort();

test("signing out removes only what the server lists in the very version stored here", async () => {
  const old = await fromBefore("Old board");
  api.rows.clear();
  api.refuse.set(`PUT ${old}`, [413, "project-limit"]);
  await signIn(ALICE);
  const lost = addLocal("Lost by the server");
  const fine = addLocal("Fine");
  ownership.keepInAccount([old], ALICE);
  await syncNow();
  api.rows.delete(lost);
  api.refuse.set(`PUT ${lost}`, [413, "storage-full"]);
  await syncNow();
  assert.notEqual(ownership.serverStanding(old), "saved");
  assert.notEqual(ownership.serverStanding(lost), "saved");
  assert.equal(await signOut(), true);
  assert.deepEqual(idsHere(), [old, lost].sort());
  assert.equal(api.rows.has(fine), true);
  const told = await answer("");
  assert.match(told.title, /2 projects stay/);
  assert.match(told.message, /"Old board"/);
  assert.match(told.message, /"Lost by the server"/);
});

test("when the server can't say what it has, signing out removes nothing", async () => {
  const board = await fromBefore("Alice's on the server");
  api.rows.get(board).owner = ALICE;
  api.refuse.set("GET undefined", [500, "internal"]);
  await signIn(BOB);
  ownership.keepInAccount([board], BOB);
  await syncNow();
  assert.notEqual(ownership.serverStanding(board), "saved");
  assert.equal(await signOut(), true);
  assert.deepEqual(idsHere(), [board]);
  assert.match((await answer("")).message, /couldn't say/);
  assert.equal(session.readSession(), undefined);
});

test("a board the browser couldn't store stops signing out", async () => {
  await signIn(ALICE);
  const id = openWithDescription("v1");
  await syncNow();
  DescriptionState.current = "v2, an hour's work";
  full = projectsFull;
  const done = signOutOfServer();
  const told = await answer("");
  assert.equal(told.title, "Not signed out");
  assert.match(told.message, /Save Project to File/);
  assert.equal(await done, false);
  assert.equal(session.accountUser(), ALICE);
  assert.ok(store.getStoredProject(id));
});

test("keeping a project in the account revives it over a deletion made elsewhere", async () => {
  const id = await fromBefore("Old board");
  Object.assign(api.rows.get(id), {owner: ALICE, deleted: true, revision: 2});
  await signIn(ALICE);
  keepProjectsInAccount([id]);
  await syncNow();
  assert.ok(store.getStoredProject(id));
  assert.equal(api.rows.get(id).deleted, false);
  assert.equal(ownership.serverStanding(id), "saved");
  assert.equal(store.readServerRecord(id).adopted, undefined);
});

test("only the server's own word turns accounts off, and never a 404 for a browser that has seen them", async () => {
  await signIn(ALICE);
  const hers = addLocal("Alice's");
  await syncNow();
  await signIn(BOB);
  await syncNow();
  api.proxy404 = true;
  assert.equal(await account.checkAccount(), false);
  assert.equal(ServerAccountState.status, "signed-in");
  assert.equal(session.accountUser(), BOB);
  deleteProjects([hers]);
  assert.deepEqual(store.pendingServerDeletions(), []);
  const real = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({error: "not-found"}), {status: 404});
  assert.equal(await account.checkAccount(), false);
  assert.equal(session.accountUser(), BOB);
  globalThis.fetch = real;
  // A browser that never saw accounts isn't told by a proxy's 404 either.
  storage.clear();
  ServerAccountState.status = "unknown";
  api.proxy404 = true;
  assert.equal(await account.checkAccount(), false);
  assert.equal(ServerAccountState.status, "unknown");
});

test("a server asking who a request is for gets /me asked again", async () => {
  api.auth = false;
  await account.checkAccount();
  api.auth = true;
  api.cookie = ALICE;
  assert.equal((await sync()).account, true);
});

test("a project removed under a tab comes back as its owner's, not as anybody's", async () => {
  await signIn(ALICE);
  const id = addLocal("Alice's private");
  await syncNow();
  Object.assign(api.rows.get(id), {deleted: true, revision: 2});
  await syncNow();
  assert.equal(store.getStoredProject(id), undefined);
  store.writeStoredProjectFile(id, JSON.stringify(board(2)), "Alice's private");
  await syncNow();
  assert.equal(ownership.ownerOf(id), ALICE);
  assert.equal(api.rows.get(id).deleted, false);
  await signIn(BOB);
  assert.deepEqual(ownership.guestProjects(), []);
});

test("a project made before /me answers is nobody's unless the answer names someone", async () => {
  session.startSession({id: ALICE, username: "alice"});
  let asked = account.checkAccount();
  const link = addLocal("From Bob's link", 7);
  await asked;
  assert.equal(ownership.ownerOf(link), undefined);
  await signIn(ALICE);
  await syncNow();
  assert.equal(api.rows.has(link), false);
  // Only the person who was here before: the answer naming them is what makes it theirs.
  ServerAccountState.status = "unknown";
  asked = account.checkAccount();
  const hers = addLocal("Alice's own");
  await asked;
  assert.equal(ownership.ownerOf(hers), ALICE);
  ServerAccountState.status = "unknown";
  api.cookie = BOB;
  asked = account.checkAccount();
  const unsure = addLocal("Whose?");
  await asked;
  assert.equal(ownership.ownerOf(unsure), undefined);
});

test("removing a copy that is nobody's is never a server deletion, also with accounts switched off later", async () => {
  const id = await fromBefore("Shared before");
  api.rows.get(id).owner = ALICE;
  await signIn(BOB);
  deleteProjects([id]);
  assert.deepEqual(store.pendingServerDeletions(), []);
  api.auth = false;
  await account.checkAccount();
  await syncNow();
  assert.equal(api.rows.get(id).deleted, false);
});

test("a deletion note from before accounts goes when the project comes in again", async () => {
  const id = await fromBefore("Deleted offline");
  api.down = true;
  deleteProjects([id]);
  api.down = false;
  api.rows.get(id).owner = ALICE;
  await signIn(ALICE);
  await syncNow();
  assert.ok(store.getStoredProject(id));
  assert.deepEqual(store.pendingServerDeletions(), []);
  api.auth = false;
  await account.checkAccount();
  await syncNow();
  assert.equal(api.rows.get(id).deleted, false);
  assert.ok(store.getStoredProject(id));
});

test("switching accounts off and on again keeps whose each project is", async () => {
  await signIn(ALICE);
  const id = addLocal("Alice's");
  await syncNow();
  api.auth = false;
  await account.checkAccount();
  editLocal(id, 2);
  await syncNow();
  assert.equal(ownership.ownerOf(id), ALICE);
  api.auth = true;
  await signIn(ALICE);
  editLocal(id, 3);
  await syncNow();
  assert.equal(markerOnServer(id), 3);
});

test("an edit another tab stores while signing out stays", async () => {
  await signIn(ALICE);
  ["A", "B", "C"].forEach(name => addLocal(name));
  await syncNow();
  const first = store.listStoredProjects()[0];
  const done = signOutOfServer();
  await question();
  // The other tab saves just after this one has checked the first project.
  const {digest} = crypto.subtle;
  let checked = 0;
  crypto.subtle.digest = (...args) => {
    if (++checked === 2) store.writeStoredProjectFile(first.id, JSON.stringify(board(99)), first.name);
    return digest.apply(crypto.subtle, args);
  };
  answerQuestion("");
  await done;
  delete crypto.subtle.digest;
  assert.deepEqual(idsHere(), [first.id]);
  assert.equal(localMarker(first.id), 99);
  assert.match((await answer("")).title, /stays in this browser/);
});

test("a second tab keeps a board holding a change it couldn't store", async () => {
  await signIn(ALICE);
  const id = openWithDescription("v1");
  await syncNow();
  DescriptionState.current = "v2, an hour's work";
  full = projectsFull;
  // The first tab signs out and takes it out.
  store.deleteStoredProject(id, false);
  session.clearSession();
  full = key => key.startsWith("project:");
  current.hearOfProjects(JSON.stringify({removed: [id], owner: ALICE}));
  assert.equal(ProjectState.current?.id, id);
  assert.match((await answer("")).message, /Save Project to File/);
  full = undefined;
  current.saveNow();
  assert.match(store.readStoredProjectFile(id), /an hour's work/);
  assert.equal(ownership.ownerOf(id), ALICE);
});

test("a board that can't be stored keeps the page from leaving for Discord", async () => {
  openWithDescription("v1");
  DescriptionState.current = "v2";
  full = key => key.startsWith("project:");
  let went;
  globalThis.location = {assign: url => {
    went = url;
  }};
  globalThis.fetch = async () => new Response(JSON.stringify({url: "https://discord.example"}), {status: 200});
  await assert.rejects(account.goToProvider("discord", {purpose: "sign-in"}), /Save Project to File/);
  assert.equal(went, undefined);
});

test("a guest whose projects were on the server is told their changes aren't saved", async () => {
  const id = await fromBefore("Mine");
  editLocal(id, 2);
  await syncNow();
  assert.equal(ServerSyncState.status, "signed-out");
  assert.equal(ownership.serverStanding(id), "signed-out");
});

test("an earlier version on its way while the account changes isn't opened", async () => {
  await signIn(ALICE);
  const id = addLocal("Alice's secret");
  await syncNow();
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (!url.includes("/revisions/")) return real(url, init);
    api.cookie = BOB;
    session.startSession({id: BOB, username: "bob"});
    return new Response(JSON.stringify({id, name: "Alice's secret", revision: 1, updatedAt: 1, project: board(1)}), {status: 200});
  };
  assert.equal(await restore.openEarlierVersion(id, {revision: 1, name: "", updatedAt: 1, size: 1}), false);
  assert.deepEqual(idsHere(), [id]);
});

test("signing out stops when somebody else has signed in while it asked", async () => {
  for (const storageHasHeard of [true, false]) {
    storage.clear();
    api = fakeApi();
    await signIn(ALICE);
    addLocal("Alice's");
    await syncNow();
    const done = signOutOfServer();
    await question();
    api.cookie = BOB;
    if (storageHasHeard) session.startSession({id: BOB, username: "bob"});
    answerQuestion("");
    assert.equal(await done, false);
    assert.equal(api.cookie, BOB);
    assert.equal(idsHere().length, 1);
    await answer("");
  }
});

test("a session's end shows even when the browser can't write it down", async () => {
  await signIn(ALICE);
  addLocal("Alice's");
  await syncNow();
  full = (key, value) => key === session.SESSION_KEY && value.length > (storage.get(key) ?? "").length;
  api.cookie = null;
  await syncNow();
  assert.equal(session.accountUser(), undefined);
  assert.equal(ServerSyncState.status, "signed-out");
});

test("keeping in the account with a full browser says so", async () => {
  await account.checkAccount();
  const id = addLocal("Guest's");
  await signIn(ALICE);
  full = key => key.startsWith("project-server:");
  keepProjectsInAccount([id]);
  const told = await answer("");
  assert.equal(told.title, "Not kept in your account");
  assert.match(told.message, /"Guest's"/);
});

test("a near-blank project is never removed at sign-out without being named, and vias are content", async () => {
  await signIn(ALICE);
  const file = JSON.parse(blankFile());
  const add = (n, extra) => store.createStoredProject(`${DEFAULT_PROJECT_NAME} ${n}`, JSON.stringify({...file, ...extra})).id;
  const sized = add(2, {board: {...file.board, cols: 40}});
  const undrilled = add(3, {board: {...file.board, appearance: {...file.board.appearance, mounting: false}}});
  const named = add(4, {board: {...file.board, holeNames: {columns: "letters"}}});
  const vias = add(5, {pcb: {board: {type: "pcb", vias: [[1, 1]]}, pads: [], wires: [], placedIcs: [], placedStandardComponents: [], placedAdvancedComponents: []}});
  const plain = add(6, {});
  await syncNow();
  assert.equal(api.rows.has(vias), true);
  assert.equal(await signOut(), true);
  assert.deepEqual(idsHere(), [sized, undrilled, named].sort());
  assert.equal(store.getStoredProject(plain), undefined);
  const told = await answer("");
  for (const n of [2, 3, 4]) assert.match(told.message, new RegExp(`${DEFAULT_PROJECT_NAME} ${n}`));
});

test("a project given a new id leaves its Google account record behind", async () => {
  await signIn(ALICE);
  api.put("taken", BOB, "Bob's", board(9));
  store.createStoredProject("Mine", JSON.stringify(board(1)), "taken");
  store.writeSyncRecord("taken", {account: "alice@example.com", revision: 3, changed: false});
  await sync();
  const [{id}] = store.listStoredProjects();
  assert.notEqual(id, "taken");
  assert.equal(store.readSyncRecord(id), undefined);
  assert.equal(store.readSyncRecord("taken"), undefined);
});

test("a project the server already gave this account is theirs without being asked about", async () => {
  const id = await fromBefore("The admin's");
  api.rows.get(id).owner = ALICE;
  await signIn(ALICE);
  const before = writes().length;
  await syncNow();
  assert.equal(ownership.ownerOf(id), ALICE);
  assert.equal(ownership.serverStanding(id), "saved");
  assert.equal(ServerAccountState.askToKeep, false);
  assert.equal(store.readServerRecord(id).adopted, undefined);
  assert.equal(writes().length, before);
  assert.equal(api.rows.size, 1);
});

// --- What a second review found.

// Alice is the first admin: the server gave her the projects from before accounts.
async function givenToAlice(name) {
  const id = await fromBefore(name);
  api.rows.get(id).owner = ALICE;
  await account.checkAccount();
  return id;
}

test("a project changed since before accounts isn't taken into the account unasked", async () => {
  const id = await givenToAlice("Bob's amp");
  editLocal(id, 2);
  await signIn(ALICE);
  await syncNow();
  assert.equal(ownership.ownerOf(id), undefined);
  assert.equal(markerOnServer(id), 1);
  assert.equal(ServerAccountState.askToKeep, true);
  assert.equal(await signOutOfServer(), true);
  assert.equal(localMarker(id), 2);
});

test("one taken into the account unasked stays at sign-out, named, and is nobody's again", async () => {
  const id = await givenToAlice("Bob's amp");
  await signIn(ALICE);
  await syncNow();
  assert.equal(ownership.ownerOf(id), ALICE);
  const done = signOutOfServer();
  const {option} = await question();
  assert.match(option.label, /"Bob's amp"/);
  assert.equal(option.checked, false);
  await answer("");
  assert.equal(await done, true);
  assert.ok(store.getStoredProject(id));
  assert.equal(ownership.ownerOf(id), undefined);
  assert.match((await answer("")).message, /"Bob's amp" was in this browser before your account/);
  assert.deepEqual(store.pendingServerDeletions(), []);
});

test("one taken into the account unasked goes at sign-out when that's chosen", async () => {
  const id = await givenToAlice("Alice's own old one");
  await signIn(ALICE);
  await syncNow();
  const done = signOutOfServer();
  (await question()).option.onChange(true);
  await answer("");
  assert.equal(await done, true);
  assert.equal(store.getStoredProject(id), undefined);
  assert.equal(api.rows.get(id).deleted, false);
});

test("after both were kept and the save refused, undoing the edit doesn't count as sent", async () => {
  await signIn(ALICE);
  const id = addLocal("P", 1);
  await syncNow();
  editLocal(id, 2);
  api.put(id, ALICE, "P", board(50), 2);
  api.refuse.set(`PUT ${id}`, [413, "storage-full"]);
  await syncNow();
  editLocal(id, 1);
  await syncNow();
  assert.notEqual(ownership.serverStanding(id), "saved");
  api.refuse.clear();
  await syncNow();
  assert.equal(markerOnServer(id), 1);
});

test("a project made while /me can't be reached isn't given to whoever is here when it answers", async () => {
  session.startSession({id: ALICE, username: "alice"});
  api.cookie = ALICE;
  api.down = true;
  await syncNow();
  const id = addLocal("Alice's, offline");
  // The tab sleeps. In another one Alice signs out and Bob signs in.
  api.down = false;
  api.cookie = BOB;
  session.startSession({id: BOB, username: "bob"});
  await account.checkAccount();
  await syncNow();
  assert.equal(ownership.ownerOf(id), undefined);
  assert.equal(api.rows.has(id), false);
  assert.equal(ServerAccountState.askToKeep, true);
});

test("signing in with a password never claims projects made before anybody knew who was here", async () => {
  session.startSession({id: ALICE, username: "alice"});
  api.down = true;
  await syncNow();
  const id = addLocal("Whose?");
  api.down = false;
  await account.signInWithPassword("alice", "correct horse battery");
  await syncNow();
  assert.equal(ownership.ownerOf(id), undefined);
  assert.equal(api.rows.has(id), false);
  assert.equal(ServerAccountState.askToKeep, true);
});

test("a project made during an outage is still its maker's after the tab is gone", async () => {
  await signIn(ALICE);
  // A page opened with the server out of reach.
  ServerAccountState.status = "unknown";
  ServerAccountState.user = undefined;
  api.down = true;
  await syncNow();
  const id = addLocal("Made offline");
  assert.equal(store.readServerRecord(id).maybe, ALICE);
  assert.equal(ownership.serverStanding(id), "not-sent");
  // Another page load, and the server is back.
  ServerAccountState.status = "unknown";
  api.down = false;
  await syncNow();
  await syncNow();
  assert.equal(ownership.ownerOf(id), ALICE);
  assert.equal(api.rows.get(id).owner, ALICE);
});

test("the keep question is asked again for projects it hasn't been asked about, and only those", async () => {
  await account.checkAccount();
  const first = addLocal("First");
  await signIn(ALICE);
  await syncNow();
  assert.equal(ServerAccountState.askToKeep, true);
  account.answeredKeep();
  await syncNow();
  assert.equal(ServerAccountState.askToKeep, false);
  session.clearSession();
  ServerAccountState.user = undefined;
  ServerAccountState.status = "signed-out";
  const later = addLocal("Later");
  await signIn(ALICE);
  await syncNow();
  assert.equal(ServerAccountState.askToKeep, true);
  assert.deepEqual(ownership.projectsToAsk(ALICE).map(project => project.id), [later]);
  assert.equal(ownership.ownerOf(first), undefined);
});

test("the keep question gives nothing to anyone but the person it named", async () => {
  await account.checkAccount();
  const id = addLocal("Guest's");
  await signIn(ALICE);
  await syncNow();
  // Another tab signs Bob in; this one hasn't heard from the server yet.
  api.cookie = BOB;
  session.startSession({id: BOB, username: "bob"});
  keepProjectsInAccount([id], ALICE);
  assert.equal(ownership.ownerOf(id), undefined);
  assert.equal((await answer("")).title, "Not kept in your account");
});

test("a guest's project removed under a tab comes back as nobody's", async () => {
  await account.checkAccount();
  const id = addLocal("Guest's");
  await signIn(ALICE);
  await syncNow();
  deleteProjects([id]);
  store.writeStoredProjectFile(id, JSON.stringify(board(2)), "Guest's");
  await syncNow();
  assert.equal(ownership.ownerOf(id), undefined);
  assert.equal(api.rows.has(id), false);
});

test("a revision number reached again with other content doesn't get a copy removed", async () => {
  await signIn(ALICE);
  const id = addLocal("P", 1);
  await syncNow();
  editLocal(id, 5);
  await syncNow();
  // The server's database is restored, and another browser saves its own second revision.
  api.put(id, ALICE, "P", board(77), 2);
  await syncNow();
  assert.equal(await signOut(), true);
  assert.equal(localMarker(id), 5);
  assert.match((await answer("")).title, /stays in this browser/);
});

test("the keep question waits until the welcome has been read", async () => {
  closeDialog();
  globalThis.history = {replaceState: () => undefined};
  globalThis.location = {hash: "#auth=joined", pathname: "/app/", search: ""};
  account.takeAccountLink();
  await question();
  ServerAccountState.askToKeep = true;
  const stop = openServerDialogs();
  assert.equal(dialogStore.get().open, undefined);
  assert.equal((await answer("")).title, "Welcome");
  assert.equal(dialogStore.get().open?.kind, "server-keep");
  stop();
  closeDialog();
});

// --- Taken into an account unasked is only that account's while its person is here.

test("somebody else over the admin's session is asked about their own project, and gets it", async () => {
  const ways = {
    invite: () => account.redeemInvite("token", "correct horse battery", "bob"),
    password: () => account.signInWithPassword("bob", "correct horse battery"),
    "/me": () => signIn(BOB),
  };
  for (const [way, joins] of Object.entries(ways)) {
    storage.clear();
    api = fakeApi();
    Object.assign(ServerAccountState, {status: "unknown", user: undefined, askToKeep: false});
    const id = await givenToAlice("Bob's amp");
    await signIn(ALICE);
    await syncNow();
    assert.equal(ownership.ownerOf(id), ALICE, way);
    // Without her signing out.
    await joins();
    await syncNow();
    assert.equal(ownership.ownerOf(id), undefined, way);
    assert.equal(ServerAccountState.askToKeep, true, way);
    assert.equal(ownership.serverStanding(id), "browser-only", way);
    keepProjectsInAccount([id], BOB);
    await syncNow();
    const [his] = store.listStoredProjects();
    assert.equal(api.rows.get(his.id).owner, BOB, way);
    assert.equal(markerOnServer(his.id), 1, way);
    assert.equal(api.rows.get(id).owner, ALICE, way);
  }
});

test("after the admin's session runs out, what's then edited never goes to her", async () => {
  const id = await givenToAlice("Bob's amp");
  await signIn(ALICE);
  await syncNow();
  api.cookie = null;
  await syncNow();
  assert.equal(ownership.ownerOf(id), undefined);
  editLocal(id, 2);
  await signIn(ALICE);
  await syncNow();
  assert.equal(markerOnServer(id), 1);
  assert.equal(localMarker(id), 2);
  assert.equal(ServerAccountState.askToKeep, true);
});

test("a project taken in unasked and then deleted from the account stays in the browser, nobody's", async () => {
  const id = await givenToAlice("Bob's amp");
  await signIn(ALICE);
  await syncNow();
  Object.assign(api.rows.get(id), {deleted: true, revision: 2});
  await syncNow();
  await syncNow();
  assert.equal(localMarker(id), 1);
  assert.equal(ownership.ownerOf(id), undefined);
  assert.equal(api.rows.get(id).deleted, true);
  assert.equal(ServerAccountState.askToKeep, false);
});

test("somebody else signing in while sign-out fetches what the server has stops it", async () => {
  await signIn(ALICE);
  const id = addLocal("Alice's");
  await syncNow();
  api.before = {call: `GET /projects/${id}`, run: () => {
    api.cookie = BOB;
  }};
  const done = signOutOfServer();
  await answer("");
  assert.equal(await done, false);
  assert.equal(api.cookie, BOB);
  assert.ok(store.getStoredProject(id));
  assert.equal((await answer("")).title, "Not signed out");
});

// --- API keys, and the account dialogs' requests.

// Making and listing a key leaves its secret with the caller alone. The Account dialog keeps it in a
// component's own state, which goes with the dialog.
test("a new API key isn't kept in storage or in the editor's state", async () => {
  await signIn(ALICE);
  const made = await accountApi.createKey("Laptop", "write");
  assert.equal(made.key, SECRET);
  await accountApi.listKeys();
  await syncNow();
  const kept = JSON.stringify([[...storage], {...ServerAccountState}, {...ServerSyncState}, dialogStore.get()]);
  assert.equal(kept.includes(SECRET), false);
});

test("an account request refused for who is asking makes the editor ask /me again", async () => {
  const requests = {
    account: () => account.removeLogin("discord"),
    people: () => accountApi.listPeople(),
    keys: () => accountApi.listKeys(),
  };
  const asked = () => api.calls.filter(call => call === "GET /me").length;
  // The editor asks by itself: nothing here asks for it.
  const until = async (condition, what) => {
    for (const end = Date.now() + 500; !condition();) {
      assert.ok(Date.now() < end, what);
      await new Promise(setImmediate);
    }
  };
  for (const [dialog, request] of Object.entries(requests)) {
    for (const ends of ["session", "block"]) {
      storage.clear();
      api = fakeApi();
      await signIn(ALICE);
      if (ends === "session") api.cookie = null;
      else api.blocked.add(ALICE);
      const before = asked();
      await assert.rejects(request(), `${dialog}, ${ends}`);
      await until(() => ServerAccountState.status === "signed-out", `${dialog}, ${ends}`);
      assert.equal(asked() - before, 1, `${dialog}, ${ends}`);
    }
  }
  // No longer an admin: the same, so the People dialog isn't left offering what's refused.
  api = fakeApi();
  await signIn(ALICE);
  const before = asked();
  await assert.rejects(accountApi.listPeople());
  await until(() => asked() - before === 1, "not an admin");
});

