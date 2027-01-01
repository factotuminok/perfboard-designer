import {DEFAULT_PERFBOARD_GRID} from "../board-size";
import type {PcbRules} from "./rules";
import {PCB_DEFAULTS} from "./rules";
import type {SavedPcb} from "../project-file";
import {PCB_APPEARANCE} from "../board-appearance";

// A PCB's board entry, with whatever isn't given as a new board has it: the perfboard's size, two
// copper sides, the default rules (pcb/rules.ts), bare holes (a home etch's) and no vias. Pure, like
// breadboard.ts's breadboardBoard().
export function pcbBoard(setup: Partial<Omit<SavedPcb, "type" | "rules">> & {rules?: Partial<PcbRules>} = {}): SavedPcb {
  const {rules, ...rest} = setup;
  return {
    type: "pcb", cols: DEFAULT_PERFBOARD_GRID.cols, rows: DEFAULT_PERFBOARD_GRID.rows,
    layers: 2, plated: false, vias: [], appearance: {...PCB_APPEARANCE},
    ...rest,
    rules: {...PCB_DEFAULTS, ...rules},
  };
}

// Whether a place (half steps too) is on the board: copper is never off it, as the reader says.
export function copperOnBoard({cols, rows}: {cols: number; rows: number}, at: readonly number[]): boolean {
  return at[0] >= 0 && at[1] >= 0 && at[0] <= cols - 1 && at[1] <= rows - 1;
}

// The same value with every object's keys in one order, so two of them compare as text.
const sorted = (value: unknown): unknown => Array.isArray(value) ? value.map(sorted)
  : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : 1).map(([k, v]) => [k, sorted(v)]))
  : value;

// Whether a board entry is a new PCB's own: the size, sides, rules, plating, vias, space and look it starts with.
export function isNewPcb(board: SavedPcb): boolean {
  return JSON.stringify(sorted(board)) === JSON.stringify(sorted(pcbBoard()));
}
