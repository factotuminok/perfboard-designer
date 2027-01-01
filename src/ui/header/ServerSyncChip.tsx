import {ServerSyncState, ServerSyncStatus} from "../../state/ServerSyncState";
import {SERVER_SYNC} from "../../features/server/server-config";
import {dismissKeptBoth, syncNow} from "../../features/server/server-sync";
import {useEditor} from "../hooks/use-editor";
import {openProjectsDialog} from "../dialogs/ProjectsDialog";
import {cx} from "../lib/class-names";

// Next to the project's name, where the editor has a server: whether the project's changes have
// reached it. An offline or failed server is no trouble, the project is saved here either way, so
// the words say that; clicking then tries again. After a conflict it says both versions were kept,
// until the projects have been looked at.

const LABELS: Record<Exclude<ServerSyncStatus, "off">, string> = {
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
  if (!SERVER_SYNC || status === "off") return null;

  const title = status === "idle" ? "Every change is saved on the server too. Click to see all projects."
    : status === "syncing" ? "Sending changes to the server..."
      : status === "offline" ? "The server can't be reached, so changes are saved in this browser only for now. They're sent when it's back. Click to try again."
        : status === "error" ? `The server had a problem (${problem ?? "unknown"}). Changes are saved in this browser and sent again later. Click to try again.`
          : `This project was changed here and on the server since they were last in step, so both versions are kept: the server's as ${kept}. Click to see your projects.`;
  const onClick = () => {
    if (status === "offline" || status === "error") void syncNow();
    else {
      dismissKeptBoth();
      openProjectsDialog(false);
    }
  };
  return (
    <button className={cx("server-chip", `is-${status}`)} title={title} aria-label={`${LABELS[status]}. ${title}`} onClick={onClick}>
      <span className="server-chip-dot" aria-hidden="true"/>
      <span className="server-chip-label">{LABELS[status]}</span>
    </button>
  );
}
