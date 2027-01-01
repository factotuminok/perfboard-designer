import {gridToPx} from "../../project-file/grid";
import {MM_PER_GRID} from "../../project-file/pcb/copper";
import type {Point} from "../painter/painter";

// An etched PCB's millimetres (the copper's, the drills' and the silkscreen's frame: from the first hole's middle)
// in the board's drawing px: the one conversion every PCB layer draws by (traces.ts, silkscreen.ts).
export const mmToPx = (mm: number) => gridToPx(mm / MM_PER_GRID);

export const mmPointToPx = ([x, y]: readonly [number, number]): Point => ({x: mmToPx(x), y: mmToPx(y)});
