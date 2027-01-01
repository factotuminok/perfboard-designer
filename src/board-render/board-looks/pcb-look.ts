import {boardAppearance} from "../../project-file/board-appearance";
import {boardHoles} from "../../project-file/board-holes";
import {gridToPx} from "../../project-file/grid";
import type {SavedPcb} from "../../project-file/project-file";
import type {Stamp} from "../painter/painter";
import {PCB_BOARD_COLOR, PCB_DRILL_COLOR, PCB_GRID_DOT, PX_PER_MM} from "../palette";
import type {BoardLook} from "./board-look";
import {surfaceLook} from "./surface-look";

// The etched PCB as the editor draws it (see layers/traces.ts for its copper): the bare board, flat and
// dark so the copper is what stands out, with no pad or hole anywhere but where a pin, a link's end or a
// via is, and a faint mark at every other place of its grid, where a trace or pad may go. The board's
// outline, corners and mounting holes are the perfboard's, so a PCB and the perfboard it's copied from
// have the same size and the same fixings; its colour is its own (a PCB is drawn as the bare board it's
// etched on, not as the solder mask it may be made with). A pad is copper, drawn with the traces; what
// this look adds is the drill through it, `hole`, which the hole layer stamps only at a pad
// (layers/holes.ts).

const GRID_DOT_RADIUS = 1.8;
const GRID_DOT: Stamp = {
  id: "pcb-grid-dot",
  radius: GRID_DOT_RADIUS + 1,
  draw: painter => painter.circle(0, 0, GRID_DOT_RADIUS, {fill: PCB_GRID_DOT}),
};

// The hole through a pad or via, its own size (the board's `rules.drill`, mm).
function drill(drillMm: number): Stamp {
  const radius = drillMm * PX_PER_MM / 2;
  return {
    id: `pcb-drill-${drillMm}`,
    radius: radius + 1,
    draw(painter) {
      painter.circle(0, 0, radius, {fill: PCB_DRILL_COLOR, stroke: {paint: "rgba(255,255,255,0.32)", width: 1}});
    },
  };
}

export function pcbLook(board: SavedPcb): BoardLook {
  const base = surfaceLook("pcb", {...boardAppearance(board), color: PCB_BOARD_COLOR}, false);
  return {
    paintBoard(painter, paintedBoard, width, height, zoom) {
      base.paintBoard(painter, paintedBoard, width, height, zoom);
      painter.stamp(GRID_DOT, boardHoles(paintedBoard).map(([col, row]) => ({x: gridToPx(col), y: gridToPx(row)})));
    },
    hole: drill(board.rules.drill),
  };
}
