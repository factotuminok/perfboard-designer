// Projects kept in this browser's localStorage. Each has keys of its own, so tabs working on
// different projects never write the same key:
//   project:<id>        its project file, as Save Project to File would write it
//   project-meta:<id>   {name, updatedAt}
//   project-links:<id>  the short links made for it, newest first (only once there are some)
//   project-sync:<id>   for a project kept in an account too (account/account-sync.ts): which
//                       account, the revision it last had from there, and whether it's changed since
//   project-deleted:<id> a project of an account deleted here, until the account hears of it
//   project-server:<id>  for a project kept on the self-hosted server (server/server-sync.ts): the
//                       revision and content hash it last had in step with the server, and where the
//                       server has accounts, whose it is
//   project-server-deleted:<id>  a project of the server deleted here, until the server hears of it
//   project-build:<id>  build mode's progress on it (build-mode.ts): whether it's on, the step
//                       showing and what's been ticked off (only once it's been built a bit)
//   project-see-through:<id>  the parts shown see-through (see-through.ts), by instanceId (only
//                       while some are)
//   project-mode:<id>   "preview" while it's in Preview (project-mode.ts); absent, it's in Edit
//   project-simulation:<id>  what's set of its circuit in Simulate mode (simulation/): supplies' voltages,
//                       switches' and knobs' places, what the scope is on (only once something is)
//   project-post:<id>   the build published from it (build-posts/build-posts.ts): which one, the board it
//                       has, and what's been written for it and not sent yet
// "current-project" holds the id of the project open last, to reopen on the next visit.
// "project-notice" tells other tabs of a project given a new id or taken out (announceProjects()).
// Storage only, no editor state. Writes throw when storage is turned off or full.

import {moveDraft, writeDraft} from "../build-posts/draft-store";
import {accountsSeen, newProjectOwner, readSession} from "../server/server-session";
import type {ProjectMode} from "../../state/ModeState";
import {STORED_ID} from "../../project-file/share-link";
import type {SimulationRecord} from "../simulation/simulation-state";

export interface StoredProject {
  id: string;
  name: string;
  // When its file was last written, in ms since the epoch.
  updatedAt: number;
}

const DATA_PREFIX = "project:";
const META_PREFIX = "project-meta:";
const LINKS_PREFIX = "project-links:";
const SYNC_PREFIX = "project-sync:";
const DELETED_PREFIX = "project-deleted:";
const SERVER_PREFIX = "project-server:";
const SERVER_DELETED_PREFIX = "project-server-deleted:";
const BUILD_PREFIX = "project-build:";
const SEE_THROUGH_PREFIX = "project-see-through:";
const MODE_PREFIX = "project-mode:";
const SIMULATION_PREFIX = "project-simulation:";
const POST_PREFIX = "project-post:";
const LAST_OPEN_KEY = "current-project";
export const NOTICE_KEY = "project-notice";
// Every key a stored project may have beside it, for giving it a new id.
const PROJECT_PREFIXES = [DATA_PREFIX, META_PREFIX, LINKS_PREFIX, SYNC_PREFIX, SERVER_PREFIX, BUILD_PREFIX,
  SEE_THROUGH_PREFIX, MODE_PREFIX, SIMULATION_PREFIX, POST_PREFIX];
// Where the one board was kept before there were projects.
const LEGACY_SAVE_KEY = "save";

// A short link made for a project (short-links.ts). Kept beside the project rather than in its file,
// as they're this browser's notes on it: a share link or a saved file shouldn't pass them on.
export interface SavedShortLink {
  // The stored project's id, which the link names.
  id: string;
  // The project's name the link opens it as.
  name?: string;
  // When it was made, in ms since the epoch.
  madeAt: number;
  // A fingerprint of the board it's a copy of (boardFingerprint), to tell when that board has changed.
  board: string;
}

function readMeta(id: string): StoredProject | undefined {
  const raw = localStorage.getItem(META_PREFIX + id);
  if (raw === null) return undefined;
  try {
    const meta = JSON.parse(raw);
    if (typeof meta?.name !== "string") return undefined;
    return {id, name: meta.name, updatedAt: typeof meta.updatedAt === "number" ? meta.updatedAt : 0};
  } catch {
    return undefined;
  }
}

