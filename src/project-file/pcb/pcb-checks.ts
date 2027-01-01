// The checks only an etched PCB has (board-checks.ts runs them on one): copper too close to other nets'
// copper, a top trace that meets a pin nobody can solder from the top, and a trace under a part's body.
// From a project file and its nets alone, measured on the same copper shapes the nets join by
// (pcb-copper.ts), so what is "touching" and what is "too close" never disagree.

import type {BoardProblem, HoleUser} from "../board-checks";
import type {Net, Netlist} from "../nets";
import type {ProjectFile} from "../project-file";
import type {PartPins} from "../pin-positions";
import {advancedDefinitionFor} from "../../parts/custom-parts";
import {isPcbBoard} from "../board-kinds";
import {boxShape, copperDistance, nearbyPairs, TOUCH_MM} from "./copper";
import {copperSides, CopperItem, CopperPlace, pcbCopper} from "./pcb-copper";

type Holes = Map<string, {part: PartPins; user: HoleUser}[]>;

const holeKey = ([c, r]: readonly number[]) => `${c},${r}`;

// Fewer digits than a float carries: a gap in mm, to a micrometre.
const micrometres = (mm: number) => Math.round(mm * 1000) / 1000;

// A piece of copper by what it belongs to, as a problem names it.
const placeKey = (place: CopperPlace) =>
  "wire" in place ? `wire${place.wire}` : "via" in place ? `via${place.via}` : "ref" in place ? `${place.ref}.${place.pin}` : `hole${holeKey(place.at)}`;

export function checkPcb(project: ProjectFile, parts: PartPins[], holes: Holes, nets: Netlist, problems: BoardProblem[]) {
  const {board} = project;
  if (!isPcbBoard(board)) return;
  const items = pcbCopper(project);
  if (!items.length) return;

  // Each piece of copper's net: a trace's and a via's by the net listing them, a pad's by its hole. Copper on
  // no net (a via touching nothing) is a net of its own.
  const netOfWire = new Map<number, Net>(), netOfVia = new Map<number, Net>();
  for (const net of nets.nets) {
    for (const wire of net.wires) netOfWire.set(wire, net);
    for (const via of net.vias ?? []) netOfVia.set(via, net);
  }
  const netOf = ({place}: CopperItem): Net | undefined =>
    "wire" in place ? netOfWire.get(place.wire) : "via" in place ? netOfVia.get(place.via) : nets.netAt(place.at);

  // Copper of different nets closer than the clearance (an error: it would short in the etch, or at the fab's
  // tolerance). Touching copper is one net, so it never comes up; a gap of exactly the clearance is fine.
  const told = new Set<string>();
  for (const side of copperSides(board)) {
    const onSide = items.filter(item => item.side === side);
    for (const [i, j] of nearbyPairs(onSide.map(item => item.shape), board.rules.clearance)) {
      const [a, b] = [onSide[i], onSide[j]];
      const [netA, netB] = [netOf(a), netOf(b)];
      if (a.node === b.node || (netA && netA === netB)) continue;
      const gap = copperDistance(a.shape, b.shape);
      if (gap <= TOUCH_MM || gap >= board.rules.clearance - TOUCH_MM) continue;
      const id = `${placeKey(a.place)}|${placeKey(b.place)}`;
      if (told.has(id)) continue;
      told.add(id);
      problems.push({level: "error", kind: "trace-clearance", side, a: a.place, b: b.place, gap: micrometres(gap), clearance: board.rules.clearance});
    }
  }

  const advanced = (ref: string) => project.placedAdvancedComponents.find(entry => entry.ref === ref);
  const partOf = new Map(parts.map(part => [part.ref, part]));

  // A top trace on a pin that can't be soldered from the top: its part sits on the pin (a chip, a header, a
  // socket, a module: anything fixed-pin that isn't `topSolder: true`, or a body over the hole), so on a board without plated holes, where only
  // solder on the pin makes the joint, the trace isn't joined to it. A plated board's hole carries the joint.
  if (!board.plated && copperSides(board).includes("top")) {
    const top = items.filter(item => item.side === "top");
    const seen = new Set<string>();
    for (const [i, j] of nearbyPairs(top.map(item => item.shape), TOUCH_MM)) {
      const [a, b] = [top[i], top[j]];
      const [trace, pad] = "wire" in b.place ? [b, a] : [a, b];
      if (!("wire" in trace.place) || !("ref" in pad.place) || copperDistance(trace.shape, pad.shape) > TOUCH_MM) continue;
      const {wire} = trace.place;
      const {ref, pin, at} = pad.place;
      const id = `${wire}|${ref}|${pin}`;
      if (seen.has(id)) continue;
      const part = partOf.get(ref);
      if (!part) continue;
      const entry = advanced(ref);
      const definition = entry && advancedDefinitionFor(entry);
      // A chip, and any fixed-pin part that doesn't say it stands on its leads, sits on its pads. A two-lead
      // part's leads are reachable, and a part the catalog doesn't know is someone else's error.
      const chip = part.kind === "ic";
      const byPart = chip || (part.kind === "advanced-component" && !!definition && definition.topSolder !== true);
      const cover = (holes.get(holeKey(at)) ?? []).find(user => user.user.body && user.part.ref !== ref && user.part.side !== "bottom");
      if (!byPart && !cover) continue;
      seen.add(id);
      problems.push({
        level: "warning", kind: "top-trace-unsolderable", wire, ref, pin, at,
        reason: chip ? "chip" : byPart ? "part" : "covered", ...(!byPart && cover ? {by: cover.part.ref} : {}),
      });
    }
  }

  // A trace under a part's body, on the face the body sits on: where the part lies over copper that is not
  // its own (a trace on a net with one of its pins is feeding it). A part with a metal body (a crystal's can, a
  // TO-220's tab) could short against it, a warning; else it's worth a look, a note.
  const bodies = parts.flatMap(part => part.body ? [{part, body: boxShape(part.body), face: part.side === "bottom" || part.bottomHeader ? "bottom" : "top"}] : []);
  for (const item of items) {
    if (!("wire" in item.place)) continue;
    const {wire} = item.place;
    const net = netOfWire.get(wire);
    for (const {part, body, face} of bodies) {
      if (face !== item.side || net?.pins.some(pin => pin.ref === part.ref) || copperDistance(item.shape, body) > TOUCH_MM) continue;
      const entry = advanced(part.ref);
      const metal = !!entry && !!advancedDefinitionFor(entry)?.metalBody;
      problems.push({level: metal ? "warning" : "note", kind: "trace-under-part", wire, ref: part.ref, metal});
    }
  }
}

// The holes whose pad a trace touches, as "col,row": what a jumper link's end in one of them is joined to, as
// a pin there would be.
export function tracedHoles(project: ProjectFile): Set<string> {
  const copper = pcbCopper(project);
  const holes = new Set<string>();
  for (const side of ["top", "bottom"] as const) {
    const onSide = copper.filter(item => item.side === side);
    for (const [i, j] of nearbyPairs(onSide.map(item => item.shape), TOUCH_MM)) {
      const [a, b] = [onSide[i], onSide[j]];
      const [trace, pad] = "wire" in b.place ? [b, a] : [a, b];
      if ("wire" in trace.place && "at" in pad.place && !("wire" in pad.place) && copperDistance(trace.shape, pad.shape) <= TOUCH_MM) holes.add(holeKey(pad.place.at));
    }
  }
  return holes;
}
