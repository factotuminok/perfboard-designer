import type {GridPos} from "../grid";
import type {PcbSetup, SavedWire} from "../project-file";
import {isBottomWire, isTrace} from "../wire-path";
import {copperOnBoard} from "./pcb-board";
import {PcbRules, readPcbRules} from "./rules";

// What the editor changes about an etched PCB besides its size and what's drawn on it: its sides, its design
// rules, whether its holes are plated and where its vias are (PcbSetup, the board entry's own fields). Pure,
// so what a change does to the file is the same wherever it's made (the editor's PCB section, a tool, a
// program reading project files), and nothing else in the file changes with it.

export interface PcbSetupChange {
  layers?: 1 | 2;
  rules?: Partial<PcbRules>;
  plated?: boolean;
  vias?: GridPos[];
}

// The setup with `change` made. A board of one layer has no top copper, so it has no vias either; rules
// are read as a file's are (an 8 mil least, a drill smaller than its pad), so no setup the reader would
// alter is ever made.
export function withPcbSetup(setup: PcbSetup, change: PcbSetupChange): PcbSetup {
  const layers = change.layers ?? setup.layers;
  const vias = layers === 1 ? [] : change.vias ?? setup.vias;
  return {
    layers,
    rules: readPcbRules({...setup.rules, ...change.rules}),
    plated: change.plated ?? setup.plated,
    vias: vias.map((via): GridPos => [via[0], via[1]]),
  };
}

// The rules a change would leave: the ones it names, if they're kept as they are (else which rule the
// reader would change). Undefined when every rule named is taken as given.
export function refusedRule(rules: PcbRules, change: Partial<PcbRules>): keyof PcbRules | undefined {
  const read = readPcbRules({...rules, ...change});
  return (Object.keys(change) as (keyof PcbRules)[]).find(name => Math.abs(read[name] - (change[name] as number)) > 1e-9);
}

// The copper a board of one layer would lose: the top traces, and the vias (which join the sides). By place
// in `wires`.
export function topCopperLost(wires: readonly Pick<SavedWire, "kind" | "side">[], vias: readonly GridPos[]): {traces: number[]; vias: number} {
  const traces = wires.flatMap((wire, index) => isTrace(wire) && !isBottomWire(wire) ? [index] : []);
  return {traces, vias: vias.length};
}

// Whether two places are the same, half steps included.
const samePlace = (a: readonly number[], b: readonly number[]) => a[0] === b[0] && a[1] === b[1];

// `vias` with one more at `at`, a place on the board's half grid, or with the one there taken out: how a
// click with the Via tool changes them. Undefined where copper can't go (off the board).
export function toggledVia(board: {cols: number; rows: number}, vias: readonly GridPos[], at: readonly number[]): GridPos[] | undefined {
  if (!copperOnBoard(board, at)) return undefined;
  return vias.some(via => samePlace(via, at)) ? vias.filter(via => !samePlace(via, at)) : [...vias, [at[0], at[1]]];
}

// Whether a via is at this place.
export function hasVia(vias: readonly GridPos[], at: readonly number[]): boolean {
  return vias.some(via => samePlace(via, at));
}