function writeMeta({id, name, updatedAt}: StoredProject) {
  localStorage.setItem(META_PREFIX + id, JSON.stringify({name, updatedAt}));
}

export function getStoredProject(id: string): StoredProject | undefined {
  return readMeta(id);
}

// Most recently edited first. Empty when storage is turned off.
export function listStoredProjects(): StoredProject[] {
  const projects: StoredProject[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      const meta = key?.startsWith(META_PREFIX) ? readMeta(key.slice(META_PREFIX.length)) : undefined;
      if (meta) projects.push(meta);
    }
  } catch (e) {
    console.error("Can't list the projects in local storage.", e);
  }
  return projects.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function readStoredProjectFile(id: string): string | null {
  return localStorage.getItem(DATA_PREFIX + id);
}

// Writes a project's file and marks it edited now. Keeps the stored name, which another tab may
// have changed; `name` is only for a project deleted in another tab meanwhile, which comes back.
export function writeStoredProjectFile(id: string, json: string, name: string) {
  const meta = readMeta(id);
  localStorage.setItem(DATA_PREFIX + id, json);
  writeMeta({id, name: meta?.name ?? name, updatedAt: Date.now()});
  if (meta) {
    rememberOwner(id);
  } else {
    // Removed meanwhile (in another tab, or by a sync), it comes back as whose it was, nobody's too.
    const owner = owners.get(id);
    if (owner === undefined) stampNew(id);
    else if (owner !== null) writeServerRecord(id, {revision: 0, hash: "", user: owner});
  }
  markChanged(id);
}

// Whose each project was when this tab last saw it, null for nobody's, for one removed under it.
const owners = new Map<string, string | null>();

// `user`: whose it is, where that's known from elsewhere than its record.
export function rememberOwner(id: string, user = readServerRecord(id)?.user) {
  owners.set(id, user ?? null);
}

// A project made while signed in to the editor's own server is theirs from the start.
function stampNew(id: string) {
  const owner = newProjectOwner();
  if (owner) writeServerRecord(id, {revision: 0, hash: "", ...owner});
  else owners.set(id, null);
}

export function createStoredProject(name: string, json: string, restoredId?: string): StoredProject {
  // A restored build keeps its original ID so it stays linked across devices. Never replace a file or a pending sync.
  if (restoredId && (!/^[a-z0-9]{4,40}$/.test(restoredId) ||
    [DATA_PREFIX, META_PREFIX, SYNC_PREFIX, DELETED_PREFIX].some(prefix => localStorage.getItem(prefix + restoredId) !== null))) {
    throw new Error("This project already exists or is still syncing. Try opening it again.");
  }
  const project = {id: restoredId || newProjectId(), name, updatedAt: Date.now()};
  try {
    localStorage.setItem(DATA_PREFIX + project.id, json);
    writeMeta(project);
    stampNew(project.id);
  } catch (e) {
    localStorage.removeItem(DATA_PREFIX + project.id);
    localStorage.removeItem(META_PREFIX + project.id);
    throw e;
  }
  // Made while signed in: kept in the account too.
  if (linkNewTo) writeSyncRecord(project.id, {account: linkNewTo, revision: 0, changed: true});
  changed(project.id);
  return project;
}

function newProjectId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

// Gives a project a new id, with everything kept beside it, for one whose id the server says is
// somebody else's: `record` is how it stands with the server under the new one. Nothing is noted as
// deleted. All or nothing: if the browser won't write it, it stays as it was.
export function moveStoredProject(from: string, record: ServerRecord): string {
  const to = newProjectId();
  const kept = PROJECT_PREFIXES.flatMap(prefix => {
    const value = localStorage.getItem(prefix + from);
    return value === null ? [] : [{prefix, value}];
  });
  // Out before in, so a full browser needn't hold the project twice.
  kept.forEach(({prefix}) => localStorage.removeItem(prefix + from));
  try {
    // A Google account's record names its copy of the old id: it doesn't go with the project.
    kept.filter(({prefix}) => prefix !== SYNC_PREFIX).forEach(({prefix, value}) => localStorage.setItem(prefix + to, value));
    writeServerRecord(to, record);
  } catch (e) {
    PROJECT_PREFIXES.forEach(prefix => localStorage.removeItem(prefix + to));
    kept.forEach(({prefix, value}) => localStorage.setItem(prefix + from, value));
    throw e;
  }
  if (kept.some(({prefix}) => prefix === POST_PREFIX)) void moveDraft("project:" + from, "project:" + to).catch(() => undefined);
  if (getLastOpenProjectId() === from) setLastOpenProjectId(to);
  changed(from);
  changed(to);
  return to;
}

