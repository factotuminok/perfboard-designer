import {openQuestion} from "../../features/ask-dialog";
import {subscribeEditor} from "../../features/editor-events";
import {SERVER_SYNC} from "../../features/server/server-config";
import {ServerAccountState} from "../../state/ServerAccountState";
import {dialogStore, openDialog} from "./dialog-store";

// The account dialogs that open by themselves: the one for an invite or reset link the editor was
// opened with, and, after signing in, the question of which of this browser's projects to keep, once
// whatever is being said (a welcome) has been read.
// Returns what stops it.
export function openServerDialogs(): (() => void) | undefined {
  if (!SERVER_SYNC) return;
  const check = () => {
    const open = dialogStore.get().open;
    if (ServerAccountState.invite !== undefined) {
      if (open?.kind !== "server-invite") openDialog({kind: "server-invite"});
    } else if (ServerAccountState.askToKeep && !open && !openQuestion()) openDialog({kind: "server-keep"});
  };
  const stops = [subscribeEditor(check), dialogStore.subscribe(check)];
  check();
  return () => stops.forEach(stop => stop());
}
