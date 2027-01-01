import type {FabMark, FabPoint, FabPreviewLayer} from "../../board-render";
import {mmToMil} from "../../project-file/pcb/rules";

export type Face = "top" | "bottom" | "both";
// A point the geometry only reads, so a copper shape's readonly points fit as they are.
export type XY = readonly [number, number];
export interface FabBounds {left: number; right: number; bottom: number; top: number}
export interface FabViewBox {x: number; y: number; width: number; height: number}

const layerOrder: Record<FabPreviewLayer["kind"], number> = {other: 0, copper: 1, mask: 2, silk: 3, outline: 4, drill: 5};

// All layers are seen from the top, like the files; changing faces never moves the origin.
export function visibleFabLayers(layers: FabPreviewLayer[], face: Face, hidden: ReadonlySet<string>): FabPreviewLayer[] {
  return layers.filter(layer => !hidden.has(layer.name) && (face === "both" || layer.side === "both" || layer.side === face))
    .sort((a, b) => layerOrder[a.kind] - layerOrder[b.kind] || Number(a.side === "top") - Number(b.side === "top"));
}

export function fabBounds(layers: readonly FabPreviewLayer[]): FabBounds | undefined {
  let left = Infinity, right = -Infinity, bottom = Infinity, top = -Infinity;
  const add = ([x, y]: FabPoint, halfX: number, halfY: number) => {
    left = Math.min(left, x - halfX);
    right = Math.max(right, x + halfX);
    bottom = Math.min(bottom, y - halfY);
    top = Math.max(top, y + halfY);
  };
  for (const {marks} of layers) {
    for (const mark of marks) {
      if (mark.kind === "region") {
        for (const contour of mark.contours) for (const at of contour) add(at, 0, 0);
      } else {
        const {width, height} = mark.aperture;
        if (mark.kind === "flash") add(mark.at, width / 2, height / 2);
        else for (const at of mark.points) add(at, width / 2, height / 2);
      }
    }
  }
  return Number.isFinite(left) ? {left, right, top, bottom} : undefined;
}

// SVG's Y points down. Only the SVG frame and pointer use that coordinate system.
export function fitFabView(bounds?: FabBounds): FabViewBox {
  if (!bounds) return {x: -5, y: -5, width: 10, height: 10};
  const {left, right, top, bottom} = bounds;
  const width = right - left, height = top - bottom;
  const margin = Math.max(0.5, Math.max(width, height) * 0.06);
  return {x: left - margin, y: -top - margin, width: width + 2 * margin, height: height + 2 * margin};
}

export function zoomFabView(view: FabViewBox, fit: FabViewBox, [x, y]: FabPoint, factor: number): FabViewBox {
  const width = Math.max(fit.width / 100, Math.min(view.width * factor, fit.width * 12));
  const scale = width / view.width;
  return {x: x - (x - view.x) * scale, y: y - (y - view.y) * scale, width, height: view.height * scale};
}

export function fabDistance(a: FabPoint, b: FabPoint): {mm: number; mil: number} {
  const mm = Math.hypot(b[0] - a[0], b[1] - a[1]);
  return {mm, mil: mmToMil(mm)};
}

export function nearestOnSegment([x, y]: XY, a: XY, b: XY): FabPoint {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const length = dx * dx + dy * dy;
  const t = length ? Math.min(1, Math.max(0, ((x - a[0]) * dx + (y - a[1]) * dy) / length)) : 0;
  return [a[0] + t * dx, a[1] + t * dy];
}

// The Gerber writer emits silkscreen as circular flashes and circular-pen strokes.
export function silkAt(mark: FabMark, point: FabPoint, reach: number): boolean {
  if (!mark.dark || mark.kind === "region") return false;
  const radius = mark.aperture.width / 2 + reach;
  if (mark.kind === "flash") return Math.hypot(point[0] - mark.at[0], point[1] - mark.at[1]) <= radius;
  for (let i = 1; i < mark.points.length; i++) {
    const at = nearestOnSegment(point, mark.points[i - 1], mark.points[i]);
    if (Math.hypot(point[0] - at[0], point[1] - at[1]) <= radius) return true;
  }
  return false;
}
