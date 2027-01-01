import type {FabMark, FabPoint, PreviewAperture} from "../../board-render";

// A layer's marks as SVG path data, for the preview. The fabrication files have Y up, SVG's Y points down,
// so every Y is negated here and nowhere else (fabBounds()/fitFabView() do the same for the view box).
// Marks are drawn in runs of one polarity, in order, so a clear mark can cut what the dark ones before it drew.

export interface StrokePath {
  width: number;
  cap: "round" | "square";
  d: string;
}
export interface MarkRun {
  dark: boolean;
  // Flashes: one path, all wound the same way so overlaps stay filled, with an aperture's hole wound the other way.
  fill: string;
  // Regions: their contours, filled even-odd so an inner contour is a hole.
  regions: string;
  strokes: StrokePath[];
}

const n = (value: number) => String(Math.round(value * 1e4) / 1e4);

function flashPath([x, y]: FabPoint, {shape, width, height, hole}: PreviewAperture): string {
  const cy = -y;
  let d: string;
  if (shape === "C") {
    const r = width / 2;
    d = `M${n(x - r)} ${n(cy)}a${n(r)} ${n(r)} 0 1 0 ${n(width)} 0a${n(r)} ${n(r)} 0 1 0 ${n(-width)} 0z`;
  } else if (shape === "R") {
    d = `M${n(x - width / 2)} ${n(cy - height / 2)}h${n(width)}v${n(height)}h${n(-width)}z`;
  } else if (width >= height) {
    const r = height / 2;
    d = `M${n(x - width / 2 + r)} ${n(cy - r)}h${n(width - height)}a${n(r)} ${n(r)} 0 0 1 0 ${n(height)}h${n(height - width)}a${n(r)} ${n(r)} 0 0 1 0 ${n(-height)}z`;
  } else {
    const r = width / 2;
    d = `M${n(x - r)} ${n(cy - height / 2 + r)}a${n(r)} ${n(r)} 0 0 1 ${n(width)} 0v${n(height - width)}a${n(r)} ${n(r)} 0 0 1 ${n(-width)} 0z`;
  }
  if (hole) {
    const r = hole / 2;
    d += `M${n(x - r)} ${n(cy)}a${n(r)} ${n(r)} 0 1 1 ${n(hole)} 0a${n(r)} ${n(r)} 0 1 1 ${n(-hole)} 0z`;
  }
  return d;
}

const polyline = (points: readonly FabPoint[]) => points.map(([x, y], i) => `${i ? "L" : "M"}${n(x)} ${n(-y)}`).join("");

// A mark's runs: consecutive marks of one polarity share a run.
export function markRuns(marks: readonly FabMark[]): MarkRun[] {
  const runs: MarkRun[] = [];
  const widths = new Map<string, StrokePath>();
  let run: MarkRun | undefined;
  for (const mark of marks) {
    if (!run || run.dark !== mark.dark) {
      run = {dark: mark.dark, fill: "", regions: "", strokes: []};
      runs.push(run);
      widths.clear();
    }
    if (mark.kind === "flash") {
      run.fill += flashPath(mark.at, mark.aperture);
    } else if (mark.kind === "region") {
      for (const contour of mark.contours) if (contour.length) run.regions += `${polyline(contour)}Z`;
    } else {
      const {width, shape} = mark.aperture;
      const cap = shape === "R" ? "square" : "round";
      const key = `${cap}${width}`;
      let stroke = widths.get(key);
      if (!stroke) {
        stroke = {width, cap, d: ""};
        widths.set(key, stroke);
        run.strokes.push(stroke);
      }
      // A one-point stroke is a dot under round caps.
      stroke.d += mark.points.length === 1 ? `${polyline(mark.points)}h0` : polyline(mark.points);
    }
  }
  return runs;
}
