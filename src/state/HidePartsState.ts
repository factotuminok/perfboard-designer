import {BoardState} from "./BoardState";
import {BuildState} from "./BuildState";

// Hide parts: an etched PCB looked at without its parts, so the board and its copper (pads, traces, vias) are
// all that shows, for checking the etching and printing it (src/features/hide-parts.ts). Only how the board is
// looked at: never in the project's file or undo history, and never remembered, as with See through.
export class HidePartsState {
  // The board bar's switch.
  static on = false;

  // Whether parts are hidden right now: only a PCB is looked at this way, and build mode shows every part as it
  // goes in, so it never hides them.
  static get active(): boolean {
    return HidePartsState.on && BoardState.isPcb && !BuildState.on;
  }
}
