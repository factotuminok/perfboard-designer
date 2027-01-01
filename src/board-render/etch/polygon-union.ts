// The outline of what a set of convex polygons cover together, for the etch pattern: copper is drawn as its
// outline (so a pad, the traces on it and a drill dot are one shape) and the photo-negative's film is a black
// field with that outline cut out of it. Pure geometry, in mm; no drawing.
//
// Every shape of an etched board is convex (a pad, a rectangle, a trace's leg as a capsule), which keeps this
// small: the boundary of the union is each polygon's own edges, less the stretches that lie inside another
// polygon. A stretch lying along another polygon's edge is kept once (the polygon first in the list keeps it)
// where both cover the same side of it, and dropped where they cover opposite sides (they only touch). What is
// left is chained into closed loops. Deterministic: the same polygons in the same order give the same loops.

export type Pt = readonly [number, number];
// A polygon's corners in order; the loops it makes have the covered side to the left of each edge (counter-
// clockwise as the numbers go, whichever way y points) and a hole the other way round.
export type Loop = Pt[];

// How near, in mm, counts as on a line or at a point: a nanometre-ish for lines, a tenth of a micrometre to join ends.
const ON_LINE = 1e-7;
const JOIN = 1e-5;
const MIN_PIECE = 1e-9;

const area = (loop: readonly Pt[]): number => {
  let sum = 0;
  for (let i = 0; i < loop.length; i++) {
    const [x1, y1] = loop[i], [x2, y2] = loop[(i + 1) % loop.length];
    sum += x1 * y2 - x2 * y1;
  }
  return sum / 2;
};

interface Poly {
  points: Pt[];
  left: number;
  top: number;
  right: number;
  bottom: number;
}

function polyOf(loop: Loop): Poly {
  const points = area(loop) < 0 ? [...loop].reverse() : loop.slice();
  const xs = points.map(p => p[0]), ys = points.map(p => p[1]);
  return {points, left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys)};
}

// The part of the edge a→b (as fractions of it) inside the convex polygon `of`, or nothing; `along` says it runs
// along one of the polygon's edges, and in which direction (1: the same way, −1: the other).
function inside(a: Pt, b: Pt, of: Poly): {from: number; to: number; along: 0 | 1 | -1} | undefined {
  let from = 0, to = 1;
  let along: 0 | 1 | -1 = 0;
  const {points} = of;
  for (let j = 0; j < points.length; j++) {
    const [cx, cy] = points[j], [dx, dy] = points[(j + 1) % points.length];
    const ex = dx - cx, ey = dy - cy;
    const length = Math.hypot(ex, ey);
    if (!length) continue;
    // Distance from the edge's line, positive on the covered side.
    const f0 = (ex * (a[1] - cy) - ey * (a[0] - cx)) / length;
    const f1 = (ex * (b[1] - cy) - ey * (b[0] - cx)) / length;
    if (Math.abs(f0) <= ON_LINE && Math.abs(f1) <= ON_LINE) {
      along = (b[0] - a[0]) * ex + (b[1] - a[1]) * ey > 0 ? 1 : -1;
      continue;
    }
    if (f0 < -ON_LINE && f1 < -ON_LINE) return undefined;
    if (f0 > ON_LINE && f1 > ON_LINE) continue;
    const at = f0 / (f0 - f1);
    if (f0 < f1) from = Math.max(from, at);
    else to = Math.min(to, at);
    if (to - from <= MIN_PIECE) return undefined;
  }
  return to - from > MIN_PIECE ? {from, to, along} : undefined;
}

interface Piece {
  from: Pt;
  to: Pt;
}

