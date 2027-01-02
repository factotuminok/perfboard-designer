import {tell} from "../ask-dialog";
import {openProject} from "../project/current-project";
import {createStoredProject, readServerRecord, unusedProjectName} from "../project/project-store";
import {ServerRevisionEntry, serverBackend} from "./server-api";
import {SERVER_SYNC} from "./server-config";
import {accountsSeen, accountUser, sessionStamp} from "./server-session";
import {syncNow} from "./server-sync";

// Going back to an earlier save of a project: the server keeps the last 50 of each. Never writes
// over anything: the chosen revision opens as a new project.

// Whether the server may have earlier versions of this project: it has one only once it's been sent.
export function hasEarlierVersions(id: string): boolean {
  const record = SERVER_SYNC ? readServerRecord(id) : undefined;
  if (!record) return false;
  // With accounts: only for one of theirs that has been sent, and while signed in.
  return !accountsSeen() || (record.revision > 0 && record.user !== undefined && record.user === accountUser());
}

// When a revision was saved, as the list and the copy's name say it.
export function versionTime(updatedAt: number): string {
  return new Date(updatedAt).toLocaleString(undefined, {dateStyle: "medium", timeStyle: "short"});
}

// The project's revisions, newest first, after what's here is sent so the newest is this one.
// Throws if the server can't be reached.
export async function earlierVersions(id: string): Promise<ServerRevisionEntry[]> {
  await syncNow();
  return await serverBackend(accountUser())?.revisions(id) ?? [];
}

// Opens revision `entry` of project `id` as a new project called "<its name> (<its time>)".
export async function openEarlierVersion(id: string, entry: ServerRevisionEntry): Promise<boolean> {
  try {
    const askedAs = sessionStamp();
    const head = await serverBackend(accountUser())?.revision(id, entry.revision);
    // The copy would be whoever's signed in now.
    if (sessionStamp() !== askedAs) {
      void tell("That version wasn't opened", "Somebody signed in or out while it was on its way.");
      return false;
    }
    if (!head) {
      void tell("That version is gone", "The server no longer has it. Older versions are dropped as new ones are saved.");
      return false;
    }
    const name = unusedProjectName(`${head.name} (${versionTime(head.updatedAt)})`);
    return openProject(createStoredProject(name, JSON.stringify(head.project)).id);
  } catch (err) {
    console.error(err);
    void tell("Couldn't get that version", "The server couldn't be reached, or wouldn't give it. Try again in a moment.");
    return false;
  }
}
