import type {FabPoint, PreviewAperture} from "./read-fab";
import {
  bounded, circle, coordinate, DECIMAL, INCH_MM, MAX_COMMAND, offsetArc, positionOf, radiusArc, samePoint,
  type CoordinateFormat, type Digits, type PreviewFile,
} from "./read-plot";

const TOOL = new RegExp(`^T(\\d{1,5})(?:C(${DECIMAL})(?:[FSB]${DECIMAL})*)?$`);
const XY = `(?:X(${DECIMAL}))?(?:Y(${DECIMAL}))?`;
const SLOT = new RegExp(`^${XY}G85${XY}$`);
const MOTION = new RegExp(`^(?:G(00|01|02|03|05|90|91))?${XY}(?:(?:A(${DECIMAL}))|(?:I(${DECIMAL}))?(?:J(${DECIMAL}))?)(?:F${DECIMAL})?$`);
const ZERO_FORMAT = /^(INCH|METRIC)(?:,(LZ|TZ))?(?:,(0{1,6})\.(0{1,7}))?$/;

type Center = {radius: number} | {i: number; j: number};
type Motion = "00" | "01" | "02" | "03" | "05";

export function readDrill(text: string, plot: PreviewFile) {
  // Excellon's LZ/TZ names the zeros that are kept, unlike Gerber's FSL/FST, which names the zeros omitted.
  const format: CoordinateFormat = {mm: 0, x: [0, 0], y: [0, 0], omit: "trailing", incremental: false};
  let explicitDigits: Digits | undefined;
  const units = (mm: number) => {
    format.mm = mm;
    format.x = format.y = explicitDigits ?? (mm === 1 ? [3, 3] : [2, 4]);
  };
  const tools = new Map<number, PreviewAperture>();
  let at: FabPoint | undefined = [0, 0];
  let tool: PreviewAperture | undefined;
  let motion: Motion = "05";
  let center: Center | undefined;
  let down = false;
  let header = false;
  let ended = false;
  let line = 0;
  for (const [raw] of text.matchAll(/[^\r\n]*(?:\r\n|[\r\n]|$)/g)) {
    line++;
    if (plot.stopped) break;
    if (raw.length > MAX_COMMAND) {
      plot.stop(line, "Excellon command length limit exceeded.");
      break;
    }
    const [code, comment] = raw.split(";", 2);
    const digits = /^\s*FILE_FORMAT\s*=\s*([1-6])\s*:\s*([0-7])\s*$/i.exec(comment ?? "");
    if (digits) {
      explicitDigits = [Number(digits[1]), Number(digits[2])];
      format.x = format.y = explicitDigits;
    } else if (/^\s*FILE_FORMAT\b/i.test(comment ?? "")) {
      plot.stop(line, "Unsupported Excellon FILE_FORMAT declaration.");
      break;
    }
    const command = code.replace(/\s/g, "");
    if (!command) continue;
    if (ended) {
      plot.stop(line, "Unexpected command after the Excellon end (M30).");
      break;
    }
    if (command === "M48") { header = true; continue; }
    if (command === "M95" || command === "%") { header = false; continue; }
    if (command === "FMAT,2") continue;
    if (command === "M30" || command === "M00") { ended = true; continue; }
    if (command === "M71" || command === "M72") { units(command === "M71" ? 1 : INCH_MM); continue; }
    if (command === "ICI,ON" || command === "ICI,OFF") { format.incremental = command === "ICI,ON"; continue; }
    const zero = ZERO_FORMAT.exec(command);
    if (zero) {
      if (zero[2]) format.omit = zero[2] === "LZ" ? "trailing" : "leading";
      if (zero[3]) explicitDigits = [zero[3].length, zero[4].length];
      units(zero[1] === "METRIC" ? 1 : INCH_MM);
      continue;
    }
    const select = TOOL.exec(command);
    if (select) {
      const id = Number(select[1]);
      plot.breakStroke();
      if (select[2] !== undefined) {
        const mm = Number(select[2]) * format.mm;
        if (id > 0 && mm > 0 && bounded(mm)) {
          const aperture = circle(mm);
          tools.set(id, aperture);
          if (!header) tool = aperture;
        } else {
          tools.delete(id);
          if (!header) tool = undefined;
          plot.issue(line, `Invalid drill tool T${id} or missing units.`);
        }
      } else {
        tool = tools.get(id);
        if (id && !tool) plot.issue(line, `Undefined drill tool T${id}.`);
      }
      continue;
    }
    if (!header && command === "M15") { plot.breakStroke(); down = true; continue; }
    if (!header && (command === "M16" || command === "M17")) { plot.breakStroke(); down = false; continue; }
    if (header) {
      plot.stop(line, "Unsupported Excellon header command; the layer was not read past this line.");
      break;
    }
    const slot = SLOT.exec(command);
    if (slot) {
      const [, x, y, ex, ey] = slot;
      const from: FabPoint | undefined = x === undefined && y === undefined ? at : positionOf(x, y, at, format);
      at = ex === undefined && ey === undefined ? undefined : positionOf(ex, ey, from, format);
      plot.breakStroke();
      if (!from || !at || !tool) plot.issue(line, "A G85 slot needs two positions in known units and a defined drill tool.");
      else if (samePoint(from, at)) plot.flash(line, at, tool, true);
      else plot.stroke(line, [from, at], tool, true);
      plot.breakStroke();
      continue;
    }
    const words = MOTION.exec(command);
    if (!words) {
      plot.stop(line, "Unsupported or malformed Excellon command; the rest of the layer was not read.");
      break;
    }
    const [, g, x, y, a, i, j] = words;
    if (g === "90" || g === "91") format.incremental = g === "91";
    else if (g) {
      if (g === "00" || g === "05") plot.breakStroke();
      motion = g as Motion;
    }
    if (a !== undefined || i !== undefined || j !== undefined) {
      if (motion !== "02" && motion !== "03" && motion !== "00") {
        plot.issue(line, "An Excellon arc centre was specified outside routing mode.");
      }
      center = a !== undefined ? {radius: coordinate(a, format, format.x)} : {
        i: i === undefined ? 0 : coordinate(i, format, format.x),
        j: j === undefined ? 0 : coordinate(j, format, format.y),
      };
    }
    if (x === undefined && y === undefined) continue;
    const from = at;
    at = positionOf(x, y, at, format);
    if (!at) {
      plot.breakStroke();
      plot.issue(line, "Invalid Excellon coordinates or missing units.");
    } else if (motion === "05") {
      if (tool) plot.flash(line, at, tool, true);
      else plot.issue(line, "Cannot drill with an undefined or unselected tool.");
    } else if (down && motion !== "00") {
      if (!from || !tool) {
        plot.breakStroke();
        plot.issue(line, "A routed drill slot needs a start position and a defined tool.");
        continue;
      }
      const cw = motion === "02";
      const points = motion === "01" ? [from, at] : center && ("radius" in center
        ? radiusArc(from, at, center.radius, cw) : offsetArc(from, at, center.i, center.j, cw, "drill"));
      if (points) plot.stroke(line, points, tool, true);
      else {
        plot.breakStroke();
        plot.issue(line, "Invalid Excellon routing arc or missing centre/radius.");
      }
    }
  }
  if (!plot.stopped && (!ended || header)) plot.issue(line, "Missing Excellon header or file end; the file may be truncated.");
}
