import {ServerSyncState, ServerSyncStatus} from "../../state/ServerSyncState";
import {ServerAccountState} from "../../state/ServerAccountState";
import {ProjectState} from "../../state/ProjectState";
import {notifyEditorChanged} from "../editor-events";
import {tellWhenFree} from "../ask-dialog";
import {deleteProjects, followMovedProject, reloadOpenProject, saveNow} from "../project/current-project";
import {
  announceProjects, createStoredProject, forgetServerDeletion, getStoredProject, listStoredProjects, moveStoredProject, noteServerDeletion,
  onStoredProjectsChanged, pendingServerDeletions, readServerRecord, readStoredProjectFile, rememberOwner, ServerRecord, unusedProjectName,
  writeProjectFromServer, writeServerRecord,
} from "../project/project-store";
import {isAccountRefusal, ServerBackend, ServerEntry, ServerError, ServerGet, serverBackend} from "./server-api";
import {askWhichToKeep, checkAccount, onAccountChange, startServerAccount} from "./server-account";
import {SERVER_SYNC} from "./server-config";
import {anyWasOnServer, keepInAccount, noteAsked, ownerOf} from "./server-ownership";
import {accountsSeen, accountUser, readSession, sessionStamp} from "./server-session";
import {isBlankProject, isDefaultName} from "./blank-project";
import {projectHash, sentName} from "./server-hash";
import {decide, serverHolds} from "./server-reconcile";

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
//
// Where the server has accounts (server-account.ts), a pass is for one of them: it sends and changes
// only that account's projects and deletions (server-ownership.ts), sends nothing signed out, and
// gives up once who is signed in changes.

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
  // Stopped over who it was for: signed out, blocked, or somebody else signed in meanwhile. Who is
  // signed in is to be asked again.
  account?: true;
}

// What a pass asks of the open project: its board written to storage before storage is read or
// written over (the board may hold an edit not saved yet), shown again once a newer version of it
// was written, and followed when it's given a new id. The editor's own by default; the tests bring
// theirs.
export interface SyncHooks {
  flush: () => void;
  reloadOpen: () => void;
  openMoved: (from: string, to: string) => void;
}

interface Pass extends SyncHooks {
  backend: ServerBackend;
  // The account it's for; undefined where the server has none.
  user?: string;
  // Throws AccountChanged once somebody has signed in or out since the pass began. Asked after
  // anything it waited for, before it writes or sends.
  check: () => void;
  keptBoth: PassResult["keptBoth"];
  refused: PassResult["refused"];
  // The projects whose save was refused: not in step, whatever their record remembers.
  unsent: Set<string>;
}

const BROWSER_FULL = "this browser's storage is full";

// A project this browser wouldn't store: a refusal for that project only, like the server's.
class StorageRefusal extends Error {}

class AccountChanged extends Error {
  constructor() {
    super("Somebody signed in or out meanwhile.");
  }
}

// `backend`, giving up where who is signed in has changed, before a request and after it.
function watched(backend: ServerBackend, check: () => void): ServerBackend {
  const during = async <T>(request: () => Promise<T>): Promise<T> => {
    check();
    const answer = await request();
    check();
    return answer;
  };
  return {
    list: () => during(() => backend.list()),
    get: id => during(() => backend.get(id)),
    put: (id, name, json, baseRevision) => during(() => backend.put(id, name, json, baseRevision)),
    remove: (id, baseRevision) => during(() => backend.remove(id, baseRevision)),
    revisions: id => during(() => backend.revisions(id)),
    revision: (id, revision) => during(() => backend.revision(id, revision)),
  };
}

