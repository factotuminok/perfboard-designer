import type {FabMark, FabPoint, FabPreviewLayer, PreviewAperture} from "./read-fab";

export interface FabIssue {file: string; line: number; message: string}
interface PlotBudget {points: number; marks: number}

export const INCH_MM = 25.4;
export const MAX_COMMAND = 4096;
// Geometry beyond this range is not a usable PCB preview. Keep numeric input and arc expansion bounded.
const MAX_MM = 100_000;
const MAX_ISSUES = 64;

export class PreviewFile {
  private issueCount = 0;
  private lastStroke?: Extract<FabMark, {kind: "stroke"}>;
  stopped = false;

  constructor(readonly layer: FabPreviewLayer, private readonly issues: FabIssue[], private readonly budget: PlotBudget) {}

  issue(line: number, message: string) {
    if (this.issueCount < MAX_ISSUES) this.issues.push({file: this.layer.name, line, message});
    else if (this.issueCount === MAX_ISSUES) this.issues.push({file: this.layer.name, line, message: "Further issues in this file were omitted."});
    this.issueCount++;
  }

  stop(line: number, message: string) {
    this.issue(line, message);
    this.stopped = true;
  }

  fileFunction(value: string) {
    const [kind, ...attrs] = value.toLowerCase().split(",").map(item => item.trim());
    const side = attrs.find(item => item === "top" || item === "bot" || item === "bottom" || item === "inr");
    this.layer.side = side === "top" ? "top" : side === "bot" || side === "bottom" ? "bottom" : "both";
    switch (kind) {
      case "copper": this.layer.kind = "copper"; break;
      case "soldermask": this.layer.kind = "mask"; break;
      case "legend": this.layer.kind = "silk"; break;
      case "profile": this.layer.kind = "outline"; break;
      case "plated": case "nonplated": this.layer.kind = "drill"; break;
      default: this.layer.kind = "other";
    }
  }

  breakStroke() { this.lastStroke = undefined; }

  reserve(line: number, points: number, marks = 0): boolean {
    if (points > this.budget.points || marks > this.budget.marks) {
      this.stop(line, "Fabrication geometry limit exceeded; the layer is incomplete.");
      return false;
    }
    this.budget.points -= points;
    this.budget.marks -= marks;
    return true;
  }

  flash(line: number, at: FabPoint, aperture: PreviewAperture, dark: boolean) {
    this.breakStroke();
    if (this.reserve(line, 1, 1)) this.layer.marks.push({kind: "flash", at, aperture, dark});
  }

  stroke(line: number, points: FabPoint[], aperture: PreviewAperture, dark: boolean) {
    const last = this.lastStroke;
    if (last && last.aperture === aperture && last.dark === dark && samePoint(last.points[last.points.length - 1], points[0])) {
      if (this.reserve(line, points.length - 1)) {
        for (let i = 1; i < points.length; i++) last.points.push(points[i]);
      }
    } else if (this.reserve(line, points.length, 1)) {
      this.lastStroke = {kind: "stroke", points, aperture, dark};
      this.layer.marks.push(this.lastStroke);
    }
  }

  region(line: number, contours: FabPoint[][], dark: boolean) {
    this.breakStroke();
    if (this.reserve(line, 0, 1)) this.layer.marks.push({kind: "region", contours, dark});
  }
}

export type Digits = readonly [whole: number, fraction: number];
export interface CoordinateFormat {
  mm: number;
  x: Digits;
  y: Digits;
  omit: "leading" | "trailing" | "none";
  incremental: boolean;
}

export const DECIMAL = "[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)";
export const bounded = (mm: number) => Math.abs(mm) <= MAX_MM;
export const samePoint = (a: FabPoint, b: FabPoint) => a[0] === b[0] && a[1] === b[1];
export const circle = (diameter: number): PreviewAperture => ({shape: "C", width: diameter, height: diameter});

export function coordinate(word: string, format: CoordinateFormat, [whole, fraction]: Digits): number {
  let value = Number(word);
  if (!word.includes(".")) {
    const length = word.length - (word[0] === "-" || word[0] === "+" ? 1 : 0);
    const missing = whole + fraction - length;
    if (missing < 0 || (missing > 0 && format.omit === "none")) return NaN;
    value *= 10 ** ((format.omit === "trailing" ? missing : 0) - fraction);
  }
  return value * format.mm || (value === 0 && format.mm ? 0 : NaN);
}

