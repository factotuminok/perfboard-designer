import {ServerSyncState} from "../../state/ServerSyncState";
import {ProjectState} from "../../state/ProjectState";
import {notifyEditorChanged} from "../editor-events";
import {tellWhenFree} from "../ask-dialog";
import {deleteProjects, reloadOpenProject, saveNow} from "../project/current-project";
import {
  createStoredProject, forgetServerDeletion, getStoredProject, listStoredProjects, noteServerDeletion, onStoredProjectsChanged,
  pendingServerDeletions, readServerRecord, readStoredProjectFile, unusedProjectName, writeProjectFromServer, writeServerRecord,
} from "../project/project-store";
import {ServerBackend, ServerEntry, ServerError, ServerGet, serverBackend} from "./server-api";
import {isBlankProject, isDefaultName} from "./blank-project";
import {projectHash, sentName} from "./server-hash";
import {decide} from "./server-reconcile";

// Keeping every project of this browser the same as the server's (docs: ARCHITECTURE.md, Server
// storage). This browser's storage stays the working copy, so the editor never waits on the network:
// a change is saved here first and sent a couple of seconds later, and projects saved from another
// browser are fetched when the editor starts, every minute while the tab is showing, when it comes
// back into view and when the network does. With the server unreachable nothing here changes: the
// project stays as it is, and the sync tries again later, a little less often each time.
//
// Each project has a revision on the server that goes up with every save. `project-server:<id>`
// says which revision this browser last had in step and a hash of the project then, so what changed
// where is known without asking: what to do with each project is server-reconcile.ts's `decide()`.
// A project changed both here and on the server since they were last in step keeps both versions,
// the server's as a new project here, rather than losing either. One sync runs at a time, across
// tabs too (Web Locks).

const PUSH_DELAY_MS = 2000;
const REFRESH_EVERY_MS = 60_000;
const BACKOFF_FIRST_MS = 5000;
const BACKOFF_MAX_MS = 5 * 60_000;
// Sending a project again after the server says it changed, before leaving it to the next sync.
const MAX_CONFLICT_RETRIES = 2;
const LOCK = "perfboard-server-sync";
const VALID_ID = /^[A-Za-z0-9_-]{1,64}$/;

export interface PassResult {
  // "offline": the server couldn't be reached. "error": it answered with a problem that stopped
  // the sync, or wouldn't take a project (`refused`).
  outcome: "ok" | "offline" | "error";
  // The sync couldn't go on (the server down, or answering with a problem), so some of it waits.
  stopped: boolean;
  // The versions kept by a conflict: the project here, and the new one made of the server's.
  keptBoth: {project: string; copy: string}[];
  // Projects the server wouldn't take, with why.
  refused: {project: string; message: string; here?: true}[];
  problem?: string;
}

// What a pass asks of the open project: its board written to storage before storage is read or
// written over (the board may hold an edit not saved yet), and shown again once a newer version of it
// was written. The editor's own by default; the tests bring theirs.
export interface SyncHooks {
  flush: () => void;
  reloadOpen: () => void;
}

interface Pass extends SyncHooks {
  backend: ServerBackend;
  keptBoth: PassResult["keptBoth"];
  refused: PassResult["refused"];
}

const BROWSER_FULL = "this browser's storage is full";

// A project this browser wouldn't store: a refusal for that project only, like the server's.
class StorageRefusal extends Error {}

function isStorageFull(err: unknown): boolean {
  const {name, code} = (err ?? {}) as {name?: unknown; code?: unknown};
  return name === "QuotaExceededError" || name === "NS_ERROR_DOM_QUOTA_REACHED" || code === 22 || code === 1014;
}

// Writes a project here as the server's, turning any failure to store it into a StorageRefusal.
function storing<T>(write: () => T): T {
  try {
    return write();
  } catch (err) {
    console.error("Couldn't store a project from the server.", err);
    throw new StorageRefusal(isStorageFull(err) ? BROWSER_FULL : "this browser wouldn't store it");
  }
}

// A project as stored here now. `hash` is of its name and content (server-hash.ts).
interface Local {
  id: string;
  name: string;
  json: string;
  hash: string;
  // Blank and called by the default name (blank-project.ts): not sent.
  blank: boolean;
}

const hashes = new Map<string, {name: string; json: string; hash: string; blank: boolean}>();

// Projects the server holds that are blank, by the revision seen, so they're not fetched each sync.
const blankOnServer = new Map<string, number>();

// Undefined when no such project is stored here. Throws when its file isn't JSON: never to be
// taken for a project that isn't here.
async function readLocal(id: string): Promise<Local | undefined> {
  const json = readStoredProjectFile(id);
  const name = getStoredProject(id)?.name;
  if (json === null || name === undefined) return undefined;
  const known = hashes.get(id);
  if (known?.json === json && known.name === name) return {id, name, json, hash: known.hash, blank: known.blank};
  const hash = await projectHash(name, json);
  const blank = isDefaultName(name) && isBlankProject(JSON.parse(json), name);
  hashes.set(id, {name, json, hash, blank});
  return {id, name, json, hash, blank};
}