// The record of being in step. It says whose the project is: this pass's account, or, with accounts
// switched off, whoever's it was, to be theirs again when they're switched on.
function inStepAs(pass: Pass, id: string, revision: number, hash: string): ServerRecord {
  const old = readServerRecord(id);
  const user = pass.user ?? old?.user;
  return {revision, hash, ...(user ? {user} : {}), ...(old?.unasked ? {unasked: true as const} : {})};
}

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
  pass.check();
  if (local && entry) adoptListed(pass, local, entry);
  // Another account's, or nobody's until its owner says to keep it.
  if (local && pass.user && ownerOf(id) !== pass.user) return;
  const last = readServerRecord(id);
  const action = decide(local, last, entry);
  if (action.kind === "none") {
    // Kept in the account, and now seen there: an ordinary record from here.
    if (local && last?.adopted && serverHolds(local, last, entry)) writeServerRecord(id, inStepAs(pass, id, last.revision, last.hash));
    return;
  }
  if (action.kind === "import") return entry && blankOnServer.get(id) === entry.revision ? undefined : importProject(pass, id);
  if (!local) return;
  if (action.kind === "put") return putLocal(pass, local, action.baseRevision, depth);
  if (action.kind === "pull") return pull(pass, local);
  if (action.kind === "keep-both") return keepBoth(pass, local, depth);
  // Deleted from the account, but taken into it unasked: it was in this browser before, and whoever's
  // browser this is never asked for its deletion. The copy stays and is nobody's, and the person who
  // deleted it isn't asked whether to keep it.
  if (pass.user && last?.unasked) {
    storing(() => writeServerRecord(id, undefined));
    rememberOwner(id);
    noteAsked(pass.user, [id]);
    return;
  }
  // delete-local: nothing was changed here since it was in step, and the server deleted it. Not
  // while it's open: it goes once the user has moved on (an edit before then revives it instead).
  if (ProjectState.current?.id === id) return;
  if (stillSame(local)) deleteProjects([id], false);
}

// Sends a project over the revision it's based on. The record keeps the hash of what was sent, so
// a change made while it was on its way is still a change.
async function putLocal(pass: Pass, local: Local, baseRevision: number, depth: number): Promise<void> {
  let result;
  try {
    result = await pass.backend.put(local.id, sentName(local.name), local.json, baseRevision);
  } catch (err) {
    if (pass.user && err instanceof ServerError && err.code === "id-taken" && depth < MAX_CONFLICT_RETRIES) return takeNewId(pass, local, depth);
    throw err;
  }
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
  if (!getStoredProject(local.id)) noteServerDeletion(local.id, result.revision, pass.user);
  else writeServerRecord(local.id, inStepAs(pass, local.id, result.revision, local.hash));
}

// The server says the id is somebody else's: this browser's copy takes a new one, with all that's
// kept beside it, and is sent under that. The old id isn't a deletion to tell the server of.
async function takeNewId(pass: Pass, local: Local, depth: number): Promise<void> {
  pass.flush();
  pass.check();
  const id = storing(() => moveStoredProject(local.id, inStepAs(pass, local.id, 0, "")));
  hashes.delete(local.id);
  if (ProjectState.current?.id === local.id) pass.openMoved(local.id, id);
  announceProjects({moved: {from: local.id, to: id}});
  return syncProject(pass, id, undefined, depth + 1);
}

// The server's newer version goes over this one, which hasn't changed since they were in step.
async function pull(pass: Pass, local: Local): Promise<void> {
  const head = await pass.backend.get(local.id);
  if (head.kind !== "live") return;
  const json = JSON.stringify(head.project);
  const hash = await projectHash(head.name, json);
  pass.check();
  // What's on the board now counts as stored, so an edit made while this was on its way isn't lost.
  pass.flush();
  if (!stillSame(local)) return;
  storing(() => writeProjectFromServer(local.id, head.name, json, inStepAs(pass, local.id, head.revision, hash)));
  if (ProjectState.current?.id === local.id) pass.reloadOpen();
}

