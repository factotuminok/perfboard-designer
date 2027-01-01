import {ModeState} from "../state/ModeState";

// Whether nothing saved in the open project may change: it's in Preview. Every way to change a
// project asks this before it touches anything, so a new one must too. Asking when the change is
// recorded (HistoryState.record) is too late, as most edits change the board first. Anything else
// that is to lock a project, such as its being shared with this user to view only, is another
// source of this one answer.
export function isReadOnly(): boolean {
  return ModeState.mode === "preview";
}
