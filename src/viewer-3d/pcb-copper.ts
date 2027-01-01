import {BackSide, BufferGeometry, CylinderGeometry, Float32BufferAttribute, Group, Mesh, Vector3} from "three";
import {PCB_BOTTOM_COPPER, PCB_TOP_COPPER} from "../board-render";
import {type GridPos, gridToPx} from "../project-file/grid";
import type {CopperShape, Point} from "../project-file/pcb/copper";
import {mmOf} from "../project-file/pcb/copper";
import type {CopperItem, CopperSide} from "../project-file/pcb/pcb-copper";
import {pcbDrills} from "../project-file/pcb/pcb-drills";
import type {ProjectFile} from "../project-file/project-file";
import {instanced, SURFACE_LIFT} from "./board-geometry";
import {BOARD_BOTTOM_Y, BOARD_THICKNESS, type BoardFrame, type SceneKit} from "./scene-kit";

const BORE_SIDES = 20;

export interface PcbDrill {
  at: GridPos;
  x: number;
  z: number;
  radius: number;
  kind: "lead" | "mounting";
  contour: Point[];
}

function arc([x, z]: Point, radius: number, angle: number, sweep: number, segments: number, includeLast: boolean): Point[] {
  return Array.from({length: segments + Number(includeLast)}, (_, i) => {
    const theta = angle + i / segments * sweep;
    return [x + radius * Math.cos(theta), z + radius * Math.sin(theta)];
  });
}

/** The same drill contours cut the laminate and anything laid over it, including a trace's ends. */
export function pcbDrillContours(project: ProjectFile): PcbDrill[] {
  return pcbDrills(project).map(({at, diameter, kind}) => {
    const [x, z] = mmOf(at), radius = diameter / 2;
    return {at, x, z, radius, kind, contour: arc([x, z], radius, 0, Math.PI * 2, BORE_SIDES, false)};
  });
}

export const pcbFace = (side: CopperSide) => side === "top" ? SURFACE_LIFT : BOARD_BOTTOM_Y - SURFACE_LIFT;

/** A point of the copper's millimetres (from the top-left hole) as scene x and z: the first hole is half a pitch in from the grid's corner, where the leads and solder joints are. */
export const copperToScene = (frame: BoardFrame, [x, z]: Point): Point => [frame.x(gridToPx(0)) + x, frame.z(gridToPx(0)) + z];

function outline(shape: Exclude<CopperShape, {kind: "stroke"}>): Point[] {
  if (shape.kind === "round") return arc([shape.x, shape.y], shape.radius, 0, Math.PI * 2, BORE_SIDES, false);
  const {left, top, right, bottom} = shape;
  return [[left, top], [right, top], [right, bottom], [left, bottom]];
}

function capsule(a: Point, b: Point, radius: number): Point[] {
  const angle = Math.atan2(b[1] - a[1], b[0] - a[0]);
  return [...arc(a, radius, angle + Math.PI / 2, Math.PI, 8, true), ...arc(b, radius, angle - Math.PI / 2, Math.PI, 8, true)];
}