// Tells other tabs, which hear of it as a `storage` event on NOTICE_KEY, what became of projects one
// of them may have open.
export interface ProjectNotice {
  moved?: {from: string; to: string};
  removed?: string[];
  // Whose the removed ones were.
  owner?: string;
}

export function announceProjects(notice: ProjectNotice) {
  try {
    // Never the same text twice, or there's no event.
    localStorage.setItem(NOTICE_KEY, JSON.stringify({...notice, at: Math.random()}));
  } catch (e) {
    console.error("Can't tell the other tabs about a project.", e);
  }
}

export function renameStoredProject(id: string, name: string) {
  const meta = readMeta(id);
  if (!meta) return;
  writeMeta({...meta, name});
  markChanged(id);
}

// `forAccount`: a project of an account or of the server deleted here, so they delete it too; false
// when it's being removed from this browser only (signing out), or they have deleted it already.
export function deleteStoredProject(id: string, forAccount = true) {
  const sync = readSyncRecord(id);
  const server = readServerRecord(id);
  localStorage.removeItem(META_PREFIX + id);
  localStorage.removeItem(DATA_PREFIX + id);
  localStorage.removeItem(LINKS_PREFIX + id);
  localStorage.removeItem(SYNC_PREFIX + id);
  localStorage.removeItem(SERVER_PREFIX + id);
  localStorage.removeItem(BUILD_PREFIX + id);
  localStorage.removeItem(SEE_THROUGH_PREFIX + id);
  localStorage.removeItem(MODE_PREFIX + id);
  localStorage.removeItem(SIMULATION_PREFIX + id);
  if (localStorage.getItem(POST_PREFIX + id)) {
    void writeDraft("project:" + id).catch(() => undefined);
    localStorage.removeItem(POST_PREFIX + id);
  }
  if (sync && forAccount && sync.revision > 0) {
    try {
      localStorage.setItem(DELETED_PREFIX + id, JSON.stringify({account: sync.account}));
    } catch (e) {
      console.error("Can't note the deletion for the account in local storage.", e);
    }
  }
  // With accounts, only its owner's deletion is one for the server. Another account's project, or
  // nobody's, is only leaving this browser, also if accounts are switched off later.
  const others = accountsSeen() && (server?.user === undefined || server.user !== readSession()?.user.id);
  if (server && forAccount && server.revision > 0 && !others) noteServerDeletion(id, server.revision, server.user);
  changed(id);
}

// The key a project's file is stored under, for telling which project a `storage` event is about.
export function storedProjectFileKey(id: string): string {
  return DATA_PREFIX + id;
}

// A project as it comes from the server: written without counting as changed here, under the id
// the server knows it by, as of `updatedAt`. All or nothing: a write the browser refuses (its
// storage full) leaves the project as it was.
export function writeProjectFromServer(id: string, name: string, json: string, record: ServerRecord, updatedAt = Date.now()) {
  const keys = [DATA_PREFIX + id, META_PREFIX + id, SERVER_PREFIX + id];
  const was = keys.map(key => localStorage.getItem(key));
  try {
    localStorage.setItem(DATA_PREFIX + id, json);
    writeMeta({id, name, updatedAt});
    writeServerRecord(id, record);
  } catch (e) {
    keys.forEach((key, i) => {
      try {
        if (was[i] === null) localStorage.removeItem(key);
        else localStorage.setItem(key, was[i]);
      } catch {
        // Putting back what was there can't need more room than it had.
      }
    });
    throw e;
  }
}

