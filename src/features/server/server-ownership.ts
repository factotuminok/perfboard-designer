import {ServerSyncState} from "../../state/ServerSyncState";
import {getStoredProject, listStoredProjects, readServerRecord, readStoredProjectFile, StoredProject, writeServerRecord} from "../project/project-store";
import {isBlankProject, isDefaultName, isUntouchedProject} from "./blank-project";
import {SERVER_SYNC} from "./server-config";
import {accountsSeen, accountUser, readSession} from "./server-session";

// Whose each stored project is, where the editor's own server has accounts. A project's server
// record says (project-store.ts): one with no record, or a record without a user (from before
// accounts), is this browser's only until its owner says to keep it in their account. One made before
// the server had said who was here only says who it may be (`maybe`), until the server does.

export const ownerOf = (id: string): string | undefined => readServerRecord(id)?.user;

// Nothing in it and called by the default name: nobody's work, so anyone signing in may have it.
export function isBlankStored(id: string): boolean {
  const name = getStoredProject(id)?.name;
  const json = readStoredProjectFile(id);
  if (name === undefined || json === null || !isDefaultName(name)) return false;
  try {
    return isBlankProject(JSON.parse(json), name);
  } catch {
    return false;
  }
}

// Makes it `user`'s. An old record's revision and hash stay, so a project the server already has
// isn't sent again as another. `adopted`: kept in the account by choice, so nothing the server says
// of it may remove it before it's been seen there (server-reconcile.ts).
export function give(id: string, user: string, adopted = false) {
  const record = readServerRecord(id);
  writeServerRecord(id, {revision: record?.revision ?? 0, hash: record?.hash ?? "", user, ...(adopted ? {adopted: true as const} : {})});
}

// The server has said who is here (nobody: undefined): each project waiting for that is theirs if
// it may be, and otherwise nobody's.
export function settleMaybes(user: string | undefined) {
  for (const {id} of listStoredProjects()) {
    const record = readServerRecord(id);
    if (record?.maybe === undefined) continue;
    const {maybe, ...rest} = record;
    try {
      writeServerRecord(id, maybe === user ? {...rest, user} : rest.revision > 0 ? rest : undefined);
    } catch (e) {
      console.error("Can't note whose the project is in local storage.", e);
    }
  }
}

// `user` is who is here now, nobody being undefined. What was taken into an account without asking
// is only that account's while its person is here: for anybody else it goes back to being nobody's,
// to be asked about.
export function releaseUnasked(user: string | undefined) {
  for (const {id} of listStoredProjects()) {
    const record = readServerRecord(id);
    if (!record?.unasked || record.user === user) continue;
    try {
      writeServerRecord(id, {revision: record.revision, hash: record.hash});
    } catch (e) {
      console.error("Can't note whose the project is in local storage.", e);
    }
  }
}

// The projects that are nobody's and have something in them.
export function guestProjects(): StoredProject[] {
  return listStoredProjects().filter(project => ownerOf(project.id) === undefined && !isBlankStored(project.id));
}

// `user`: the account whoever said so was shown. Undefined when that isn't who is signed in now, and
// nothing is done; otherwise the names of those the browser wouldn't note.
export function keepInAccount(ids: string[], user: string | undefined): string[] | undefined {
  if (user === undefined || user !== accountUser()) return undefined;
  const failed: string[] = [];
  for (const id of ids) {
    const project = getStoredProject(id);
    if (!project || ownerOf(id) !== undefined) continue;
    try {
      give(id, user, true);
    } catch (e) {
      console.error("Can't note whose the project is in local storage.", e);
      failed.push(project.name);
    }
  }
  return failed;
}

// Whether nothing was ever done with it, so that it can go with nothing lost.
export function isUntouchedStored(id: string): boolean {
  const name = getStoredProject(id)?.name;
  const json = readStoredProjectFile(id);
  if (name === undefined || json === null) return false;
  try {
    return isUntouchedProject(JSON.parse(json), name);
  } catch {
    return false;
  }
}

// On signing in, the empty project a fresh browser opens with becomes theirs, so that what's then
// drawn in it is saved. Also one made for somebody else, never sent and never touched.
export function claimBlankProjects(user: string) {
  for (const {id} of listStoredProjects()) {
    const record = readServerRecord(id);
    if (record?.user === user) continue;
    if (record?.user === undefined ? !isBlankStored(id) : record.revision > 0 || !isUntouchedStored(id)) continue;
    try {
      give(id, user);
    } catch (e) {
      console.error("Can't note whose the project is in local storage.", e);
    }
  }
}

const askedKey = (user: string) => `server-asked:${user}`;

// The projects `user` has been asked about keeping.
function askedAbout(user: string): Set<string> {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(askedKey(user)) ?? "[]");
    return new Set(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : []);
  } catch {
    return new Set();
  }
}

// This browser's own projects that `user` hasn't been asked about yet.
export function projectsToAsk(user: string): StoredProject[] {
  const asked = askedAbout(user);
  return guestProjects().filter(project => !asked.has(project.id));
}

export function noteAsked(user: string, ids: string[]) {
  try {
    localStorage.setItem(askedKey(user), JSON.stringify([...new Set([...askedAbout(user), ...ids])]));
  } catch (e) {
    console.error("Can't remember the question was asked in local storage.", e);
  }
}

// How a project stands with the server, for its card and the chip beside the open one's name.
// "none": nothing to say. "browser-only": nobody's, and signed in. "other-account": somebody else's.
// "signed-out": an account's, with nobody signed in.
export type ServerStanding = "none" | "saved" | "not-sent" | "browser-only" | "other-account" | "signed-out";

export function serverStanding(id: string): ServerStanding {
  if (!SERVER_SYNC || ServerSyncState.blank.has(id)) return "none";
  const synced = ServerSyncState.inStep.has(id) ? "saved" : "not-sent";
  if (!accountsSeen()) return synced;
  const record = readServerRecord(id);
  const owner = record?.user ?? record?.maybe;
  const user = accountUser();
  // With nobody signed in, only a project that is an account's or has been on the server has news.
  if (user === undefined) return owner !== undefined || (record?.revision ?? 0) > 0 ? "signed-out" : "none";
  if (owner === user) return synced;
  return owner === undefined ? "browser-only" : "other-account";
}

// What deleting a project here does beyond this browser: "account" takes it out of their account
// too, "browser" leaves what the server has alone, and undefined is a project only this browser has.
export function deletionReach(id: string): "account" | "browser" | undefined {
  if (!accountsSeen()) return undefined;
  const record = readServerRecord(id);
  if (record?.user !== undefined && record.user === readSession()?.user.id) return "account";
  return record?.user !== undefined || (record?.revision ?? 0) > 0 ? "browser" : undefined;
}

// Whether any project here was ever sent to the server: signed out, its changes no longer are.
export const anyWasOnServer = (): boolean => listStoredProjects().some(({id}) => (readServerRecord(id)?.revision ?? 0) > 0);
