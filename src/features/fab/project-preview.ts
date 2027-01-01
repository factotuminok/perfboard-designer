import {fabFrame, fabPoint, fabricationFiles, type FabFrame, type FabPoint, type FabPreview, type FabPreviewLayer} from "../../board-render";
import {checkBoard, problemPlaces, type BoardProblem} from "../../project-file/board-checks";
import {isPcbBoard} from "../../project-file/board-kinds";
import type {GridPos} from "../../project-file/grid";
import {computeNets} from "../../project-file/nets";
import {boxShape, copperDistance, mmOf, TOUCH_MM, type CopperShape} from "../../project-file/pcb/copper";
import {pcbCopper, type CopperItem, type CopperPlace} from "../../project-file/pcb/pcb-copper";
import {partPins} from "../../project-file/pin-positions";
import {problemText} from "../../project-file/problem-text";
import type {ProjectFile} from "../../project-file/project-file";
import {isBottomWire, isTrace, wirePoints} from "../../project-file/wire-path";
import {nearestOnSegment, silkAt, type Face, type XY} from "./preview-geometry";

// What the lazily loaded reader (loadFabricationReader()) is: file texts in, layers and issues out.
export type FabricationReader = (files: readonly {name: string; text: string}[]) => FabPreview;
export type FabHit = {kind: "trace"; index: number} | {kind: "pad"; at: GridPos} | {kind: "part"; ref: string};
export interface FabProblem {
  at: FabPoint;
  level: BoardProblem["level"];
  side: Face;
  title: string;
  detail: string;
}

export interface ProjectFabPreview extends FabPreview {
  warnings: string[];
  problems: FabProblem[];
  plated: boolean;
  // What is at `point` (mm, the files' frame) among the copper and silkscreen of `layers`: exactly there, else within `reach` mm of it.
  hit: (point: FabPoint, layers: readonly FabPreviewLayer[], reach?: number) => FabHit | undefined;
}

const when = new Date(0); // The writer's timestamp is not geometry.
const placeKey = (place: CopperPlace) => "wire" in place ? `wire:${place.wire}` : "via" in place ? `via:${place.via}` : "ref" in place ? `${place.ref}.${place.pin}` : `pad:${place.at}`;
const middle = (a: XY, b: XY): FabPoint => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];

// A witness of where two copper shapes come nearest: use their skeletons (a circle's centre,
// a trace's centreline, or the edges of a rectangular pad). Their radii don't change which legs are nearest.
function skeleton(shape: CopperShape): readonly XY[] {
  if (shape.kind === "round") return [[shape.x, shape.y]];
  if (shape.kind === "stroke") return shape.points;
  const {left, right, top, bottom} = shape;
  return [[left, top], [right, top], [right, bottom], [left, bottom], [left, top]];
}

function nearestPlace(a: CopperShape, b: CopperShape): FabPoint {
  const as = skeleton(a), bs = skeleton(b);
  let gap = Infinity, place = middle(as[0], bs[0]);
  for (let i = 0; i < Math.max(1, as.length - 1); i++) {
    const p = as[i], q = as[i + 1] ?? p;
    for (let j = 0; j < Math.max(1, bs.length - 1); j++) {
      const r = bs[j], s = bs[j + 1] ?? r;
      // A trace running under a body may go through the edge rather than turn at it.
      const ax = q[0] - p[0], ay = q[1] - p[1], bx = s[0] - r[0], by = s[1] - r[1];
      const rx = r[0] - p[0], ry = r[1] - p[1], cross = ax * by - ay * bx;
      if (cross) {
        const t = (rx * by - ry * bx) / cross, u = (rx * ay - ry * ax) / cross;
        if (t >= 0 && t <= 1 && u >= 0 && u <= 1) return [p[0] + t * ax, p[1] + t * ay];
      }
      for (const [end, near] of [[p, nearestOnSegment(p, r, s)], [q, nearestOnSegment(q, r, s)], [r, nearestOnSegment(r, p, q)], [s, nearestOnSegment(s, p, q)]]) {
        const distance = Math.hypot(end[0] - near[0], end[1] - near[1]);
        if (distance < gap) {
          gap = distance;
          place = middle(end, near);
        }
      }
    }
  }
  return place;
}

