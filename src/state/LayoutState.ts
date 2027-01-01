import type {IDot} from "../interfaces/dot.interface";
import type {ILine} from "../interfaces/line.interface";
import type {Part} from "../interfaces/placed-part.interface";
import type {LayoutKind} from "../project-file/layouts";
import type {SavedHoleNames} from "../project-file/project-file";
import type {BreadboardSetup} from "../project-file/breadboard";
import type {BoardSetup} from "./BoardState";

// A layout as the editor holds it: its board (setup, a breadboard's size, the space round it, its
// own hole names, its size in drawing px), its holes, wires and parts, as live objects. The one
// being edited is spread over BoardState, Canvas, DotState, LineState and PartState; the others
// wait here (src/features/layouts.ts), their objects the same ones, so the undo history that points
// at them still holds when one is brought back.
export interface LayoutContents {
  setup: BoardSetup;
  breadboard: BreadboardSetup;
  offBoardSpace: number;
  holeNames?: SavedHoleNames;
  gridWidth: number;
  gridHeight: number;
  dots: IDot[];
  lines: ILine[];
  parts: Part[];
}

// Where a layout was looked at when it was left, so coming back to it shows the same place.
export interface LayoutView {
  zoom: number;
  fitMode: boolean;
  wheelPan: boolean;
  scrollLeft: number;
  scrollTop: number;
}

export interface HeldLayout extends LayoutContents {
  view?: LayoutView;
}

export class LayoutState {
  // The layout being edited: the project's board (a perfboard or stripboard), its breadboard or
  // another of its builds (src/project-file/layouts.ts).
  static active: LayoutKind = "board";
  // Every other build, as it was left, by kind: none for a build never opened in this project (an
  // empty one is made when it is).
  static held = new Map<LayoutKind, HeldLayout>();
}
