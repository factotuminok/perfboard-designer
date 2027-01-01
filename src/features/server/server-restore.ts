import {tell} from "../ask-dialog";
import {openProject} from "../project/current-project";
import {createStoredProject, readServerRecord, unusedProjectName} from "../project/project-store";
import {ServerRevisionEntry, serverBackend} from "./server-api";
import {SERVER_SYNC} from "./server-config";
import {syncNow} from "./server-sync";

// Going back to an earlier save of a project: the server keeps the last 50 of each. Never writes
// over anything: the chosen revision opens as a new project.

// Whether the server may have earlier versions of this project: it has one only once it's been sent.
export function hasEarlierVersions(id: string): boolean {
  return SERVER_SYNC && !!readServerRecord(id);
}

// When a revision was saved, as the list and the copy's name say it.
export function versionTime(updatedAt: number): string {
  return new Date(updatedAt).toLocaleString(undefined, {dateStyle: "medium", timeStyle: "short"});
}

// The project's revisions, newest first, after what's here is sent so the newest is this one.
// Throws if the server can't be reached.
export async function earlierVersions(id: string): Promise<ServerRevisionEntry[]> {
  if (!serverBackend) return [];
  await syncNow();
  return serverBackend.revisions(id);
}

// Opens revision `entry` of project `id` as a new project called "<its name> (<its time>)".
export async function openEarlierVersion(id: string, entry: ServerRevisionEntry): Promise<boolean> {
  try {
    const head = await serverBackend?.revision(id, entry.revision);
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
