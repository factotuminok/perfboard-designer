import {copperBounds, CopperShape, copperDistance, MM_PER_GRID, roundPad, TOUCH_MM} from "../pcb/copper";
import type {PcbRules} from "../pcb/rules";

// What the router needs to know about an etched PCB's copper beyond the grid of holes (route-model.ts):
// where fixed copper (pads, vias, traces already on the board) keeps a new trace or pad away, measured on
// the same shapes the board's nets and checks use (pcb/copper.ts), so a route the router finds legal is one
// `trace-clearance` accepts. Pure, like the rest of src/project-file/autoroute/.

// The lattice a PCB is routed on has a point every half hole: a step is 1.27 mm.
export const LATTICE_MM = MM_PER_GRID / 2;

// Fixed copper on one side (0 top, 1 bottom) and whose it is (the route model's owner: a net routed, or
// someone it keeps clear of).
export interface FixedCopper {
  side: 0 | 1;
  shape: CopperShape;
  owner: number;
}

export interface PcbRoute {
  rules: PcbRules;
  // Copper sides the board has: one (the solder side) or two.
  sides: 1 | 2;
  // The two trace classes' widths in mm: the signal trace, and the narrow one for between pads.
  widths: [number, number];
  // For each side (0 top, 1 bottom) and trace class, each lattice step (n*4, as the router's edges): whose
  // fixed copper lies nearer than the clearance to a trace of that class along it, -1 if nobody's, a
  // net's number if one's, -2 if several. A step is open to a net whose number it is, or nobody's.
  fence: Int32Array[][];
  // For each lattice point, whose fixed copper lies nearer than the clearance to a pad or via of the
  // board's pad size standing there (whole holes only): a new pad is open to that net or nobody's.
  padFence: Int32Array;
  // Holes a top trace may not touch: bottom-only pads and pins inaccessible from above on unplated boards.
  noTop: Uint8Array;
  // Existing pads and vias with copper on both faces, never a trace passing through a lattice point.
  throughPad: Uint8Array;
  // Holes a via may stand in: no pad, wire end or body there, nobody's copper but what the fences say.
  viaHole: Uint8Array;
  // Where a route may bend: the holes; and, with half-grid routing, the half-grid points within
  // a pitch of a pin, where a trace squeezes between pads.
  turnCoarse: Uint8Array;
  turnFine: Uint8Array;
}

const merge = (was: number, owner: number) => was === -1 ? owner : was === owner ? was : -2;

// The class of trace a net may run along a step on a side: 0 the signal trace, 1 the narrow one, -1 neither.
export function traceClass(pcb: Pick<PcbRoute, "fence">, side: number, e: number, owner: number): number {
  const fence = pcb.fence[side];
  const signal = fence[0][e];
  if (signal === -1 || signal === owner) return 0;
  const narrow = fence[1][e];
  return narrow === -1 || narrow === owner ? 1 : -1;
}

interface Lattice {
  cols: number;
  rows: number;
  nbr: Int32Array;
}

// The fences (see PcbRoute) of a board's fixed copper.
export function fencesOf(copper: FixedCopper[], {cols, rows, nbr}: Lattice, rules: PcbRules, widths: [number, number]) {
  const n = cols * rows;
  const fence = [0, 1].map(() => widths.map(() => new Int32Array(n * 4).fill(-1)));
  const padFence = new Int32Array(n).fill(-1);
  const padReach = rules.padDiameter / 2 + rules.clearance;
  const reach = rules.clearance + widths[0] / 2;
  const limit = rules.clearance - TOUCH_MM;
  for (const {side, shape, owner} of copper) {
    const box = copperBounds(shape);
    const range = (low: number, high: number, margin: number, size: number) =>
      [Math.max(0, Math.floor((low - margin) / LATTICE_MM) - 1), Math.min(size - 1, Math.ceil((high + margin) / LATTICE_MM) + 1)] as const;
    const [x0, x1] = range(box.left, box.right, reach, cols), [y0, y1] = range(box.top, box.bottom, reach, rows);
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const h = y * cols + x;
        for (let d = 0; d < 4; d++) {
          const b = nbr[h * 8 + d];
          if (b < 0) continue;
          const points = [[x * LATTICE_MM, y * LATTICE_MM], [(b % cols) * LATTICE_MM, Math.floor(b / cols) * LATTICE_MM]] as const;
          // The narrow trace first: one that is too near for it is too near for the signal trace.
          for (const cls of [1, 0]) {
            const stroke: CopperShape = {kind: "stroke", points: [points[0], points[1]], width: widths[cls]};
            if (copperDistance(stroke, shape) >= limit) continue;
            for (let c = cls; c >= 0; c--) fence[side][c][h * 4 + d] = merge(fence[side][c][h * 4 + d], owner);
            break;
          }
        }
      }
    }
    // A pad or via of the board's size standing on a whole hole.
    const [px0, px1] = range(box.left, box.right, padReach, cols), [py0, py1] = range(box.top, box.bottom, padReach, rows);
    for (let y = py0 + (py0 & 1); y <= py1; y += 2) {
      for (let x = px0 + (px0 & 1); x <= px1; x += 2) {
        const pad = roundPad([x / 2, y / 2], rules.padDiameter);
        if (copperDistance(pad, shape) < limit) padFence[y * cols + x] = merge(padFence[y * cols + x], owner);
      }
    }
  }
  return {fence, padFence};
}