// A project only the server has comes in as a project of its own, with its id, not opened.
async function importProject(pass: Pass, id: string): Promise<void> {
  const head = await pass.backend.get(id);
  // Deleted here since the list was fetched: not brought back.
  if (head.kind !== "live" || getStoredProject(id) || deletedHere(pass, id)) return;
  // A blank project from before blank ones were left out: not brought in either.
  if (isBlankProject(head.project, head.name)) {
    blankOnServer.set(id, head.revision);
    return;
  }
  const json = JSON.stringify(head.project);
  const hash = await projectHash(head.name, json);
  pass.check();
  if (getStoredProject(id) || deletedHere(pass, id)) return;
  // It keeps the time the server has for it, so the projects stay in the order they were last edited.
  storing(() => writeProjectFromServer(id, head.name, json, inStepAs(pass, id, head.revision, hash), head.updatedAt));
  // A note nobody owns, left from before accounts, mustn't delete it once they're switched off.
  if (pendingServerDeletions().some(note => note.id === id && note.user === undefined)) forgetServerDeletion(id);
}

// Whether the project was deleted here and the server hasn't heard yet.
function deletedHere(pass: Pass, id: string): boolean {
  return pendingServerDeletions().some(note => note.id === id && (!pass.user || note.user === pass.user));
}

// Changed here and on the server: the server's version becomes a new project here (which goes to the
// server as one of its own), and this one goes over the server's.
async function keepBoth(pass: Pass, local: Local, depth: number): Promise<void> {
  const {id} = local;
  const head = await pass.backend.get(id);
  if (head.kind !== "live") return syncProject(pass, id, entryOf(id, head), depth + 1);
  const json = JSON.stringify(head.project);
  const hash = await projectHash(head.name, json);
  pass.check();
  if (hash === local.hash) {
    // The same both sides: a send whose answer never came.
    if (stillSame(local)) writeServerRecord(id, inStepAs(pass, id, head.revision, hash));
    return;
  }
  pass.flush();
  if (!stillSame(local)) return;
  // A blank head (nothing to keep) is simply written over.
  const copy = isBlankProject(head.project, head.name) ? undefined : unusedProjectName(`${head.name} (server copy)`);
  const made = copy === undefined ? undefined : storing(() => createStoredProject(copy, json));
  if (copy !== undefined) pass.keptBoth.push({project: local.name, copy});
  // This one is now based on the server's head, and still changed: if sending it fails here, the
  // next sync only sends it, rather than making another copy. No hash, as nothing stored here is
  // what that revision holds.
  writeServerRecord(id, inStepAs(pass, id, head.revision, ""));
  await putLocal(pass, local, head.revision, depth);
  if (made) await syncProject(pass, made.id, undefined);
}

// What the server hears of projects deleted here: a project it has changed since is kept (it comes
// back as a project here, from the server), and one it no longer has is nothing to do. Only those
// two answers, or the deletion made, are the end of a note: refused otherwise, it waits.
async function sendDeletions(pass: Pass): Promise<void> {
  for (const {id, revision, user} of pendingServerDeletions()) {
    if (pass.user && user !== pass.user) continue;
    try {
      await pass.backend.remove(id, revision);
    } catch (err) {
      if (!(err instanceof ServerError) || err.status < 400 || err.status >= 500 || isAccountRefusal(err)) throw err;
      console.error(`The server wouldn't delete "${id}".`, err);
      continue;
    }
    forgetServerDeletion(id);
  }
}

// One project's trouble the server answers with a refusal (too big, not accepted), or that this
// browser can't store it, never holds up the others; the server being down does.
async function guarded(pass: Pass, id: string, project: string, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (err) {
    if (err instanceof StorageRefusal || isStorageFull(err)) {
      console.error(`"${project}" couldn't be stored here.`, err);
      pass.refused.push({project, message: err instanceof StorageRefusal ? err.message : BROWSER_FULL, here: true});
      return;
    }
    if (!(err instanceof ServerError) || err.status < 400 || err.status >= 500 || isAccountRefusal(err)) throw err;
    console.error(`The server wouldn't take "${project}".`, err);
    pass.refused.push({project, message: err.message});
    pass.unsent.add(id);
  }
}

// The server lists a project here as this account's, one from before it had accounts. Only one that
// is just as the server has it is theirs with nothing to ask: changes made here since may be somebody
// else's work. It's marked, as whoever's browser this is hasn't said so.
function adoptListed(pass: Pass, local: Local, entry: ServerEntry) {
  const record = readServerRecord(local.id);
  if (!pass.user || !record || record.user !== undefined || !serverHolds(local, record, entry)) return;
  const {revision, hash} = record;
  storing(() => writeServerRecord(local.id, {revision, hash, user: pass.user, unasked: true}));
}