// How a project stands with the server: the revision it last had in step there, and a hash of its
// name and content then (server-hash.ts). Different from what's stored now: changed here since.
export interface ServerRecord {
  // 0, with an empty hash, for a project that is somebody's and not sent yet.
  revision: number;
  hash: string;
  // Where the server has accounts: the id of the one it belongs to.
  user?: string;
  // Said to be kept in that account, and the server not yet seen to have it: a deletion there
  // doesn't remove it, and it doesn't count as sent.
  adopted?: true;
  // Taken into the account without asking, as the server listed it as theirs: signing out leaves it
  // in the browser unless they say otherwise.
  unasked?: true;
  // Made before the server had said who was here: whose it is if that turns out to be them. Never
  // beside `user`.
  maybe?: string;
}

export function readServerRecord(id: string): ServerRecord | undefined {
  try {
    const record = JSON.parse(localStorage.getItem(SERVER_PREFIX + id) ?? "null") as Partial<ServerRecord> | null;
    if (typeof record?.revision !== "number" || typeof record.hash !== "string") return undefined;
    return {
      revision: record.revision, hash: record.hash, ...(typeof record.user === "string" ? {user: record.user} : {}),
      ...(record.adopted === true ? {adopted: true as const} : {}),
      ...(record.unasked === true ? {unasked: true as const} : {}),
      ...(typeof record.maybe === "string" ? {maybe: record.maybe} : {}),
    };
  } catch {
    return undefined;
  }
}

export function writeServerRecord(id: string, record: ServerRecord | undefined) {
  owners.set(id, record?.user ?? null);
  if (record) localStorage.setItem(SERVER_PREFIX + id, JSON.stringify(record));
  else localStorage.removeItem(SERVER_PREFIX + id);
}

// The projects deleted here that the server still has, with the revision it had them at, and whose
// they were.
export function pendingServerDeletions(): {id: string; revision: number; user?: string}[] {
  const pending: {id: string; revision: number; user?: string}[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key?.startsWith(SERVER_DELETED_PREFIX)) continue;
    try {
      const note = JSON.parse(localStorage.getItem(key) ?? "null") as {revision?: unknown; user?: unknown} | null;
      if (typeof note?.revision === "number") {
        pending.push({id: key.slice(SERVER_DELETED_PREFIX.length), revision: note.revision, ...(typeof note.user === "string" ? {user: note.user} : {})});
      }
    } catch {
      // Not one of ours.
    }
  }
  return pending;
}

// A project deleted here while it was on its way to the server: the server hears of it as of the
// revision it made.
export function noteServerDeletion(id: string, revision: number, user?: string) {
  try {
    localStorage.setItem(SERVER_DELETED_PREFIX + id, JSON.stringify({revision, user}));
  } catch (e) {
    console.error("Can't note the deletion for the server in local storage.", e);
  }
}

export function forgetServerDeletion(id: string) {
  localStorage.removeItem(SERVER_DELETED_PREFIX + id);
}

// A project as it comes from an account: written without counting as changed here.
export function writeProjectFromAccount(id: string, name: string, json: string, record: SyncRecord) {
  localStorage.setItem(DATA_PREFIX + id, json);
  writeMeta({id, name, updatedAt: Date.now()});
  writeSyncRecord(id, record);
}

// Which account a project is kept in too, and how it stands with it.
export interface SyncRecord {
  // The account's email.
  account: string;
  // The revision it last had from the account (or sent there); 0 until it's first been sent.
  revision: number;
  // Changed here since then.
  changed: boolean;
  // Its live link's key while it's shared (account-sync.ts): the link is `#live=<key>`.
  shareKey?: string;
}

export function readSyncRecord(id: string): SyncRecord | undefined {
  try {
    const record = JSON.parse(localStorage.getItem(SYNC_PREFIX + id) ?? "null") as Partial<SyncRecord> | null;
    if (typeof record?.account !== "string" || typeof record.revision !== "number") return undefined;
    return {account: record.account, revision: record.revision, changed: record.changed === true, ...(typeof record.shareKey === "string" ? {shareKey: record.shareKey} : {})};
  } catch {
    return undefined;
  }
}

export function writeSyncRecord(id: string, record: SyncRecord | undefined) {
  if (record) localStorage.setItem(SYNC_PREFIX + id, JSON.stringify(record));
  else localStorage.removeItem(SYNC_PREFIX + id);
}

