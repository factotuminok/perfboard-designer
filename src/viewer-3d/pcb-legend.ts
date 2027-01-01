import {BufferGeometry, Float32BufferAttribute, Group, Mesh} from "three";
import {PCB_SILK_COLOR, SILK_PEN_MM, type SilkGeometry, type SilkMark} from "../board-render";
import type {CopperShape, Point} from "../project-file/pcb/copper";
import type {CopperSide} from "../project-file/pcb/pcb-copper";
import {ink, type SceneKit} from "./scene-kit";
import {pcbCopperGeometry, pcbFace} from "./pcb-copper";

// An etched PCB's component legend printed on its solder mask, as the board house makes it: the same marks the
// Gerber files and the 2D board draw (board-render's `silkGeometry()`, handed in), each a flat ribbon the silkscreen
// pen wide lying just over the copper. One mesh a side. The bottom's marks are the bottom silkscreen's as the
// Gerber files have them, seen from the top, so lying at their own places on the bottom face they read right from below.

// How far the ink lies over the copper's face, mm; the material's polygon offset settles what depth can't.
const INK_LIFT = 0.02;

// A mark as copper shapes, which `pcbCopperGeometry()` turns into flat geometry: a run of legs is a stroke, a dot a round.
function shapesOf(mark: SilkMark): CopperShape[] {
  if (mark.kind === "dot") return [{kind: "round", x: mark.x, y: mark.y, radius: mark.diameter / 2}];
  const [first] = mark.points;
  // A run of points that is one point over and over is a dot in a round pen's width.
  if (mark.points.every(([x, y]) => x === first[0] && y === first[1])) return [{kind: "round", x: first[0], y: first[1], radius: SILK_PEN_MM / 2}];
  return [{kind: "stroke", points: mark.points as Point[], width: SILK_PEN_MM}];
}

// The geometries joined into one.
function joined(geometries: BufferGeometry[]): BufferGeometry {
  const positions: number[] = [], indices: number[] = [];
  for (const geometry of geometries) {
    const base = positions.length / 3;
    for (const value of geometry.getAttribute("position").array) positions.push(value);
    for (const index of geometry.index?.array ?? []) indices.push(base + index);
    geometry.dispose();
  }
  const merged = new BufferGeometry();
  merged.setAttribute("position", new Float32BufferAttribute(positions, 3));
  merged.setIndex(indices);
  merged.computeVertexNormals();
  return merged;
}

/** The legend of a PCB, a group of a mesh for each side that has marks (none for a board without parts). */
export function buildPcbLegend(kit: SceneKit, silk: SilkGeometry): Group {
  const group = new Group();
  group.name = "PCB legend";
  const material = kit.standard("pcb-silk", {
    color: ink(PCB_SILK_COLOR), roughness: 0.55, envMapIntensity: 0.75,
    polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4,
  });
  for (const side of ["top", "bottom"] as CopperSide[]) {
    const marks = silk[side];
    if (!marks.length) continue;
    const y = side === "top" ? pcbFace(side) + INK_LIFT : pcbFace(side) - INK_LIFT;
    const mesh = new Mesh(joined(marks.flatMap(shapesOf).map(shape => pcbCopperGeometry(kit.frame, shape, side, [], y))), material);
    mesh.name = `${side} legend`;
    mesh.receiveShadow = true;
    group.add(mesh);
  }
  return group;
}
