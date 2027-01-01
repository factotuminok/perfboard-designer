import type {IChange} from "../interfaces/change.interface";
import type {ILine} from "../interfaces/line.interface";
import type {GridPos} from "../project-file/grid";
import {withPcbSetup} from "../project-file/pcb/pcb-setup";
import type {BoardSetup} from "../state/BoardState";

// What an autorouter's answer does to the open board, as history entries: its wires (as the lines the editor
// holds) and, on a PCB, its vias. Pure (it touches no state: the caller puts the lines on the board and
// the setup in BoardState), so the one undoable step an answer makes is the same whoever records it, and
// can be checked without a browser.

// The PCB's setup with the answer's vias put in, or undefined where the answer makes none. Added to the
// board's own vias; routed from scratch, the answer's are the board's vias (the ones the board had went
// with the wiring they belonged to).
export function viaSetChange(setup: BoardSetup, vias: readonly GridPos[], fromScratch: boolean): IChange | undefined {
  if (!setup.pcb || (!vias.length && !(fromScratch && setup.pcb.vias.length))) return undefined;
  const pcb = withPcbSetup(setup.pcb, {vias: fromScratch ? [...vias] : [...setup.pcb.vias, ...vias]});
  return {type: "set", kind: "board", from: setup, to: {...setup, pcb}};
}

export interface RouteAddition {
  // The answer's wires as lines, and those taken off the board as the answer replaces them (from scratch).
  added: ILine[];
  gone: ILine[];
  vias: readonly GridPos[];
  fromScratch: boolean;
  setup: BoardSetup;
  // Any more changes that belong to the same step (a stripboard's cuts).
  more?: IChange[];
}

// One undoable step: every wire added (or, from scratch, all the old wires replaced by them, so Undo puts
// them back in their drawing order), the PCB's vias, then `more`. Undefined when there is nothing to do.
export function routeBatch({added, gone, vias, fromScratch, setup, more = []}: RouteAddition): IChange | undefined {
  const changes: IChange[] = [];
  if (gone.length) changes.push({type: "replace", kind: "line", removed: gone, added});
  else for (const line of added) changes.push({type: "add", kind: "line", line});
  const set = viaSetChange(setup, vias, fromScratch);
  if (set) changes.push(set);
  changes.push(...more);
  return changes.length ? {type: "batch", kind: "batch", changes} : undefined;
}