// Which projects the server has in their latest version, for the Projects dialog.
async function markInStep(unsent: Set<string>): Promise<void> {
  const inStep = new Set<string>();
  const blank = new Set<string>();
  const user = accountUser();
  for (const project of listStoredProjects()) {
    try {
      const local = await readLocal(project.id);
      const record = readServerRecord(project.id);
      if (local?.blank) blank.add(project.id);
      else if (local && local.hash === record?.hash && !record.adopted && !unsent.has(project.id) && (!user || record.user === user)) {
        inStep.add(project.id);
      }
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
  const keptBoth: PassResult["keptBoth"] = [];
  const refused: PassResult["refused"] = [];
  // Who it's for is noted now. Signed out of a server with accounts, nothing is anybody's to send.
  const user = accountUser();
  if (accountsSeen() && user === undefined) return {outcome: "ok", stopped: false, keptBoth, refused};
  const stamp = sessionStamp();
  const check = () => {
    if (sessionStamp() !== stamp) throw new AccountChanged();
  };
  const pass: Pass = {
    backend: watched(backend, check), user, check, keptBoth, refused, unsent: new Set(),
    flush: hooks.flush ?? saveNow, reloadOpen: hooks.reloadOpen ?? reloadOpenProject, openMoved: hooks.openMoved ?? followMovedProject,
  };
  // What's on the board now is in storage, so it counts as changed.
  pass.flush();
  let stopped: Pick<PassResult, "outcome" | "problem" | "account"> | undefined;
  try {
    await sendDeletions(pass);
    const remote = new Map((await pass.backend.list()).map(entry => [entry.id, entry]));
    for (const project of listStoredProjects()) {
      const entry = remote.get(project.id);
      remote.delete(project.id);
      await guarded(pass, project.id, project.name, () => syncProject(pass, project.id, entry));
    }
    for (const entry of remote.values()) {
      if (!entry.deleted) await guarded(pass, entry.id, entry.name, () => syncProject(pass, entry.id, entry));
    }
  } catch (err) {
    const unreachable = err instanceof ServerError && err.status === 0;
    console.error("Couldn't sync with the server.", err);
    stopped = {
      outcome: unreachable ? "offline" : "error", problem: err instanceof Error ? err.message : String(err),
      ...(err instanceof AccountChanged || isAccountRefusal(err) ? {account: true} : {}),
    };
  }
  await markInStep(pass.unsent);
  const why = refusalText(refused);
  return {
    outcome: stopped?.outcome ?? (why ? "error" : "ok"),
    stopped: !!stopped,
    keptBoth,
    refused,
    ...(stopped?.problem ?? why ? {problem: stopped?.problem ?? why} : {}),
    ...(stopped?.account ? {account: true} : {}),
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
// A round is asking who is signed in, and syncs for the answer itself.
let asking = false;

// Asks for a sync, which runs at once unless one already is (then once more after it) or the server
// has been failing and it's too soon to try again (unless `force`: the tab coming into view, the
// network coming back, the user asking). Resolves when the sync it's part of is done.
export function requestSync(force = false): Promise<void> {
  if (!SERVER_SYNC) return Promise.resolve();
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
      await round();
    } while (again && failures === 0);
  })().finally(() => {
    current = undefined;
  });
  return current;
}

export function syncNow(): Promise<void> {
  return requestSync(true);
}

// Whether the server has said who this tab would sync as, and it still holds: another tab may have
// signed in or out since.
function accountSettled(): boolean {
  const {status, user} = ServerAccountState;
  if (status === "off") return true;
  if (status === "signed-in") return user?.id === accountUser();
  return status === "signed-out" && accountUser() === undefined;
}

async function askWhoIsSignedIn(): Promise<boolean> {
  asking = true;
  try {
    return await checkAccount();
  } finally {
    asking = false;
  }
}

// One sync, once the server has said who it's for: nothing under /projects is asked before that.
async function round(): Promise<void> {
  if (!accountSettled() && !await askWhoIsSignedIn()) {
    return finish({outcome: "offline", stopped: true, keptBoth: [], refused: [], problem: "The server couldn't be reached."});
  }
  if (!accountSettled() || ServerAccountState.status === "signed-out") {
    failures = 0;
    retryAt = 0;
    return show("off");
  }
  const stamp = sessionStamp();
  ServerSyncState.status = "syncing";
  notifyEditorChanged();
  // Who it's for is read inside the lock: it may change while waiting for it.
  const result = await withSyncLock(() => syncPass(serverBackend(accountUser()) as ServerBackend));
  // Stopped over who it was for: ask again, and go on as whoever that is now. The same answer and
  // still refused is a failure like any other, tried again later.
  if (result.account && await askWhoIsSignedIn() && sessionStamp() !== stamp) {
    again = true;
    return;
  }
  finish(result);
  if (!result.stopped) askWhichToKeep();
}

// Runs `work` while no tab of this browser is syncing.
export function withSyncLock<T>(work: () => Promise<T>): Promise<T> {
  const locks = globalThis.navigator?.locks;
  // The lock resolves with what the work does.
  return locks ? locks.request(LOCK, work) as Promise<T> : work();
}

// The chip: how the sync stands. With accounts and nobody signed in there's none for a guest, but it
// says "signed out" once a session has ended by itself, or where projects here have been on the
// server and their changes no longer reach it.
function show(status: ServerSyncStatus) {
  if (accountsSeen() && accountUser() === undefined) {
    ServerSyncState.status = readSession()?.ended || anyWasOnServer() ? "signed-out" : "off";
    ServerSyncState.problem = undefined;
  } else ServerSyncState.status = status;
  notifyEditorChanged();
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
  show(result.outcome !== "ok" ? result.outcome : waiting ? "syncing" : ServerSyncState.keptBoth.length ? "conflict-kept" : "idle");
}

let shownFor: string | undefined;

// Somebody signed in or out, here or in another tab, or the server said who is: what was shown was
// about before.
function accountChanged() {
  const {status, user} = ServerAccountState;
  const now = `${sessionStamp()}\n${status}\n${user?.id}`;
  if (now === shownFor) return;
  shownFor = now;
  ServerSyncState.inStep = new Set();
  ServerSyncState.keptBoth = [];
  ServerSyncState.problem = undefined;
  failures = 0;
  retryAt = 0;
  show("syncing");
  if (!asking && accountSettled()) void syncNow();
}

// Projects that are nobody's, said to be kept in the account of `user`, who the question named.
export function keepProjectsInAccount(ids: string[], user = ServerAccountState.user?.id) {
  const failed = keepInAccount(ids, user);
  if (!failed) {
    tellWhenFree("Not kept in your account", "Somebody else has signed in on this browser meanwhile.");
    return;
  }
  if (failed.length) {
    tellWhenFree("Not kept in your account",
      `This browser couldn't note it for ${failed.map(name => `"${name}"`).join(", ")}: its storage may be full. Use Save Project to File to keep a copy.`);
  }
  notifyEditorChanged();
  void syncNow();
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

// The tab is in view again, or the network back. Where there may be accounts, who is signed in is
// asked first: another tab or another browser may have changed it.
async function resume(): Promise<void> {
  if (ServerAccountState.status !== "off") await askWhoIsSignedIn();
  await syncNow();
}

// From startEditor(), once the last project is open: syncs now and from then on, when the editor
// has a server at all.
export function startServerSync() {
  if (!SERVER_SYNC) return;
  onAccountChange(accountChanged);
  onStoredProjectsChanged(changedHere);
  startServerAccount();
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") void resume();
  });
  window.addEventListener("online", () => void resume());
  window.setInterval(() => {
    if (document.visibilityState === "visible") void requestSync();
  }, REFRESH_EVERY_MS);
  void syncNow();
}
