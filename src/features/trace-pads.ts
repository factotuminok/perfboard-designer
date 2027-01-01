import type {IDot} from "../interfaces/dot.interface";
import type {CopperSide} from "../project-file/pcb/pcb-copper";
import {samePlace} from "./line-path";
import {BoardState} from "../state/BoardState";
import {LineState} from "../state/LineState";
import {PartState} from "../state/PartState";
import {wireGridPos} from "../project-file/grid";
import {hasVia} from "../project-file/pcb/pcb-setup";

// Where a PCB has a pad to end a trace on: a pin, the end of a jumper link, a via. Read from the editor's
// live state (pcb-copper.ts applies the same sides to a project file).

// Whether a via is at `dot` (a place of the half grid).
export function viaAt(dot: IDot): boolean {
  return hasVia(BoardState.setup.pcb?.vias ?? [], wireGridPos(dot));
}

// Whether a trace ending at `dot` meets a pad on its side. Only SMD pads lack a drill to the other side.
export function padAt(dot: IDot, side: CopperSide): boolean {
  if (dot.offBoard || (side === "top" && BoardState.setup.pcb?.layers === 1)) return false;
  if (viaAt(dot)) return true;
  if (dot.noHole) return false;
  return PartState.parts.some(part => (side === "bottom" || part.layer !== "solder-side") && part.getPinPositions().some(pin => samePlace(pin, dot)))
    || LineState.lines.some(line => line.kind !== "trace" && line.kind !== "solder" && (samePlace(line.start, dot) || samePlace(line.end, dot)));
}