// The projects deleted here that `account` still has.
export function deletedForAccount(account: string): string[] {
  const ids: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key?.startsWith(DELETED_PREFIX)) continue;
    try {
      if ((JSON.parse(localStorage.getItem(key) ?? "null") as {account?: string} | null)?.account === account) ids.push(key.slice(DELETED_PREFIX.length));
    } catch {
      // Not one of ours.
    }
  }
  return ids;
}

export function forgetDeletion(id: string) {
  localStorage.removeItem(DELETED_PREFIX + id);
}

// The account new projects are kept in too, while someone's signed in (account-sync.ts).
let linkNewTo: string | undefined;

export function linkNewProjectsTo(account: string | undefined) {
  linkNewTo = account;
}

function markChanged(id: string) {
  const record = readSyncRecord(id);
  if (record && !record.changed) writeSyncRecord(id, {...record, changed: true});
  changed(id);
}

const listeners: ((id: string) => void)[] = [];

// Called after any project is written, created, renamed or deleted, with its id, for sending
// changes on.
export function onStoredProjectsChanged(listener: (id: string) => void) {
  listeners.push(listener);
}

function changed(id: string) {
  listeners.forEach(listener => listener(id));
}

// A project's short links, newest first. Whatever can't be read as one is left out, and storage
// being turned off means none.
export function readShortLinks(projectId: string): SavedShortLink[] {
  try {
    const links: unknown = JSON.parse(localStorage.getItem(LINKS_PREFIX + projectId) ?? "[]");
    return Array.isArray(links) ? links.filter(isShortLink) : [];
  } catch (e) {
    console.error("Can't read the project's short links from local storage.", e);
    return [];
  }
}

function isShortLink(value: unknown): value is SavedShortLink {
  const link = value as Partial<SavedShortLink> | null;
  return typeof link?.id === "string" && STORED_ID.test(link.id) && typeof link.madeAt === "number" && typeof link.board === "string"
    && (link.name === undefined || typeof link.name === "string");
}

export function writeShortLinks(projectId: string, links: SavedShortLink[]) {
  if (links.length) localStorage.setItem(LINKS_PREFIX + projectId, JSON.stringify(links));
  else localStorage.removeItem(LINKS_PREFIX + projectId);
}

export function getLastOpenProjectId(): string | null {
  return localStorage.getItem(LAST_OPEN_KEY);
}

export function setLastOpenProjectId(id: string) {
  try {
    localStorage.setItem(LAST_OPEN_KEY, id);
  } catch (e) {
    console.error("Can't remember the open project in local storage.", e);
  }
}

