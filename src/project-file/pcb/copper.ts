// Copper as shapes, in millimetres: the one place an etched PCB's pads, vias and traces are given a size
// and a distance between them. The nets (nets.ts) join what touches, the board checks (board-checks.ts)
// find what's too close, and the printer and Gerber export draw the same shapes, so they can't disagree
// about where copper is. Pure, like the rest of src/project-file/: no drawing, no editor state.
//
// A shape is one of three things: a round pad (or a via), a rectangle (a square pad, a surface-mount
// pad) and a stroke (a trace: a line of straight legs `width` wide, its joins and its ends round).
// Each is a skeleton (a point, a polyline, a rectangle) thickened by a radius, which is what makes their
// distance one small calculation.

// A grid unit (one hole's pitch) is 2.54 mm: a place [col, row], half steps too, as millimetres.
export const MM_PER_GRID = 2.54;

// How close, in mm (a nanometre), copper has to be to count as touching, so that a sum of floating
// point steps along a half-grid trace can't make two traces that meet apart.
export const TOUCH_MM = 1e-6;

export type Point = readonly [number, number];

export type CopperShape =
  | {kind: "round"; x: number; y: number; radius: number}
  | {kind: "rect"; left: number; top: number; right: number; bottom: number}
  | {kind: "stroke"; points: Point[]; width: number};

// A place on the grid as millimetres from the board's top-left hole.
export const mmOf = (at: readonly number[]): Point => [at[0] * MM_PER_GRID, at[1] * MM_PER_GRID];

// A round pad or via of this diameter (mm), centred on a place.
export function roundPad(at: readonly number[], diameter: number): CopperShape {
  const [x, y] = mmOf(at);
  return {kind: "round", x, y, radius: diameter / 2};
}

// A rectangle `across` mm wide and `down` mm tall (its sides along the board's axes), centred on a place.
export function rectPad(at: readonly number[], across: number, down: number): CopperShape {
  const [x, y] = mmOf(at);
  return {kind: "rect", left: x - across / 2, top: y - down / 2, right: x + across / 2, bottom: y + down / 2};
}

// A square pad `size` mm each way.
export const squarePad = (at: readonly number[], size: number): CopperShape => rectPad(at, size, size);

// A trace along these places (its corners, in order), `width` mm wide.
export function traceShape(points: readonly (readonly number[])[], width: number): CopperShape {
  return {kind: "stroke", points: points.map(mmOf), width};
}

// A box in grid units (a part's body), as copper's rectangle.
export function boxShape(box: {left: number; top: number; right: number; bottom: number}): CopperShape {
  return {
    kind: "rect", left: box.left * MM_PER_GRID, top: box.top * MM_PER_GRID, right: box.right * MM_PER_GRID, bottom: box.bottom * MM_PER_GRID,
  };
}

export interface CopperBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export function copperBounds(shape: CopperShape): CopperBounds {
  switch (shape.kind) {
  case "round":
    return {left: shape.x - shape.radius, top: shape.y - shape.radius, right: shape.x + shape.radius, bottom: shape.y + shape.radius};
  case "rect":
    return {left: shape.left, top: shape.top, right: shape.right, bottom: shape.bottom};
  case "stroke": {
    const reach = shape.width / 2;
    const xs = shape.points.map(p => p[0]), ys = shape.points.map(p => p[1]);
    return {left: Math.min(...xs) - reach, top: Math.min(...ys) - reach, right: Math.max(...xs) + reach, bottom: Math.max(...ys) + reach};
  }
  }
}

type Segment = readonly [number, number, number, number];

// The skeleton of a shape and how far its copper reaches from it: a round pad is a point with a radius, a
// trace its polyline with half its width, a rectangle itself with none.
interface Core {
  segments: Segment[];
  rect?: CopperBounds;
  radius: number;
}

function coreOf(shape: CopperShape): Core {
  switch (shape.kind) {
  case "round":
    return {segments: [[shape.x, shape.y, shape.x, shape.y]], radius: shape.radius};
  case "rect":
    return {segments: [], rect: shape, radius: 0};
  case "stroke": {
    const {points} = shape;
    const segments: Segment[] = points.length > 1
      ? points.slice(1).map((to, i) => [points[i][0], points[i][1], to[0], to[1]] as const)
      : [[points[0][0], points[0][1], points[0][0], points[0][1]]];
    return {segments, radius: shape.width / 2};
  }
  }
}