// The outline of the union of these polygons (each a closed convex loop, either way round), as loops. Each
// loop is one outer edge of what they cover together, or one hole in it.
export function unionOutline(loops: readonly Loop[]): Loop[] {
  const polys = loops.filter(loop => loop.length >= 3 && Math.abs(area(loop)) > 1e-12).map(polyOf);
  const cell = 8;
  const grid = new Map<string, number[]>();
  polys.forEach((poly, i) => {
    for (let x = Math.floor(poly.left / cell); x <= Math.floor(poly.right / cell); x++) {
      for (let y = Math.floor(poly.top / cell); y <= Math.floor(poly.bottom / cell); y++) {
        const key = `${x},${y}`;
        const here = grid.get(key);
        if (here) here.push(i);
        else grid.set(key, [i]);
      }
    }
  });

  const pieces: Piece[] = [];
  polys.forEach((poly, i) => {
    const near = new Set<number>();
    for (let x = Math.floor(poly.left / cell); x <= Math.floor(poly.right / cell); x++) {
      for (let y = Math.floor(poly.top / cell); y <= Math.floor(poly.bottom / cell); y++) {
        for (const j of grid.get(`${x},${y}`) ?? []) {
          const other = polys[j];
          if (j !== i && other.left <= poly.right + ON_LINE && poly.left <= other.right + ON_LINE
            && other.top <= poly.bottom + ON_LINE && poly.top <= other.bottom + ON_LINE) near.add(j);
        }
      }
    }
    const others = [...near].sort((a, b) => a - b);
    const {points} = poly;
    for (let k = 0; k < points.length; k++) {
      const a = points[k], b = points[(k + 1) % points.length];
      // The stretches of this edge covered by another polygon, which are not part of the outline.
      const covered: [number, number][] = [];
      for (const j of others) {
        const cut = inside(a, b, polys[j]);
        if (!cut) continue;
        // Along another's edge: covered only if it doesn't cover the same side, or another polygon keeps it.
        if (cut.along === 0 || cut.along === -1 || j < i) covered.push([cut.from, cut.to]);
      }
      covered.sort((p, q) => p[0] - q[0]);
      let start = 0;
      const at = (t: number): Pt => t <= 0 ? a : t >= 1 ? b : [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
      for (const [from, to] of covered) {
        if (from - start > MIN_PIECE) pieces.push({from: at(start), to: at(from)});
        start = Math.max(start, to);
      }
      if (1 - start > MIN_PIECE) pieces.push({from: at(start), to: at(1)});
    }
  });

  return chain(pieces);
}

// The pieces joined end to start into closed loops.
function chain(pieces: Piece[]): Loop[] {
  const size = 1e-3;
  const key = (x: number, y: number) => `${Math.floor(x / size)},${Math.floor(y / size)}`;
  const starts = new Map<string, number[]>();
  pieces.forEach((piece, i) => {
    const k = key(piece.from[0], piece.from[1]);
    const here = starts.get(k);
    if (here) here.push(i);
    else starts.set(k, [i]);
  });
  const used = new Array<boolean>(pieces.length).fill(false);
  const next = (point: Pt): number => {
    let best = -1, bestGap = JOIN;
    const [cx, cy] = [Math.floor(point[0] / size), Math.floor(point[1] / size)];
    for (let x = cx - 1; x <= cx + 1; x++) {
      for (let y = cy - 1; y <= cy + 1; y++) {
        for (const i of starts.get(`${x},${y}`) ?? []) {
          if (used[i]) continue;
          const gap = Math.hypot(pieces[i].from[0] - point[0], pieces[i].from[1] - point[1]);
          if (gap <= bestGap) {
            best = i;
            bestGap = gap;
          }
        }
      }
    }
    return best;
  };

  const loops: Loop[] = [];
  for (let seed = 0; seed < pieces.length; seed++) {
    if (used[seed]) continue;
    used[seed] = true;
    const loop: Pt[] = [pieces[seed].from];
    let end = pieces[seed].to;
    for (;;) {
      if (Math.hypot(end[0] - loop[0][0], end[1] - loop[0][1]) <= JOIN) break;
      const following = next(end);
      if (following < 0) break;
      used[following] = true;
      loop.push(pieces[following].from);
      end = pieces[following].to;
    }
    if (loop.length >= 3) loops.push(loop);
  }
  return loops;
}

// A regular polygon `sides` round a centre, counter-clockwise.
export function circleLoop(x: number, y: number, radius: number, sides = 64): Loop {
  const loop: Pt[] = [];
  for (let i = 0; i < sides; i++) {
    const angle = 2 * Math.PI * i / sides;
    loop.push([x + radius * Math.cos(angle), y + radius * Math.sin(angle)]);
  }
  return loop;
}

export function rectLoop(left: number, top: number, right: number, bottom: number): Loop {
  return [[left, top], [right, top], [right, bottom], [left, bottom]];
}

// The shape of a line from one point to another drawn with a round pen `radius` wide each side: a rectangle
// with a half circle on each end. `sides` is the corners in each half circle.
export function capsuleLoop(x1: number, y1: number, x2: number, y2: number, radius: number, sides = 8): Loop {
  if (Math.hypot(x2 - x1, y2 - y1) < 1e-9) return circleLoop(x1, y1, radius, sides * 2);
  const heading = Math.atan2(y2 - y1, x2 - x1);
  const loop: Pt[] = [];
  for (let i = 0; i <= sides; i++) {
    const angle = heading - Math.PI / 2 + Math.PI * i / sides;
    loop.push([x2 + radius * Math.cos(angle), y2 + radius * Math.sin(angle)]);
  }
  for (let i = 0; i <= sides; i++) {
    const angle = heading + Math.PI / 2 + Math.PI * i / sides;
    loop.push([x1 + radius * Math.cos(angle), y1 + radius * Math.sin(angle)]);
  }
  return loop;
}