// Whether the project is still stored just as `local` was read, so writing over it loses nothing.
function stillSame(local: Local): boolean {
  return readStoredProjectFile(local.id) === local.json && getStoredProject(local.id)?.name === local.name;
}

function entryOf(id: string, answer: ServerGet): ServerEntry | undefined {
  if (answer.kind === "missing") return undefined;
  if (answer.kind === "deleted") return {id, name: "", revision: answer.revision, updatedAt: answer.updatedAt, deleted: true, size: 0};
  return {id, name: answer.name, revision: answer.revision, updatedAt: answer.updatedAt, deleted: false, size: 0};
}

// Brings one project into step, as `entry` (the server's, if it has one) and its record say.
async function syncProject(pass: Pass, id: string, entry: ServerEntry | undefined, depth = 0): Promise<void> {
  if (!VALID_ID.test(id)) return;
  let local: Local | undefined;
  try {
    local = await readLocal(id);
  } catch (err) {
    console.error(`"${id}" isn't a project file, so it isn't being sent to the server.`, err);
    return;
  }
  const action = decide(local, readServerRecord(id), entry);
  if (action.kind === "none") return;
  if (action.kind === "import") return entry && blankOnServer.get(id) === entry.revision ? undefined : importProject(pass, id);
  if (!local) return;
  if (action.kind === "put") return putLocal(pass, local, action.baseRevision, depth);
  if (action.kind === "pull") return pull(pass, local);
  if (action.kind === "keep-both") return keepBoth(pass, local, depth);
  // delete-local: nothing was changed here since it was in step, and the server deleted it. Not
  // while it's open: it goes once the user has moved on (an edit before then revives it instead).
  if (ProjectState.current?.id === id) return;
  if (stillSame(local)) deleteProjects([id], false);
}

// Sends a project over the revision it's based on. The record keeps the hash of what was sent, so
// a change made while it was on its way is still a change.
async function putLocal(pass: Pass, local: Local, baseRevision: number, depth: number): Promise<void> {
  const result = await pass.backend.put(local.id, sentName(local.name), local.json, baseRevision);
  if (result.kind === "missing") {
    // The server has no such project (any more): send it as a new one.
    if (depth >= MAX_CONFLICT_RETRIES) return;
    return syncProject(pass, local.id, undefined, depth + 1);
  }
  if (result.kind === "conflict") {
    // Changed on the server meanwhile: decide again from what it holds now.
    if (depth >= MAX_CONFLICT_RETRIES) return;
    return syncProject(pass, local.id, entryOf(local.id, await pass.backend.get(local.id)), depth + 1);
  }
  // Deleted here while it was on its way: the server hears of that now.
  if (!getStoredProject(local.id)) noteServerDeletion(local.id, result.revision);
  else writeServerRecord(local.id, {revision: result.revision, hash: local.hash});
}

// The server's newer version goes over this one, which hasn't changed since they were in step.
async function pull(pass: Pass, local: Local): Promise<void> {
  const head = await pass.backend.get(local.id);
  if (head.kind !== "live") return;
  const json = JSON.stringify(head.project);
  const hash = await projectHash(head.name, json);
  // What's on the board now counts as stored, so an edit made while this was on its way isn't lost.
  pass.flush();
  if (!stillSame(local)) return;
  storing(() => writeProjectFromServer(local.id, head.name, json, {revision: head.revision, hash}));
  if (ProjectState.current?.id === local.id) pass.reloadOpen();
}

// A project only the server has comes in as a project of its own, with its id, not opened.
async function importProject(pass: Pass, id: string): Promise<void> {
  const head = await pass.backend.get(id);
  // Deleted here since the list was fetched: not brought back.
  if (head.kind !== "live" || getStoredProject(id) || deletedHere(id)) return;
  // A blank project from before blank ones were left out: not brought in either.
  if (isBlankProject(head.project, head.name)) {
    blankOnServer.set(id, head.revision);
    return;
  }
  const json = JSON.stringify(head.project);
  const hash = await projectHash(head.name, json);
  if (getStoredProject(id) || deletedHere(id)) return;
  // It keeps the time the server has for it, so the projects stay in the order they were last edited.
  storing(() => writeProjectFromServer(id, head.name, json, {revision: head.revision, hash}, head.updatedAt));
}

// Whether the project was deleted here and the server hasn't heard yet.
function deletedHere(id: string): boolean {
  return pendingServerDeletions().some(note => note.id === id);
}

