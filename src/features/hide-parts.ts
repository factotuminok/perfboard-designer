import type {ProjectFile} from "../project-file/project-file";
import {BoardState} from "../state/BoardState";
import {HidePartsState} from "../state/HidePartsState";
import {SelectionState} from "../state/SelectionState";
import {SeeThroughState} from "../state/SeeThroughState";
import {ViewState} from "../state/ViewState";
import {cancelDrag} from "./component-drag";
import {redrawCanvas} from "./draw-canvas";
import {onLayoutSwitch} from "./layouts";
import {onProjectChange} from "./project/current-project";

// Hiding the parts of an etched PCB (the board bar's Hide parts, H): the board and its copper, pads, traces and
// vias, with the component legend printed on it, to check the etching and to print or download it. The board renderer leaves every part out
// (view.hideParts), the 3D board is given the board without its parts (withoutParts()), and a part is never
// picked, hovered or erased while they're hidden (placed-parts.ts asks HidePartsState.active); wires, traces and
// vias still are. Picking a part to place shows them again (showParts()), so nothing is placed out of sight.
// Only how the board is looked at: never in the project's file, undo history or the browser's storage.

export function toggleHideParts() {
  if (!BoardState.isPcb) return;
  HidePartsState.on = !HidePartsState.on;
  if (HidePartsState.active) {
    // What's held or lit is a part's: let it go, and keep only the wires and pads.
    cancelDrag();
    ViewState.hoverValue = undefined;
    SeeThroughState.hovered = undefined;
    const {current} = SelectionState;
    if (current?.kind === "part" || current?.kind === "many") SelectionState.select([], SelectionState.lines);
  }
  redrawCanvas();
}

// The parts show again, as placing one is about to put it on the board. The caller redraws.
export function showParts() {
  HidePartsState.on = false;
}

// The project as the 3D board shows it with the parts hidden: no parts, its wires and board as they are.
// Its copper comes from the whole design, which the parts' pads are part of (BoardEditor3d.show()).
export function withoutParts(project: ProjectFile): ProjectFile {
  return {...project, placedIcs: [], placedStandardComponents: [], placedAdvancedComponents: []};
}

// The switch goes off with the PCB it was for: another layout or another project opens with its parts showing.
export function trackHideParts() {
  onLayoutSwitch(() => {
    HidePartsState.on = false;
  });
  onProjectChange(() => {
    HidePartsState.on = false;
  });
}
