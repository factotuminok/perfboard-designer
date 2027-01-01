import {ServerSyncState, ServerSyncStatus} from "../../state/ServerSyncState";
import {ProjectState} from "../../state/ProjectState";
import {SERVER_SYNC} from "../../features/server/server-config";
import {dismissKeptBoth, syncNow} from "../../features/server/server-sync";
import {serverStanding} from "../../features/server/server-ownership";
import {openDialog} from "../dialogs/dialog-store";
import {useEditor} from "../hooks/use-editor";
import {openProjectsDialog} from "../dialogs/ProjectsDialog";
import {cx} from "../lib/class-names";

// Next to the project's name, where the editor has a server: whether the project's changes have
// reached it. An offline or failed server is no trouble, the project is saved here either way, so
// the words say that; clicking then tries again. After a conflict it says both versions were kept,
// until the projects have been looked at. With accounts, a guest has no chip; a session that ended
// by itself, or projects here that have been on the server, say "signed out" and clicking signs in;
// and an open project that isn't in the signed-in account says it's in this browser only.

const LABELS: Record<Exclude<ServerSyncStatus, "off"> | "local", string> = {
  local: "This browser only",
  "signed-out": "Signed out: saved here",
  idle: "Saved to server",
  syncing: "Saving...",
  offline: "Offline: saved here",
  error: "Server problem: saved here",
  "conflict-kept": "Kept both versions",
};

export function ServerSyncChip() {
  const status = useEditor(() => ServerSyncState.status);
  const problem = useEditor(() => ServerSyncState.problem);
  const kept = useEditor(() => ServerSyncState.keptBoth.join(", "));
  const local = useEditor(() => {
    const standing = ProjectState.current && serverStanding(ProjectState.current.id);
    return standing === "browser-only" || standing === "other-account";
  });
  if (!SERVER_SYNC || status === "off") return null;
  // Being in step says nothing of a project that isn't the account's.
  const shown = local && (status === "idle" || status === "syncing") ? "local" : status;

  const title = shown === "local" ? "This project isn't in your account, so it isn't saved to the server. Click to see your projects."
    : status === "signed-out" ? "You aren't signed in, so changes are saved in this browser only. Click to sign in."
    : status === "idle" ? "Every change is saved on the server too. Click to see all projects."
    : status === "syncing" ? "Sending changes to the server..."
      : status === "offline" ? "The server can't be reached, so changes are saved in this browser only for now. They're sent when it's back. Click to try again."
        : status === "error" ? `The server had a problem (${problem ?? "unknown"}). Changes are saved in this browser and sent again later. Click to try again.`
          : `This project was changed here and on the server since they were last in step, so both versions are kept: the server's as ${kept}. Click to see your projects.`;
  const onClick = () => {
    if (status === "signed-out") openDialog({kind: "server-sign-in"});
    else if (status === "offline" || status === "error") void syncNow();
    else {
      dismissKeptBoth();
      openProjectsDialog(false);
    }
  };
  return (
    <button className={cx("server-chip", `is-${shown}`)} title={title} aria-label={`${LABELS[shown]}. ${title}`} onClick={onClick}>
      <span className="server-chip-dot" aria-hidden="true"/>
      <span className="server-chip-label">{LABELS[shown]}</span>
    </button>
  );
}