// `base`, else `base 2`, `base 3`... whichever no stored project is called yet.
export function unusedProjectName(base: string): string {
  const taken = new Set(listStoredProjects().map(p => p.name));
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base} ${n}`)) n++;
  return `${base} ${n}`;
}

// Turns the board stored before there were projects into one, and makes it the one to open.
export function migrateLegacySave(name: string) {
  const legacy = localStorage.getItem(LEGACY_SAVE_KEY);
  if (legacy === null) return;
  const project = createStoredProject(unusedProjectName(name), legacy);
  setLastOpenProjectId(project.id);
  localStorage.removeItem(LEGACY_SAVE_KEY);
}

// How far building a project has got (build-mode.ts). Kept beside the project rather than in its
// file, as it's this browser's own: a share link or a saved file shouldn't pass on someone's ticks.
export interface BuildProgress {
  on: boolean;
  step: number;
  // What's ticked off, by buildTickKey().
  done: string[];
  showNext?: boolean;
}

export function readBuildProgress(id: string): BuildProgress | undefined {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(BUILD_PREFIX + id) ?? "null");
    if (!raw || typeof raw !== "object") return undefined;
    const {on, step, done, showNext} = raw as Partial<BuildProgress>;
    return {
      on: on === true,
      step: typeof step === "number" && Number.isInteger(step) && step >= 0 ? step : 0,
      done: Array.isArray(done) ? done.filter((key): key is string => typeof key === "string") : [],
      showNext: showNext === true,
    };
  } catch {
    return undefined;
  }
}

// Nothing ticked and build mode off: nothing worth keeping.
export function writeBuildProgress(id: string, progress: BuildProgress) {
  if (!progress.on && !progress.done.length && !progress.showNext) localStorage.removeItem(BUILD_PREFIX + id);
  else localStorage.setItem(BUILD_PREFIX + id, JSON.stringify(progress));
}

// The parts of a project shown see-through (see-through.ts), by instanceId: how someone looks at the
// board, so it's this browser's and not in the file.
export function readSeeThroughParts(id: string): string[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(SEE_THROUGH_PREFIX + id) ?? "[]");
    return Array.isArray(raw) ? raw.filter((part): part is string => typeof part === "string") : [];
  } catch {
    return [];
  }
}

export function writeSeeThroughParts(id: string, parts: string[]) {
  if (parts.length) localStorage.setItem(SEE_THROUGH_PREFIX + id, JSON.stringify(parts));
  else localStorage.removeItem(SEE_THROUGH_PREFIX + id);
}

// Whether a project is edited or only previewed in this browser: not in the file, as it's how this
// user looks at it.
export function readProjectMode(id: string): ProjectMode {
  return localStorage.getItem(MODE_PREFIX + id) === "preview" ? "preview" : "edit";
}

export function writeProjectMode(id: string, mode: ProjectMode) {
  if (mode === "preview") localStorage.setItem(MODE_PREFIX + id, mode);
  else localStorage.removeItem(MODE_PREFIX + id);
}

// What's set of a project's circuit in Simulate mode (simulation/simulate-mode.ts): not in the file, as
// the project's circuit is the same however its switches stand.
export function readSimulationRecord(id: string): SimulationRecord {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(SIMULATION_PREFIX + id) ?? "null");
    if (!raw || typeof raw !== "object") return {};
    const {settings, channels} = raw as SimulationRecord;
    return {
      ...(settings && typeof settings === "object" ? {settings} : {}),
      ...(Array.isArray(channels) ? {channels} : {}),
    };
  } catch {
    return {};
  }
}

// Nothing set: nothing worth keeping.
export function writeSimulationRecord(id: string, {settings = {}, channels = []}: SimulationRecord) {
  const some = channels.length > 0 || Object.values(settings).some(part => part && Object.keys(part).length > 0);
  if (some) localStorage.setItem(SIMULATION_PREFIX + id, JSON.stringify({settings, channels}));
  else localStorage.removeItem(SIMULATION_PREFIX + id);
}

// What this browser knows of the build published from a project (docs/build-posts.md). Kept beside the
// project rather than in its file: a shared copy of the board isn't its author's post.
export interface ProjectPost {
  remixOf?: string;
  // The post's id, once it's published.
  id?: string;
  // Fingerprint of the public snapshot and the revision it describes.
  revision?: number;
  board?: string;
  // Where its 3D picture was taken from, to take it again from there once the board has changed.
  pose?: {polar: number; azimuth: number; zoom?: number};
  // What's been written for it and not sent yet, by field (tidyPostText() reads it). Photos live in IndexedDB.
  draft?: Record<string, unknown>;
}

export function readProjectPost(id: string): ProjectPost {
  try {
    const raw = JSON.parse(localStorage.getItem(POST_PREFIX + id) ?? "null") as ProjectPost | null;
    return {
      ...(typeof raw?.revision === "number" ? {revision: raw.revision} : {}),
      ...(typeof raw?.remixOf === "string" ? {remixOf: raw.remixOf} : {}),
      ...(typeof raw?.id === "string" ? {id: raw.id} : {}), ...(typeof raw?.board === "string" ? {board: raw.board} : {}),
      ...(Number.isFinite(raw?.pose?.polar) && Number.isFinite(raw?.pose?.azimuth) ? {pose: raw?.pose} : {}),
      ...(raw?.draft && typeof raw.draft === "object" ? {draft: raw.draft} : {}),
    };
  } catch {
    return {};
  }
}

export function writeProjectPost(id: string, post: ProjectPost) {
  if (post.id || post.draft || post.remixOf) localStorage.setItem(POST_PREFIX + id, JSON.stringify(post));
  else localStorage.removeItem(POST_PREFIX + id);
}
