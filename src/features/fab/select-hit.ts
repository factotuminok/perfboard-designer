import {SelectionState} from "../../state/SelectionState";
import {LineState} from "../../state/LineState";
import {PartState} from "../../state/PartState";
import {DotState} from "../../state/DotState";
import {LayoutState} from "../../state/LayoutState";
import {toGridPos} from "../../project-file/grid";
import {openHoleName} from "../hole-names";
import {isBottomWire} from "../../project-file/wire-path";
import {redrawCanvas} from "../draw-canvas";
import {switchLayout} from "../layouts";
import {bringForward} from "../schematic/workspace";
import type {FabHit} from "./project-preview";

// A click on the preview's copper or silkscreen, as the same thing selected in the editor: the PCB comes to the
// front, then the trace, the pad's hole or the part is selected on it. The preview was made from the PCB as the
// editor held it a moment before, so what it names may be gone: nothing is selected then. Says in words what was
// selected, for the preview's status line, or nothing.
export function selectFabHit(hit: FabHit): string | undefined {
  if (LayoutState.active !== "pcb") switchLayout("pcb");
  bringForward("board");
  let said: string | undefined;
  if (hit.kind === "trace") {
    const line = LineState.lines[hit.index];
    if (line) {
      SelectionState.select([], [line]);
      said = `Selected the ${isBottomWire(line) ? "bottom" : "top"} trace`;
    }
  } else if (hit.kind === "part") {
    const part = PartState.parts.find(other => other.ref === hit.ref);
    if (part) {
      SelectionState.select([part], []);
      said = `Selected ${part.ref}`;
    }
  } else {
    const [col, row] = hit.at;
    const dot = DotState.dots.find(other => {
      const at = toGridPos(other);
      return at[0] === col && at[1] === row;
    });
    if (dot) {
      SelectionState.current = {kind: "dot", dot};
      said = `Selected the pad at ${openHoleName(hit.at)}`;
    }
  }
  redrawCanvas();
  return said;
}
