import {ServerSyncState} from "../../state/ServerSyncState";
import {ProjectState} from "../../state/ProjectState";
import {askConfirm, tell} from "../ask-dialog";
import {deleteProjects, saveNow} from "../project/current-project";
import {announceProjects, getStoredProject, listStoredProjects, readServerRecord, readStoredProjectFile} from "../project/project-store";
import {leaveAccount} from "./server-account";
import {signOutRequest} from "./server-account-api";
import {isAccountRefusal, ServerBackend, ServerEntry, ServerError, serverBackend} from "./server-api";
import {projectHash} from "./server-hash";
import {isBlankStored, isUntouchedStored, ownerOf} from "./server-ownership";
import {serverHolds} from "./server-reconcile";
import {readSession} from "./server-session";
import {syncNow, withSyncLock} from "./server-sync";

// Signing out of the editor's own server: what's unsent is sent first, then the account's projects
// can be taken out of this browser. One only goes when the server has just sent it back with the very
// name and content stored here (or nothing was ever done with it); any other stays, and is named. One
// taken into the account unasked stays too, unless they say otherwise, and goes back to being
// nobody's (leaveAccount()). Taking projects out never deletes them on the server.

const UNSAVED = "This browser couldn't save the open project, so you're still signed in. Use Save Project to File to keep a copy, then try again.";

// A copy that may go, as it was when that was settled.
interface Leaving {
  id: string;
  name: string;
  json: string;
}

// The account's projects stored here, each with whether its stored name and content are what was
// last in step.
async function theirProjects(user: string): Promise<(Leaving & {hash: string})[]> {
  const theirs: (Leaving & {hash: string})[] = [];
  for (const {id, name} of listStoredProjects()) {
    const json = readStoredProjectFile(id);
    if (ownerOf(id) !== user || json === null) continue;
    try {
      theirs.push({id, name, json, hash: await projectHash(name, json)});
    } catch {
      // Not a project file: it stays.
    }
  }
  return theirs;
}

// Whether the server, asked for the project now, sends back what's stored here. Its list alone only
// says which revision it has, and a restored database can reach the same one with other content.
async function sendsBack(backend: ServerBackend, id: string, hash: string): Promise<boolean> {
  try {
    const head = await backend.get(id);
    return head.kind === "live" && await projectHash(head.name, JSON.stringify(head.project)) === hash;
  } catch (err) {
    // Refused for who is asking, not for this project: that's for the sign-out to hear.
    if (isAccountRefusal(err)) throw err;
    console.error(`Couldn't ask the server for "${id}".`, err);
    return false;
  }
}

// `listed`: the account's projects on the server, asked for just now. `unaskedToo`: they chose to
// take out those taken into the account without asking.
async function removable(backend: ServerBackend, user: string, listed: Map<string, ServerEntry>, unaskedToo: boolean): Promise<Leaving[]> {
  const leaving: Leaving[] = [];
  for (const project of await theirProjects(user)) {
    const record = readServerRecord(project.id);
    if (record?.unasked && !unaskedToo) continue;
    if (!isUntouchedStored(project.id)) {
      if (record?.adopted || !serverHolds(project, record, listed.get(project.id))) continue;
      if (!await sendsBack(backend, project.id, project.hash)) continue;
    }
    leaving.push(project);
  }
  return leaving;
}

const stillAs = ({id, name, json}: Leaving) => readStoredProjectFile(id) === json && getStoredProject(id)?.name === name;

// Takes them out of this browser only: no deletion is noted for the server.
function takeOut(ids: string[], owner: string) {
  if (!ids.length) return;
  deleteProjects(ids, false);
  announceProjects({removed: ids, owner});
}

const quoted = (ids: string[]) => ids.map(id => `"${getStoredProject(id)?.name}"`).join(", ");