function locateProblems(project: ProjectFile, copper: CopperItem[], frame: FabFrame): FabProblem[] {
  const copperBySide = new Map(copper.map(item => [`${item.side}:${placeKey(item.place)}`, item.shape]));
  const parts = new Map(partPins(project).map(part => [part.ref, part]));
  return checkBoard(project, computeNets(project)).flatMap(problem => {
    let spot: XY | undefined, side: Face = "both";
    if (problem.kind === "trace-clearance") {
      side = problem.side;
      const a = copperBySide.get(`${side}:${placeKey(problem.a)}`), b = copperBySide.get(`${side}:${placeKey(problem.b)}`);
      if (a && b) spot = nearestPlace(a, b);
    } else if (problem.kind === "trace-under-part") {
      side = isBottomWire(project.wires[problem.wire]) ? "bottom" : "top";
      const trace = copperBySide.get(`${side}:wire:${problem.wire}`), body = parts.get(problem.ref)?.body;
      if (trace && body) spot = nearestPlace(trace, boxShape(body));
    } else if (problem.kind === "top-trace-unsolderable") {
      side = "top";
    }
    if (!spot) {
      const {holes, wires} = problemPlaces(problem, project);
      if ("at" in problem) spot = mmOf(problem.at);
      else if (holes.length) spot = mmOf(holes[0]);
      else if (wires.length) {
        const wire = project.wires[wires[0]];
        const points = wirePoints(wire);
        spot = mmOf(middle(points[0], points[1]));
        if (isTrace(wire)) side = isBottomWire(wire) ? "bottom" : "top";
      }
    }
    if (!spot) return [];
    const {title, detail} = problemText(problem, project);
    return [{at: fabPoint(frame, ...spot), side, level: problem.level, title, detail}];
  });
}

export function projectFabPreview(project: ProjectFile, read: FabricationReader): ProjectFabPreview | undefined {
  if (!isPcbBoard(project.board)) return undefined;
  const frame = fabFrame(project.board);
  const {files, warnings} = fabricationFiles(project, {when});
  const preview = read(files);
  const copper = pcbCopper(project);
  const plated = project.board.plated;
  // Silk has no owner metadata. On a silk click only, extract per-part marks with the very same
  // writer and board frame; cache them for later hits, without duplicating its placement rules.
  const silk = new Map<string, FabPreviewLayer[]>();
  const silkParts = [...project.placedIcs, ...project.placedStandardComponents, ...project.placedAdvancedComponents];
  const silkProject: ProjectFile = {...project, wires: [], placedIcs: [], placedStandardComponents: [], placedAdvancedComponents: []};

  function hit(at: FabPoint, layers: readonly FabPreviewLayer[], reach = 0): FabHit | undefined {
    const point: CopperShape = {kind: "round", x: at[0] + frame.left, y: frame.bottom - at[1], radius: 0};
    const top = layers.some(layer => layer.kind === "copper" && layer.side === "top");
    const bottom = layers.some(layer => layer.kind === "copper" && layer.side === "bottom");
    // A click exactly on copper is what it's on; only a miss looks round it, so a thin trace can be picked at any zoom
    // without taking a neighbouring pad's click from it.
    for (const tolerance of reach ? [TOUCH_MM, reach] : [TOUCH_MM]) {
      let trace: FabHit | undefined;
      // The pads are drawn after traces. Prefer the front face, then the last mark painted on a face.
      for (const side of ["top", "bottom"] as const) {
        if (side === "top" ? !top : !bottom) continue;
        for (let i = copper.length - 1; i >= 0; i--) {
          const item = copper[i];
          if (item.side !== side || copperDistance(point, item.shape) > tolerance) continue;
          if ("wire" in item.place) trace ??= {kind: "trace", index: item.place.wire};
          else if (item.place.at.every(Number.isInteger)) return {kind: "pad", at: item.place.at};
        }
        if (trace) return trace;
      }
    }
    const hitSilk = layers.filter(layer => layer.kind === "silk" && layer.marks.some(mark => silkAt(mark, at, reach)));
    if (!hitSilk.length) return undefined;
    for (let i = silkParts.length - 1; i >= 0; i--) {
      const part = silkParts[i];
      let own = silk.get(part.ref);
      if (!own) {
        // Only a click on actual silk ever asks the writer for more than its original output.
        const one: ProjectFile = "widthPin" in part ? {...silkProject, placedIcs: [part]}
          : "from" in part ? {...silkProject, placedStandardComponents: [part]} : {...silkProject, placedAdvancedComponents: [part]};
        const {files} = fabricationFiles(one, {when});
        own = read(files.filter(file => /\.g[bt]o$/i.test(file.name))).layers;
        silk.set(part.ref, own);
      }
      if (own.some(layer => hitSilk.some(candidate => candidate.name === layer.name) && layer.marks.some(mark => silkAt(mark, at, reach)))) {
        return {kind: "part", ref: part.ref};
      }
    }
    return undefined;
  }

  return {...preview, warnings, plated, hit, problems: locateProblems(project, copper, frame)};
}