function pointToSegment(px: number, py: number, [ax, ay, bx, by]: Segment): number {
  const dx = bx - ax, dy = by - ay;
  const length2 = dx * dx + dy * dy;
  const along = length2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / length2)) : 0;
  return Math.hypot(px - (ax + along * dx), py - (ay + along * dy));
}

const orient = (ax: number, ay: number, bx: number, by: number, cx: number, cy: number) => (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);

// Two segments' least distance: nothing if they cross, else the least from an end of one to the other.
function segmentToSegment(a: Segment, b: Segment): number {
  const o1 = orient(a[0], a[1], a[2], a[3], b[0], b[1]), o2 = orient(a[0], a[1], a[2], a[3], b[2], b[3]);
  const o3 = orient(b[0], b[1], b[2], b[3], a[0], a[1]), o4 = orient(b[0], b[1], b[2], b[3], a[2], a[3]);
  if (o1 * o2 < 0 && o3 * o4 < 0) return 0;
  return Math.min(pointToSegment(a[0], a[1], b), pointToSegment(a[2], a[3], b), pointToSegment(b[0], b[1], a), pointToSegment(b[2], b[3], a));
}

const inside = (rect: CopperBounds, x: number, y: number) => x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;

const edgesOf = ({left, top, right, bottom}: CopperBounds): Segment[] =>
  [[left, top, right, top], [right, top, right, bottom], [right, bottom, left, bottom], [left, bottom, left, top]];

// The least distance between two skeletons (no radius): nothing where they meet or one lies in the other.
function skeletonDistance(a: Core, b: Core): number {
  if (a.rect && b.rect) {
    if (inside(a.rect, b.rect.left, b.rect.top) || inside(b.rect, a.rect.left, a.rect.top)) return 0;
    return least(edgesOf(a.rect), edgesOf(b.rect));
  }
  if (a.rect || b.rect) {
    const [rect, line] = a.rect ? [a.rect, b.segments] : [b.rect as CopperBounds, a.segments];
    if (line.some(([x, y, x2, y2]) => inside(rect, x, y) || inside(rect, x2, y2))) return 0;
    return least(edgesOf(rect), line);
  }
  return least(a.segments, b.segments);
}

function least(as: Segment[], bs: Segment[]): number {
  let best = Infinity;
  for (const a of as) for (const b of bs) best = Math.min(best, segmentToSegment(a, b));
  return best;
}

// How far apart the copper of two shapes is at the closest, in mm: nothing (0) where it touches or
// overlaps. A trace's round joins and ends count, so two parallel traces `width` apart centre to centre
// are 0 apart.
export function copperDistance(a: CopperShape, b: CopperShape): number {
  const [ca, cb] = [coreOf(a), coreOf(b)];
  return Math.max(0, skeletonDistance(ca, cb) - ca.radius - cb.radius);
}

// Whether two shapes' copper touches or overlaps (TOUCH_MM).
export const copperTouches = (a: CopperShape, b: CopperShape) => copperDistance(a, b) <= TOUCH_MM;

// Every pair of shapes (by index, the lower first, in order) whose bounding boxes are within `margin` mm of
// each other: the pairs worth measuring exactly, found without comparing every shape with every other.
export function nearbyPairs(shapes: CopperShape[], margin: number): [number, number][] {
  const cell = 5 * MM_PER_GRID;
  const bounds = shapes.map(copperBounds);
  const cells = new Map<string, number[]>();
  const pairs = new Set<number>();
  const count = shapes.length;
  bounds.forEach((box, i) => {
    const [x0, x1] = [Math.floor((box.left - margin) / cell), Math.floor((box.right + margin) / cell)];
    const [y0, y1] = [Math.floor((box.top - margin) / cell), Math.floor((box.bottom + margin) / cell)];
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        const key = `${x},${y}`;
        const here = cells.get(key);
        if (!here) {
          cells.set(key, [i]);
          continue;
        }
        for (const j of here) {
          const other = bounds[j];
          if (box.left - margin <= other.right && other.left - margin <= box.right
            && box.top - margin <= other.bottom && other.top - margin <= box.bottom) pairs.add(j * count + i);
        }
        here.push(i);
      }
    }
  });
  return [...pairs].sort((a, b) => a - b).map(pair => [Math.floor(pair / count), pair % count] as [number, number]);
}
