// All the copper of an etched PCB as shapes (copper.ts), each on a side of the board and tied to what it
// belongs to, from a project file alone. The nets join what touches (copperJoins()), the board checks
// measure what's near (pcb-checks.ts), and whatever draws or exports the board's copper starts here, so
// there is one answer to "where is copper".
//
// - A through-hole pin has a pad on both sides: round, its pin 1 square on a part of more than two pins, so
//   it's told apart as on any board; `rules.padDiameter` across. A surface-mount part's pads are
//   rectangles on the solder side only, the size of its package's own terminals if they're bigger than
//   that (smd-packages.ts). A jumper link's ends are leads in holes, so pads on both sides too.
// - A via (`board.vias`) is a round pad on both sides, on the half grid too.
// - A trace is a stroke of its own width on its own side. On a board of one layer only the solder side
//   has copper: a top trace, pad or via there is nothing.
// A place off the board has no copper. Nothing here is saved: copper follows from the file.

import type {GridPos} from "../grid";
import type {ProjectFile, SavedPcb} from "../project-file";
import {partPins} from "../pin-positions";
import {isOnBoard} from "../off-board";
import {isPcbBoard} from "../board-kinds";
import {copperOnBoard} from "./pcb-board";
import {isSolderPath, isTrace, isBottomWire, wirePoints} from "../wire-path";
import {getComponentDefinition} from "../../parts/component-definitions";
import {SMD_PACKAGES} from "../../parts/smd-packages";
import {CopperShape, copperTouches, nearbyPairs, rectPad, roundPad, squarePad, traceShape, TOUCH_MM} from "./copper";

export type CopperSide = "top" | "bottom";

// What a piece of copper belongs to: a trace (its place in project.wires), a part's pad, a via (its place in
// the board's `vias`), or the pad under a jumper link's end, which belongs to no part.
export type CopperPlace =
  | {wire: number}
  | {ref: string; pin: number; at: GridPos}
  | {via: number; at: GridPos}
  | {at: GridPos};

export interface CopperItem {
  // The net node it is, as nets.ts keys them: a hole's "col,row" for a pad (its two sides are one node), "via#i",
  // "trace#i".
  node: string;
  side: CopperSide;
  shape: CopperShape;
  place: CopperPlace;
}

const holeKey = ([c, r]: readonly number[]) => `${c},${r}`;

export const padNode = (at: readonly number[]) => holeKey(at);
export const viaNode = (index: number) => `via#${index}`;
export const traceNode = (wire: number) => `trace#${wire}`;

// The copper sides the board has: both, or the solder side alone.
export const copperSides = (board: Pick<SavedPcb, "layers">): CopperSide[] => board.layers === 1 ? ["bottom"] : ["top", "bottom"];

// Every piece of copper of the project's PCB: traces, then vias, then pads, each in file order. None for
// a project whose board isn't a PCB.
export function pcbCopper(project: ProjectFile): CopperItem[] {
  const {board} = project;
  if (!isPcbBoard(board)) return [];
  const sides = copperSides(board);
  const items: CopperItem[] = [];
  const add = (node: string, shape: CopperShape, place: CopperPlace, on: readonly CopperSide[] = sides) => {
    for (const side of on) if (sides.includes(side)) items.push({node, side, shape, place});
  };

  project.wires.forEach((wire, index) => {
    if (!isTrace(wire)) return;
    add(traceNode(index), traceShape(wirePoints(wire), wire.widthMm ?? board.rules.trace), {wire: index}, [isBottomWire(wire) ? "bottom" : "top"]);
  });
  board.vias.forEach((at, index) => {
    if (copperOnBoard(board, at)) add(viaNode(index), roundPad(at, board.rules.padDiameter), {via: index, at});
  });

  // A surface-mount chip's package, by its ref: which way it lies, for its pads' sizes.
  const chips = new Map(project.placedStandardComponents.flatMap(part => {
    const smd = getComponentDefinition(part.definitionId)?.smd;
    return smd ? [[part.ref, {pkg: SMD_PACKAGES[smd], alongRow: part.from[1] === part.to[1]}] as const] : [];
  }));
  const padOf = new Set<string>();
  const put = (at: GridPos, shape: CopperShape, place: CopperPlace, on?: readonly CopperSide[]) => {
    const id = `${holeKey(at)}|${JSON.stringify(shape)}|${on?.join() ?? ""}`;
    if (padOf.has(id)) return;
    padOf.add(id);
    add(padNode(at), shape, place, on);
  };
  const {padDiameter} = board.rules;
  for (const part of partPins(project)) {
    const chip = chips.get(part.ref);
    for (const pin of part.pins) {
      if (!isOnBoard(board, pin.at)) continue;
      const place = {ref: part.ref, pin: pin.pin, at: pin.at};
      if (chip) {
        const along = Math.max(padDiameter, chip.pkg.terminal), across = Math.max(padDiameter, chip.pkg.terminalWidth);
        put(pin.at, chip.alongRow ? rectPad(pin.at, along, across) : rectPad(pin.at, across, along), place, ["bottom"]);
      } else if (pin.pin === 1 && part.kind !== "standard-component" && part.pins.length > 2) put(pin.at, squarePad(pin.at, padDiameter), place);
      else put(pin.at, roundPad(pin.at, padDiameter), place);
    }
  }
  for (const wire of project.wires) {
    if (isTrace(wire) || isSolderPath(wire)) continue;
    for (const at of [wire.from, wire.to]) if (isOnBoard(board, at)) put(at, roundPad(at, padDiameter), {at});
  }
  return items;
}

// Which pieces of copper touch, as pairs of nets.ts's nodes (each pair once, any pair of one node with
// itself left out): what a PCB's nets are made of. Copper on two sides joins only through a pad or a via,
// which are one node on both.
export function copperJoins(items: CopperItem[]): [string, string][] {
  const joins = new Map<string, [string, string]>();
  for (const side of ["top", "bottom"] as const) {
    const onSide = items.filter(item => item.side === side);
    for (const [i, j] of nearbyPairs(onSide.map(item => item.shape), TOUCH_MM)) {
      const [a, b] = [onSide[i], onSide[j]];
      if (a.node === b.node || !copperTouches(a.shape, b.shape)) continue;
      const [x, y] = a.node < b.node ? [a.node, b.node] : [b.node, a.node];
      joins.set(`${x}|${y}`, [x, y]);
    }
  }
  return [...joins.values()];
}
