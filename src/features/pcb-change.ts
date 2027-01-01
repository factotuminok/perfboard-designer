import {BoardSetup, BoardState} from "../state/BoardState";
import {HistoryState} from "../state/HistoryState";
import type {IChange} from "../interfaces/change.interface";
import type {ILine} from "../interfaces/line.interface";
import {GridPos, wireGridPos} from "../project-file/grid";
import {PcbSetupChange, withPcbSetup} from "../project-file/pcb/pcb-setup";
import {linePoints} from "./line-path";
import {isReadOnly} from "./read-only";

// A change to the open PCB's sides, rules, plating or vias (project-file/pcb/pcb-setup.ts says what it
// does to them), made as one undoable `set` of the board's setup, alone or with `also` in the same step
// (wires a change takes with it). Nothing is redrawn: the caller does, as after any tool. Kept apart from
// pcb.ts so the tools may use it (they import nothing that draws).
export function changePcbSetup(change: PcbSetupChange, also: IChange[] = []): boolean {
  const from = BoardState.setup;
  if (isReadOnly() || !from.pcb) return false;
  const pcb = withPcbSetup(from.pcb, change);
  const same = JSON.stringify(pcb) === JSON.stringify(from.pcb);
  if (same && !also.length) return false;
  const to = {...from, pcb};
  BoardState.setup = to;
  const set: IChange = {type: "set", kind: "board", from, to};
  HistoryState.record(also.length ? {type: "batch", kind: "batch", changes: [...also, ...(same ? [] : [set])]} : set);
  return true;
}

const placeKey = (at: readonly number[]) => `${at[0]},${at[1]}`;

// The open PCB's vias that lie on a point of one of these traces, before they move or are copied: a via
// joins the sides at a place a trace runs through, so it goes with that copper, or the two sides come apart.
export function viasOnTraces(lines: readonly ILine[]): GridPos[] {
  const vias = BoardState.setup.pcb?.vias;
  if (!vias?.length) return [];
  const points = new Set(lines.filter(line => line.kind === "trace").flatMap(line => linePoints(line).map(dot => placeKey(wireGridPos(dot)))));
  return vias.filter(via => points.has(placeKey(via)));
}

// Puts the open PCB's vias into the setup live, without recording it: the callers' step records the
// change, from the setup they began with (setupChangeSince()). A via moved onto another is that one.
function putVias(vias: GridPos[]) {
  const pcb = BoardState.setup.pcb;
  if (!pcb) return;
  const seen = new Set<string>();
  const unique = vias.filter(via => !seen.has(placeKey(via)) && !!seen.add(placeKey(via)));
  const next = withPcbSetup(pcb, {vias: unique});
  if (JSON.stringify(next) === JSON.stringify(pcb)) return;
  BoardState.setup = {...BoardState.setup, pcb: next};
}

// Moves these vias (viasOnTraces()'s, found before the copper moved) `cols` and `rows` holes.
export function moveVias(vias: readonly GridPos[], cols: number, rows: number) {
  const pcb = BoardState.setup.pcb;
  if (!pcb || !vias.length) return;
  const moving = new Set(vias.map(placeKey));
  putVias(pcb.vias.map((via): GridPos => moving.has(placeKey(via)) ? [via[0] + cols, via[1] + rows] : via));
}

// Adds vias to the open PCB (pasted copper's), live and unrecorded as moveVias() does.
export function addVias(vias: readonly GridPos[]) {
  const pcb = BoardState.setup.pcb;
  if (pcb && vias.length) putVias([...pcb.vias, ...vias]);
}

// The board-setup change since `from`, if the vias (or anything else) made it differ, to go in the step
// with the copper's own.
export function setupChangeSince(from: BoardSetup): IChange[] {
  return BoardState.setup === from ? [] : [{type: "set", kind: "board", from, to: BoardState.setup}];
}