// Changed here and on the server: the server's version becomes a new project here (which goes to the
// server as one of its own), and this one goes over the server's.
async function keepBoth(pass: Pass, local: Local, depth: number): Promise<void> {
  const {id} = local;
  const head = await pass.backend.get(id);
  if (head.kind !== "live") return syncProject(pass, id, entryOf(id, head), depth + 1);
  const json = JSON.stringify(head.project);
  const hash = await projectHash(head.name, json);
  if (hash === local.hash) {
    // The same both sides: a send whose answer never came.
    if (stillSame(local)) writeServerRecord(id, {revision: head.revision, hash});
    return;
  }
  pass.flush();
  if (!stillSame(local)) return;
  // A blank head (nothing to keep) is simply written over.
  const copy = isBlankProject(head.project, head.name) ? undefined : unusedProjectName(`${head.name} (server copy)`);
  const made = copy === undefined ? undefined : storing(() => createStoredProject(copy, json));
  if (copy !== undefined) pass.keptBoth.push({project: local.name, copy});
  // This one is now based on the server's head, and still changed: if sending it fails here, the
  // next sync only sends it, rather than making another copy.
  writeServerRecord(id, {revision: head.revision, hash: readServerRecord(id)?.hash ?? ""});
  await putLocal(pass, local, head.revision, depth);
  if (made) await syncProject(pass, made.id, undefined);
}

// What the server hears of projects deleted here: a project it has changed since is kept (it comes
// back as a project here, from the server), and one it no longer has is nothing to do.
async function sendDeletions(backend: ServerBackend): Promise<void> {
  for (const {id, revision} of pendingServerDeletions()) {
    try {
      await backend.remove(id, revision);
    } catch (err) {
      if (!(err instanceof ServerError) || err.status < 400 || err.status >= 500) throw err;
    }
    forgetServerDeletion(id);
  }
}

// One project's trouble the server answers with a refusal (too big, not accepted), or that this
// browser can't store it, never holds up the others; the server being down does.
async function guarded(pass: Pass, project: string, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (err) {
    if (err instanceof StorageRefusal || isStorageFull(err)) {
      console.error(`"${project}" couldn't be stored here.`, err);
      pass.refused.push({project, message: err instanceof StorageRefusal ? err.message : BROWSER_FULL, here: true});
      return;
    }
    if (!(err instanceof ServerError) || err.status < 400 || err.status >= 500) throw err;
    console.error(`The server wouldn't take "${project}".`, err);
    pass.refused.push({project, message: err.message});
  }
}

// Which projects the server has in their latest version, for the Projects dialog.
async function markInStep(): Promise<void> {
  const inStep = new Set<string>();
  const blank = new Set<string>();
  for (const project of listStoredProjects()) {
    try {
      const local = await readLocal(project.id);
      if (local?.blank) blank.add(project.id);
      else if (local && local.hash === readServerRecord(project.id)?.hash) inStep.add(project.id);
    } catch {
      // Not a project file: not in step.
    }
  }
  ServerSyncState.inStep = inStep;
  ServerSyncState.blank = blank;
}

// One round of everything both ways against `backend`. Resolves, whether it worked or not, with
// how it went; what's here is only ever changed by a step that worked.
export async function syncPass(backend: ServerBackend, hooks: Partial<SyncHooks> = {}): Promise<PassResult> {
  const pass: Pass = {backend, flush: hooks.flush ?? saveNow, reloadOpen: hooks.reloadOpen ?? reloadOpenProject, keptBoth: [], refused: []};
  // What's on the board now is in storage, so it counts as changed.
  pass.flush();
  let stopped: Pick<PassResult, "outcome" | "problem"> | undefined;
  try {
    await sendDeletions(backend);
    const remote = new Map((await backend.list()).map(entry => [entry.id, entry]));
    for (const project of listStoredProjects()) {
      const entry = remote.get(project.id);
      remote.delete(project.id);
      await guarded(pass, project.name, () => syncProject(pass, project.id, entry));
    }
    for (const entry of remote.values()) {
      if (!entry.deleted) await guarded(pass, entry.name, () => syncProject(pass, entry.id, entry));
    }
  } catch (err) {
    const unreachable = err instanceof ServerError && err.status === 0;
    console.error("Couldn't sync with the server.", err);
    stopped = {outcome: unreachable ? "offline" : "error", problem: err instanceof Error ? err.message : String(err)};
  }
  await markInStep();
  const refused = refusalText(pass.refused);
  return {
    outcome: stopped?.outcome ?? (refused ? "error" : "ok"),
    stopped: !!stopped,
    keptBoth: pass.keptBoth,
    refused: pass.refused,
    ...(stopped?.problem ?? refused ? {problem: stopped?.problem ?? refused} : {}),
  };
}