function cross(a: Point, b: Point, p: Point) {
  return (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
}

// Subtract the convex drill contour, keeping the pieces outside each successive edge. Unlike
// adding a hole to a polygon triangulator, this also works when a drill opens into the outline.
function subtract(polygon: Point[], hole: Point[], kept: Point[][]) {
  let rest = polygon;
  for (let i = 0; i < hole.length && rest.length >= 3; i++) {
    const a = hole[i], b = hole[(i + 1) % hole.length];
    if (rest.every(p => cross(a, b, p) <= 0)) {
      kept.push(rest);
      return;
    }
    if (rest.every(p => cross(a, b, p) >= 0)) continue;
    const inside: Point[] = [], outside: Point[] = [];
    for (let j = 0; j < rest.length; j++) {
      const p = rest[j], q = rest[(j + 1) % rest.length];
      const from = cross(a, b, p), to = cross(a, b, q);
      if (from >= 0) inside.push(p);
      if (from <= 0) outside.push(p);
      if ((from > 0 && to < 0) || (from < 0 && to > 0)) {
        const t = from / (from - to);
        const point: Point = [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t];
        inside.push(point);
        outside.push(point);
      }
    }
    if (outside.length >= 3) kept.push(outside);
    rest = inside;
  }
}

/** A copper foil surface, in millimetres, not a solder trail or a jumper tube. */
export function pcbCopperGeometry(frame: BoardFrame, shape: CopperShape, side: CopperSide, drills: readonly PcbDrill[] = [], y = pcbFace(side)): BufferGeometry {
  const positions: number[] = [], indices: number[] = [];
  const add = (polygon: Point[]) => {
    const xs = polygon.map(p => p[0]), zs = polygon.map(p => p[1]);
    const left = Math.min(...xs), right = Math.max(...xs), top = Math.min(...zs), bottom = Math.max(...zs);
    let pieces = [polygon];
    for (const drill of drills) {
      const {x, z, radius, contour} = drill;
      if (x + radius <= left || x - radius >= right || z + radius <= top || z - radius >= bottom) continue;
      const next: Point[][] = [];
      for (const piece of pieces) subtract(piece, contour, next);
      pieces = next;
      if (!pieces.length) return;
    }
    for (const piece of pieces) {
      const first = positions.length / 3;
      for (const point of piece) {
        const [x, z] = copperToScene(frame, point);
        positions.push(x, y, z);
      }
      for (let i = 1; i + 1 < piece.length; i++) {
        if (Math.abs(cross(piece[0], piece[i], piece[i + 1])) < 1e-9) continue;
        if (side === "top") indices.push(first, first + i + 1, first + i);
        else indices.push(first, first + i, first + i + 1);
      }
    }
  };
  if (shape.kind === "stroke") {
    const {points, width} = shape;
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1], b = points[i];
      if (a[0] !== b[0] || a[1] !== b[1]) add(capsule(a, b, width / 2));
    }
  } else add(outline(shape));
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

export function buildPcbCopper(kit: SceneKit, items: readonly CopperItem[], drills: readonly PcbDrill[]): Group {
  const group = new Group();
  group.name = "PCB copper";
  const materials = {
    top: kit.standard("pcb-copper-top", {color: PCB_TOP_COPPER, metalness: 0.58, roughness: 0.4}),
    bottom: kit.standard("pcb-copper-bottom", {color: PCB_BOTTOM_COPPER, metalness: 0.58, roughness: 0.4}),
  };
  for (const {place, shape, side} of items) {
    const mesh = new Mesh(pcbCopperGeometry(kit.frame, shape, side, drills), materials[side]);
    mesh.name = `${side} ${"wire" in place ? "trace" : "via" in place ? "via pad" : "pad"}`;
    if ("wire" in place) mesh.userData.traceIndex = place.wire;
    mesh.receiveShadow = true;
    group.add(mesh);
  }
  return group;
}

/** Copper lining only in plated holes; mounting holes are never included. */
export function buildPcbPlating(kit: SceneKit, drills: readonly PcbDrill[]): Group {
  const group = new Group();
  group.name = "PCB hole plating";
  const material = kit.standard("pcb-plating", {color: PCB_TOP_COPPER, metalness: 0.68, roughness: 0.4, side: BackSide});
  const bores = new Map<number, Vector3[]>();
  for (const {x, z, radius, kind} of drills) {
    if (kind === "mounting") continue;
    let positions = bores.get(radius);
    if (!positions) bores.set(radius, positions = []);
    const [sceneX, sceneZ] = copperToScene(kit.frame, [x, z]);
    positions.push(new Vector3(sceneX, BOARD_BOTTOM_Y / 2, sceneZ));
  }
  for (const [radius, positions] of bores) {
    const lining = radius - 0.002;
    // Align the sleeve's vertices with the drill contour.
    const bore = new CylinderGeometry(lining, lining, BOARD_THICKNESS, BORE_SIDES, 1, true).rotateY(Math.PI / 2);
    group.add(instanced(bore, material, positions));
  }
  return group;
}

/** The bare wire put through a home-etched via, not the annular pads etched around it. */
export function buildPcbViaWire(kit: SceneKit, at: GridPos, diameter: number): Mesh {
  const material = kit.metal("solder");
  const radius = Math.min(diameter * 0.4, 0.3);
  const mesh = new Mesh(new CylinderGeometry(radius, radius, BOARD_THICKNESS + 0.8, 12), material);
  const [x, z] = copperToScene(kit.frame, mmOf(at));
  mesh.name = "PCB via wire";
  mesh.position.set(x, BOARD_BOTTOM_Y / 2, z);
  mesh.castShadow = mesh.receiveShadow = true;
  return mesh;
}
