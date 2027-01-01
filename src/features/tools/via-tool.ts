import {BoardState} from "../../state/BoardState";
import {ActiveTool} from "../../state/ToolState";
import {IDot} from "../../interfaces/dot.interface";
import {PX_PER_MM} from "../../board-render";
import {holesAlong, wireGridPos} from "../../project-file/grid";
import {Canvas} from "../../state/Canvas";
import {toggledVia} from "../../project-file/pcb/pcb-setup";
import {changePcbSetup} from "../pcb-change";
import {padAt, viaAt} from "../trace-pads";
import {drawRefusal, REFUSED_COLOR, START_MARKER_COLOR, ToolBehavior} from "./tool";

// A PCB's Via tool: a click puts a via at the place under the pointer (a hole or the place between two), where
// the top and the bottom copper are joined through the board, and a click on a via takes it out. Only on a
// board of two sides; a place that's a pad already (a pin, a link's end) has both sides joined, so takes none.

type ViaTool = Extract<ActiveTool, {kind: "via"}>;

// Why no via goes at `dot`, if it doesn't.
function refusal(dot: IDot): string | undefined {
  if (dot.offBoard) return "Vias stay on the board";
  if (BoardState.setup.pcb?.layers !== 2) return "A via joins two sides: this board has one";
  // With no via here, a top pad is a through-hole pin or link end, not a bottom-only SMD pad.
  return !viaAt(dot) && padAt(dot, "top") ? "A pad joins both sides already" : undefined;
}

export const viaTool: ToolBehavior<ViaTool> = {
  onPointerDown(_tool, {hoverDot}) {
    if (!hoverDot || refusal(hoverDot)) return true;
    const vias = BoardState.setup.pcb?.vias;
    const next = vias && toggledVia({cols: holesAlong(Canvas.gridWidth), rows: holesAlong(Canvas.gridHeight)}, vias, wireGridPos(hoverDot));
    if (next) changePcbSetup({vias: next});
    return true;
  },

  drawPreview(_tool, hoverDot, painter) {
    const reason = refusal(hoverDot);
    if (reason) {
      drawRefusal(painter, hoverDot, reason);
      return;
    }
    const radius = (BoardState.setup.pcb?.rules.padDiameter ?? 0) * PX_PER_MM / 2;
    painter.circle(hoverDot.x, hoverDot.y, radius + 3, {stroke: {paint: viaAt(hoverDot) ? REFUSED_COLOR : START_MARKER_COLOR, width: 2, dash: [4, 3]}});
  },

  preview(_tool, hoverDot) {
    return {ring: {dot: hoverDot, color: refusal(hoverDot) ? REFUSED_COLOR : START_MARKER_COLOR}};
  },

  statusText: () => "Via [Click a hole or between holes to join the top and bottom copper there • Click a via again to take it out]",
};