export function positionOf(x: string | undefined, y: string | undefined, from: FabPoint | undefined, format: CoordinateFormat): FabPoint | undefined {
  if (!format.mm) return;
  const nx = x === undefined ? 0 : coordinate(x, format, format.x);
  const ny = y === undefined ? 0 : coordinate(y, format, format.y);
  const at: FabPoint = format.incremental
    ? [(from?.[0] ?? NaN) + nx, (from?.[1] ?? NaN) + ny]
    : [x === undefined ? from?.[0] ?? NaN : nx, y === undefined ? from?.[1] ?? NaN : ny];
  if (bounded(at[0]) && bounded(at[1])) return at;
}

type Arc = {center: FabPoint; start: number; sweep: number; r0: number; r1: number};
const TAU = 2 * Math.PI;
const ARC_TOLERANCE_MM = 0.005; // The start and end radii can differ slightly after coordinate rounding.

function arcAbout(from: FabPoint, to: FabPoint, center: FabPoint, clockwise: boolean, maxSweep: number): Arc | undefined {
  const [cx, cy] = center;
  const ax = from[0] - cx, ay = from[1] - cy;
  const bx = to[0] - cx, by = to[1] - cy;
  const r0 = Math.hypot(ax, ay), r1 = Math.hypot(bx, by);
  if (!r0 || !r1 || Math.abs(r0 - r1) > ARC_TOLERANCE_MM) return;
  let sweep = samePoint(from, to) ? TAU : Math.atan2(ax * by - ay * bx, ax * bx + ay * by) * (clockwise ? -1 : 1);
  if (sweep < 0) sweep += TAU;
  const angleSlop = Math.min(0.01, ARC_TOLERANCE_MM / r0);
  if (!sweep || sweep > maxSweep + angleSlop) return;
  return {center, start: Math.atan2(ay, ax), sweep: clockwise ? -sweep : sweep, r0, r1};
}

function arcPoints(arc: Arc, from: FabPoint, to: FabPoint): FabPoint[] {
  // 2*r*sin(angle/4)^2 is the chord's sagitta. Leave room for the rounding tolerance
  // of the endpoint radii, and keep at least four legs in a complete circle.
  const limit = Math.min(Math.PI / 2, 4 * Math.asin(Math.sqrt(0.014 / (2 * Math.max(arc.r0, arc.r1)))) || Math.PI / 2);
  const count = Math.ceil(Math.abs(arc.sweep) / limit);
  const points: FabPoint[] = [from];
  for (let i = 1; i < count; i++) {
    const t = i / count;
    const angle = arc.start + arc.sweep * t;
    const r = arc.r0 + (arc.r1 - arc.r0) * t;
    points.push([arc.center[0] + r * Math.cos(angle), arc.center[1] + r * Math.sin(angle)]);
  }
  points.push(to);
  return points;
}

export function offsetArc(from: FabPoint, to: FabPoint, i: number, j: number, clockwise: boolean, mode: "single" | "multi" | "drill"): FabPoint[] | undefined {
  if (!bounded(i) || !bounded(j)) return;
  if (mode !== "single") {
    const arc = arcAbout(from, to, [from[0] + i, from[1] + j], clockwise, mode === "multi" ? TAU : Math.PI);
    if (arc) return arcPoints(arc, from, to);
  } else {
    // In single-quadrant Gerber arcs I/J are magnitudes. Pick the valid centre with the least radial error.
    let best: Arc | undefined;
    for (const x of [i, -i]) for (const y of [j, -j]) {
      const arc = arcAbout(from, to, [from[0] + x, from[1] + y], clockwise, Math.PI / 2);
      if (arc && (!best || Math.abs(arc.r0 - arc.r1) < Math.abs(best.r0 - best.r1))) best = arc;
    }
    if (best) return arcPoints(best, from, to);
  }
}

export function radiusArc(from: FabPoint, to: FabPoint, radius: number, clockwise: boolean): FabPoint[] | undefined {
  const dx = to[0] - from[0], dy = to[1] - from[1];
  const half = Math.hypot(dx, dy) / 2;
  if (!half || !bounded(radius) || radius < half) return;
  const normal = Math.sqrt((radius - half) * (radius + half)) / (2 * half) * (clockwise ? -1 : 1);
  const center: FabPoint = [(from[0] + to[0]) / 2 - dy * normal, (from[1] + to[1]) / 2 + dx * normal];
  const arc = arcAbout(from, to, center, clockwise, Math.PI);
  if (arc) return arcPoints(arc, from, to);
}