function refusalText(refused: PassResult["refused"]): string | undefined {
  const [first] = refused;
  if (!first) return undefined;
  const which = refused.length === 1 ? `"${first.project}"` : `${refused.length} projects`;
  return first.here ? `Couldn't bring ${which} in from the server: ${first.message}` : `The server wouldn't take ${which}: ${first.message}`;
}

// How long to wait before trying again after `failures` passes in a row that couldn't reach the
// server: 5 s, doubling, up to 5 minutes.
export function backoffDelay(failures: number): number {
  return Math.min(BACKOFF_FIRST_MS * 2 ** Math.max(0, failures - 1), BACKOFF_MAX_MS);
}

let failures = 0;
let retryAt = 0;
let retryTimer: number | undefined;
let pushTimer: number | undefined;
let current: Promise<void> | undefined;
let again = false;

// Asks for a sync, which runs at once unless one already is (then once more after it) or the server
// has been failing and it's too soon to try again (unless `force`: the tab coming into view, the
// network coming back, the user asking). Resolves when the sync it's part of is done.
export function requestSync(force = false): Promise<void> {
  if (!serverBackend) return Promise.resolve();
  if (!force && Date.now() < retryAt) {
    armRetry();
    return current ?? Promise.resolve();
  }
  if (current) {
    again = true;
    return current;
  }
  current = (async () => {
    do {
      again = false;
      await lockedPass(serverBackend);
    } while (again && failures === 0);
  })().finally(() => {
    current = undefined;
  });
  return current;
}

export function syncNow(): Promise<void> {
  return requestSync(true);
}

async function lockedPass(backend: ServerBackend): Promise<void> {
  ServerSyncState.status = "syncing";
  notifyEditorChanged();
  const locks = globalThis.navigator?.locks;
  const result = await (locks ? locks.request(LOCK, () => syncPass(backend)) : syncPass(backend));
  finish(result);
}

function finish(result: PassResult) {
  if (result.stopped) {
    failures++;
    retryAt = Date.now() + backoffDelay(failures);
    armRetry();
  } else {
    failures = 0;
    retryAt = 0;
    window.clearTimeout(retryTimer);
    retryTimer = undefined;
    ServerSyncState.syncedAt = Date.now();
  }
  if (result.keptBoth.length) {
    ServerSyncState.keptBoth = [...ServerSyncState.keptBoth, ...result.keptBoth.map(kept => kept.copy)];
    tellKeptBoth(result.keptBoth);
  }
  ServerSyncState.problem = result.problem;
  // A change made while this ran is sent soon (changedHere()).
  const waiting = pushTimer !== undefined;
  ServerSyncState.status = result.outcome !== "ok" ? result.outcome : waiting ? "syncing" : ServerSyncState.keptBoth.length ? "conflict-kept" : "idle";
  notifyEditorChanged();
}

function tellKeptBoth(kept: PassResult["keptBoth"]) {
  const one = kept.length === 1;
  tellWhenFree(one ? `Two versions of "${kept[0].project}"` : `Two versions of ${kept.length} projects`,
    `${one ? "It was" : "They were"} changed here and on the server since they were last in step. Both are kept: ${one ? "the server's" : "the server's versions"} as ${kept.map(entry => `"${entry.copy}"`).join(", ")}.`);
}

// After the user has seen the projects a conflict kept a second version of.
export function dismissKeptBoth() {
  if (!ServerSyncState.keptBoth.length) return;
  ServerSyncState.keptBoth = [];
  if (ServerSyncState.status === "conflict-kept") ServerSyncState.status = "idle";
  notifyEditorChanged();
}

function armRetry() {
  if (retryTimer !== undefined) return;
  retryTimer = window.setTimeout(() => {
    retryTimer = undefined;
    void requestSync();
  }, Math.max(retryAt - Date.now(), 0));
}

// A project was written, created, renamed or deleted here: it isn't the server's version any more,
// and is sent soon. Timed from the first change after a send, so editing without pause can't keep
// putting it off.
function changedHere(id: string) {
  ServerSyncState.inStep.delete(id);
  ServerSyncState.blank.delete(id);
  if (ServerSyncState.status === "idle" || ServerSyncState.status === "conflict-kept") {
    ServerSyncState.status = "syncing";
    notifyEditorChanged();
  }
  if (pushTimer !== undefined) return;
  pushTimer = window.setTimeout(() => {
    pushTimer = undefined;
    void requestSync();
  }, PUSH_DELAY_MS);
}

// From startEditor(), once the last project is open: syncs now and from then on, when the editor
// has a server at all.
export function startServerSync() {
  if (!serverBackend) return;
  ServerSyncState.status = "syncing";
  onStoredProjectsChanged(changedHere);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") void syncNow();
  });
  window.addEventListener("online", () => void syncNow());
  window.setInterval(() => {
    if (document.visibilityState === "visible") void requestSync();
  }, REFRESH_EVERY_MS);
  void syncNow();
}