// `before`: those of `ids` that were in the browser before the account and weren't chosen to go.
// `unchecked`: the server didn't say what it has.
function tellKept(ids: string[], before: string[], unchecked: boolean) {
  if (!ids.length) return;
  const others = ids.filter(id => !before.includes(id));
  const why: string[] = [];
  if (before.length) why.push(`${quoted(before)} ${before.length === 1 ? "was" : "were"} in this browser before your account.`);
  if (others.length) {
    const one = others.length === 1;
    why.push(unchecked ? "The server couldn't say what it has, so nothing was taken out."
      : `The server doesn't have ${quoted(others)} as ${one ? "it is" : "they are"} here. Sign in again to send changes.${
        others.some(isBlankStored) ? " A project with nothing on it and the default name isn't sent until it has something or a name of its own." : ""}`);
  }
  void tell(ids.length === 1 ? `${quoted(ids)} stays in this browser` : `${ids.length} projects stay in this browser`, why.join(" "));
}

function refuse(title: string, message: string): false {
  void tell(title, message);
  return false;
}

// `everywhere`: every browser the account is signed in on. Resolves with whether it signed out.
export async function signOutOfServer(everywhere = false): Promise<boolean> {
  const user = readSession()?.user.id;
  if (user === undefined) return false;
  const unreachable = () => refuse("Couldn't sign out", "The server can't be reached, so you're still signed in. Try again once it is.");
  const someoneElse = () => refuse("Not signed out", "Somebody else has signed in on this browser meanwhile.");
  if (!saveNow()) return refuse("Not signed out", UNSAVED);
  await syncNow();
  if (ServerSyncState.status === "offline") return unreachable();
  const theirs = listStoredProjects().filter(({id}) => ownerOf(id) === user && !isBlankStored(id));
  const unasked = theirs.filter(({id}) => readServerRecord(id)?.unasked).map(({id}) => id);
  let unaskedToo = false;
  // Empty ones just go.
  const remove = !theirs.length || await askConfirm("Take your projects out of this browser?",
    "They stay in your account. Take them out if other people use this browser.", "Take them out", false, "Keep them here",
    unasked.length ? {
      label: `Also ${quoted(unasked)}, which ${unasked.length === 1 ? "was" : "were"} in this browser before your account`,
      checked: false,
      onChange: checked => {
        unaskedToo = checked;
      },
    } : undefined);
  // No sync runs meanwhile, in any tab.
  return withSyncLock(async () => {
    // The question may have been open a long while.
    if (readSession()?.user.id !== user) return someoneElse();
    if (!saveNow()) return refuse("Not signed out", UNSAVED);
    const backend = serverBackend(user) as ServerBackend;
    let candidates: Leaving[] = [];
    let unchecked = false;
    try {
      const listed = new Map((await backend.list()).map(entry => [entry.id, entry]));
      if (remove) candidates = await removable(backend, user, listed, unaskedToo);
    } catch (err) {
      if (err instanceof ServerError && err.code === "other-user") return someoneElse();
      // Signing out goes on; without what the server has nothing is removed.
      console.error("Couldn't ask the server what it has.", err);
      unchecked = true;
    }
    if (readSession()?.user.id !== user) return someoneElse();
    try {
      await signOutRequest(everywhere);
    } catch (err) {
      console.error(err);
      return unreachable();
    }
    // From here until they're out nothing is waited for, so what's compared is what's removed.
    const stored = saveNow();
    // Read before they leave: that gives back those taken into the account unasked.
    const owned = listStoredProjects().filter(({id}) => ownerOf(id) === user).map(({id}) => id);
    // First, so that the project opened in place of one taken out isn't made theirs.
    leaveAccount();
    const gone = candidates.filter(leaving => (stored || leaving.id !== ProjectState.current?.id) && stillAs(leaving)).map(({id}) => id);
    takeOut(gone, user);
    const kept = owned.filter(id => !gone.includes(id));
    const before = unaskedToo ? [] : kept.filter(id => unasked.includes(id));
    if (remove) tellKept(kept, before, unchecked);
    return true;
  });
}
