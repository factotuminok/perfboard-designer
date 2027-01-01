import {catalogDefinitionFor} from "../../parts/custom-parts";
import {isPcbBoard} from "../board-kinds";
import type {GridPos} from "../grid";
import {cornerHole, mountingHoles, MOUNT_MM} from "../mounting-holes";
import {partPins} from "../pin-positions";
import type {ProjectFile} from "../project-file";
import {isSolderPath, isTrace} from "../wire-path";
import {mmOf} from "./copper";
import {copperOnBoard} from "./pcb-board";

export interface PcbDrill {
  // Fractional grid pitches from A1, as seen from the component side.
  at: GridPos;
  diameter: number;
  kind: "lead" | "mounting";
}

// The physical holes to make in the copper-clad board. Both faces share the same hole; a through-hole
// pin, jumper and via can also share one. At any one centre use the largest drill needed there.
export function pcbDrills(project: ProjectFile): PcbDrill[] {
  const {board} = project;
  if (!isPcbBoard(board)) return [];
  const {drill} = board.rules;
  const holes = new Map<string, PcbDrill>();
  const add = (at: GridPos, diameter: number, kind: PcbDrill["kind"]) => {
    const [x, y] = mmOf(at);
    const key = `${Math.round(x * 1e6)},${Math.round(y * 1e6)}`;
    const old = holes.get(key);
    if (old) {
      old.diameter = Math.max(old.diameter, diameter);
      if (kind === "mounting") old.kind = kind;
    } else holes.set(key, {at, diameter, kind});
  };
  if (board.appearance?.mounting) {
    for (const {center} of mountingHoles(board)) add(center, MOUNT_MM, "mounting");
  }
  const entries = new Map(project.placedAdvancedComponents.map(entry => [entry.ref, entry]));
  for (const part of partPins(project)) {
    const entry = entries.get(part.ref);
    const own = entry && catalogDefinitionFor(entry)?.drillMm;
    if (part.cornerMount) {
      const hole = entry && cornerHole(board, entry.at);
      if (hole && own) add(hole.center, own, "mounting");
    } else if (part.mountingHole) {
      if (own && copperOnBoard(board, part.mountingHole)) add(part.mountingHole, own, "mounting");
    } else if (part.side !== "bottom") {
      for (const {at} of part.pins) if (copperOnBoard(board, at)) add(at, Math.max(drill, own ?? 0), "lead");
    }
  }
  for (const wire of project.wires) {
    if (isTrace(wire) || isSolderPath(wire)) continue;
    if (copperOnBoard(board, wire.from)) add(wire.from, drill, "lead");
    if (copperOnBoard(board, wire.to)) add(wire.to, drill, "lead");
  }
  if (board.layers === 2) for (const at of board.vias) if (copperOnBoard(board, at)) add(at, drill, "lead");
  return [...holes.values()];
}

// The vias of a home-etched board (`plated` false) that a wire piece has to be put through: a via there is
// only a hole, so the build guide and the wire list give each its own piece (build-order.ts, wire-list.ts). A
// plated board's vias are made by the board house, and a board of one layer has no via. In the board's order.
export function pcbViaPieces(project: ProjectFile): GridPos[] {
  const {board} = project;
  return isPcbBoard(board) && !board.plated && board.layers === 2 ? board.vias.filter(at => copperOnBoard(board, at)) : [];
}

// How many holes to drill at each size, the smallest first, a size's through-holes before its mounting holes.
export interface PcbDrillCount {
  diameter: number;
  kind: PcbDrill["kind"];
  count: number;
}

export function pcbDrillCounts(drills: readonly PcbDrill[]): PcbDrillCount[] {
  const counts = new Map<string, PcbDrillCount>();
  for (const {diameter, kind} of drills) {
    const key = `${diameter}|${kind}`;
    const old = counts.get(key);
    if (old) old.count++;
    else counts.set(key, {diameter, kind, count: 1});
  }
  return [...counts.values()].sort((a, b) => a.diameter - b.diameter || Number(a.kind === "mounting") - Number(b.kind === "mounting"));
}

// The drill list in words: "20 holes at 0.8 mm, 4 mounting holes at 3 mm", or "no holes" for a board with none.
export function pcbDrillText(counts: readonly PcbDrillCount[]): string {
  if (!counts.length) return "no holes to drill";
  return counts.map(({diameter, kind, count}) =>
    `${count} ${kind === "mounting" ? "mounting " : ""}${count === 1 ? "hole" : "holes"} at ${Number(diameter.toFixed(2))} mm`).join(", ");
}
