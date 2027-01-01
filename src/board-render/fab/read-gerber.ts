import type {FabPoint, PreviewAperture} from "./read-fab";
import {
  bounded, DECIMAL, INCH_MM, MAX_COMMAND, offsetArc, positionOf, samePoint,
  coordinate, type CoordinateFormat, type PreviewFile,
} from "./read-plot";

const APERTURE = /^ADD(\d{2,5})([CRO]),(.+)$/;
const APERTURE_SIZE = new RegExp(`^${DECIMAL}(?:X${DECIMAL}){0,2}$`);
const WORDS = new RegExp(`^(?:G(\\d{1,3}))?(?:X(${DECIMAL}))?(?:Y(${DECIMAL}))?(?:I(${DECIMAL}))?(?:J(${DECIMAL}))?(?:D(\\d{1,5}))?$`);

interface Region {
  dark: boolean;
  line: number;
  contours: FabPoint[][];
  bad: boolean;
}

class GerberReader {
  private readonly format: CoordinateFormat = {mm: 0, x: [0, 0], y: [0, 0], omit: "none", incremental: false};
  private hasFormat = false;
  private at: FabPoint | undefined = [0, 0];
  private readonly apertures = new Map<number, PreviewAperture>();
  private aperture = 0;
  private operation: number | undefined;
  private interpolation = 1;
  private multi = true;
  private dark = true;
  private region?: Region;
  private repeat?: number;
  private block?: number;
  private transform = 0;
  ended = false;

  constructor(private readonly plot: PreviewFile) {}

  private omitted() { return this.repeat !== undefined || this.transform !== 0; }

  private interrupt() {
    this.plot.breakStroke();
    if (this.region) this.region.bad = true;
  }

  private attribute(text: string, line: number) {
    if (text.startsWith("TF.FileFunction,")) {
      const value = text.slice("TF.FileFunction,".length);
      this.plot.fileFunction(value);
      if (/^Copper,.*(?:,Inr|,Inner)(?:,|$)/i.test(value)) this.plot.issue(line, "Inner copper has no top/bottom side in this preview.");
    }
    // TF.FilePolarity describes the relationship between the marks and the layer's material
    // (notably mask openings); it does not invert the plot. LP changes plot polarity.
  }

  extended(text: string, line: number) {
    if (this.block !== undefined) {
      if (text === "AB") this.block = undefined;
      else if (text.startsWith("AB")) this.plot.stop(line, "Nested aperture blocks (AB) are unsupported.");
      return;
    }
    if (text.startsWith("AM")) {
      this.plot.issue(line, "Aperture macros (AM) are unsupported.");
      return;
    }
    if (text.startsWith("AB")) {
      this.interrupt();
      this.plot.issue(line, "Aperture blocks (AB) are unsupported.");
      const id = /^ABD(\d{2,5})$/.exec(text);
      if (id) {
        this.apertures.delete(Number(id[1]));
        this.block = line;
      }
      return;
    }
    if (text.startsWith("SR")) {
      this.interrupt();
      if (text === "SR" || text === "SRX1Y1I0J0") this.repeat = undefined;
      else {
        this.plot.issue(line, "Step and repeat (SR) is unsupported; the repeated geometry was omitted.");
        this.repeat = line;
      }
      return;
    }
    if (/^T[FAOD]/.test(text)) {
      this.attribute(text, line);
      return;
    }
    const compact = text.replace(/\s/g, "");
    if (compact.startsWith("FS")) {
      const fs = /^FS([LT]?)([AI])X(\d)(\d)Y(\d)(\d)$/.exec(compact);
      if (!fs || Number(fs[3]) + Number(fs[4]) > 14 || Number(fs[5]) + Number(fs[6]) > 14) {
        this.plot.stop(line, "Unsupported Gerber coordinate format (FS)." );
        return;
      }
      this.hasFormat = true;
      this.format.x = [Number(fs[3]), Number(fs[4])];
      this.format.y = [Number(fs[5]), Number(fs[6])];
      this.format.omit = fs[1] === "L" ? "leading" : fs[1] === "T" ? "trailing" : "none";
      this.format.incremental = fs[2] === "I";
      return;
    }
    if (compact === "MOMM" || compact === "MOIN") {
      this.format.mm = compact === "MOMM" ? 1 : INCH_MM;
      return;
    }
    if (compact === "LPD" || compact === "LPC") {
      this.interrupt();
      if (this.region) this.plot.issue(line, "Polarity cannot change inside a region.");
      this.dark = compact === "LPD";
      return;
    }
    if (compact.startsWith("ADD")) {
      this.defineAperture(compact, line);
      return;
    }
    const code = compact.slice(0, 2);
    if (code === "LM" || code === "LR" || code === "LS") {
      this.interrupt();
      const identity = code === "LM" ? compact === "LMN" : Number(compact.slice(2)) === (code === "LR" ? 0 : 1) && compact.length > 2;
      const bit = code === "LM" ? 1 : code === "LR" ? 2 : 4;
      if (identity) this.transform &= ~bit;
      else {
        this.transform |= bit;
        this.plot.issue(line, `Aperture transform ${code} is unsupported; affected geometry was omitted.`);
      }
      return;
    }
    if (/^(?:IPPOS|IN.+|LN.+)$/.test(compact)) return;
    this.plot.stop(line, `Unsupported Gerber parameter ${code}; the rest of the layer was not read.`);
  }

  private defineAperture(text: string, line: number) {
    const id = /^ADD(\d{2,5})/.exec(text);
    const match = APERTURE.exec(text);
    const code = Number(id?.[1]);
    if (this.apertures.delete(code)) {
      this.plot.breakStroke();
      this.plot.issue(line, `Aperture D${code} was redefined.`);
      return;
    }
    if (!match || code < 10 || !APERTURE_SIZE.test(match[3]) || !this.format.mm) {
      this.plot.issue(line, "Unsupported or invalid Gerber aperture (AD); only C, R and O with optional round holes are supported.");
      return;
    }
    const shape = match[2] as PreviewAperture["shape"];
    const dimensions = match[3].split("X").map(word => Number(word) * this.format.mm);
    const [width, height, hole] = shape === "C" ? [dimensions[0], dimensions[0], dimensions[1]] : dimensions;
    if (dimensions.length > (shape === "C" ? 2 : 3) || !(width > 0 && height > 0 && bounded(width) && bounded(height)) ||
      (hole !== undefined && !(hole > 0 && hole < Math.min(width, height)))) {
      this.plot.issue(line, `Invalid dimensions for aperture D${code}.`);
      return;
    }
    this.apertures.set(code, {shape, width, height, ...(hole === undefined ? {} : {hole})});
  }

  private closeRegion(line: number) {
    const region = this.region;
    this.region = undefined;
    if (!region) {
      this.plot.issue(line, "G37 ends a region that was never started.");
      return;
    }
    if (region.bad || this.omitted()) return;
    if (!region.contours.length || region.contours.some(path => path.length < 4 || !samePoint(path[0], path[path.length - 1]))) {
      this.plot.issue(line, "Gerber region has an open or empty contour.");
      return;
    }
    this.plot.region(line, region.contours, region.dark);
  }

  data(text: string, line: number) {
    if (this.block !== undefined) return;
    if (this.ended) {
      this.plot.stop(line, "Unexpected command after the Gerber end (M02).");
      return;
    }
    if (text.startsWith("G04")) {
      const attr = /^G04\s*#@!\s*(TF\..*)$/.exec(text);
      if (attr) this.attribute(attr[1], line);
      return;
    }
    const compact = text.replace(/\s/g, "");
    if (/^M0?2$/.test(compact)) {
      this.ended = true;
      return;
    }
    const match = WORDS.exec(compact);
    if (!match) {
      this.plot.stop(line, "Unsupported or malformed Gerber command; the rest of the layer was not read.");
      return;
    }
    const [, g, x, y, i, j, d] = match;
    const coords = x !== undefined || y !== undefined || i !== undefined || j !== undefined;
    if (g !== undefined) {
      switch (Number(g)) {
        case 1: case 2: case 3: this.interpolation = Number(g); break;
        case 36:
          if (this.region || coords || d) {
            this.plot.stop(line, "Malformed or nested Gerber region (G36).");
            return;
          }
          this.plot.breakStroke();
          this.region = {line, dark: this.dark, contours: [], bad: this.omitted()};
          return;
        case 37:
          if (coords || d) this.plot.stop(line, "Malformed Gerber region end (G37).");
          else this.closeRegion(line);
          return;
        case 54:
          if (coords || Number(d) < 10 || d === undefined) {
            this.plot.stop(line, "Malformed legacy Gerber aperture selection (G54).");
            return;
          }
          break;
        case 70: this.format.mm = INCH_MM; break;
        case 71: this.format.mm = 1; break;
        case 74: this.multi = false; break;
        case 75: this.multi = true; break;
        case 90: this.format.incremental = false; break;
        case 91: this.format.incremental = true; break;
        default: this.plot.stop(line, `Unsupported Gerber G${g}; the rest of the layer was not read.`); return;
      }
    }
    const code = d === undefined ? this.operation : Number(d);
    if (d !== undefined && Number(d) >= 10) {
      this.plot.breakStroke();
      this.aperture = Number(d);
      if (coords || !this.apertures.has(this.aperture)) this.plot.issue(line, `Invalid selection of aperture D${this.aperture} (undefined or with coordinates).`);
      return;
    }
    if (d !== undefined) this.operation = code;
    if (!coords && d === undefined) return;
    if (!this.hasFormat || !this.format.mm) {
      this.plot.stop(line, "Gerber coordinates require a format (FS) and units (MO).");
      return;
    }
    const from = this.at;
    this.at = coords ? positionOf(x, y, from, this.format) : from;
    if (!this.at || !code || code > 3 || ((i !== undefined || j !== undefined) && (code !== 1 || this.interpolation === 1))) {
      this.interrupt();
      this.plot.issue(line, "Invalid Gerber coordinates or drawing operation.");
      return;
    }
    const region = this.region;
    if (code === 2) {
      this.plot.breakStroke();
      if (region && !region.bad && this.plot.reserve(line, 1)) region.contours.push([this.at]);
      return;
    }
    if (this.omitted() || region?.bad) return;
    const aperture = this.apertures.get(this.aperture);
    if (code === 3) {
      if (region) {
        this.interrupt();
        this.plot.issue(line, "A flash is not allowed inside a Gerber region.");
      } else if (aperture) this.plot.flash(line, this.at, aperture, this.dark);
      else this.plot.issue(line, "Cannot flash an undefined or unsupported aperture.");
      return;
    }
    if (!from || (!region && (!aperture || aperture.shape !== "C" || aperture.hole !== undefined))) {
      this.interrupt();
      this.plot.issue(line, "A Gerber stroke needs a start position and a solid circular aperture.");
      return;
    }
    const points = this.interpolation === 1 ? [from, this.at] : (i !== undefined || j !== undefined)
      ? offsetArc(from, this.at, i === undefined ? 0 : coordinate(i, this.format, this.format.x),
          j === undefined ? 0 : coordinate(j, this.format, this.format.y), this.interpolation === 2, this.multi ? "multi" : "single")
      : undefined;
    if (!points) {
      this.interrupt();
      this.plot.issue(line, "Invalid Gerber arc: the endpoints and centre do not describe an arc in the selected quadrant mode.");
      return;
    }
    if (region) {
      const path = region.contours[region.contours.length - 1];
      if (!path) {
        region.bad = true;
        this.plot.issue(line, "A Gerber region contour must start with a move (D02).");
      } else if (this.plot.reserve(line, points.length - 1)) {
        for (let i = 1; i < points.length; i++) path.push(points[i]);
      }
    } else if (aperture) this.plot.stroke(line, points, aperture, this.dark);
  }

  finish(line: number) {
    if (this.region) this.plot.issue(this.region.line, "Unterminated Gerber region.");
    if (this.block !== undefined) this.plot.issue(this.block, "Unterminated Gerber aperture block.");
    if (this.repeat !== undefined) this.plot.issue(this.repeat, "Unterminated Gerber step and repeat.");
    if (!this.ended) this.plot.issue(line, "Missing Gerber end command (M02); the file may be truncated.");
  }
}

export function readGerber(text: string, plot: PreviewFile) {
  const reader = new GerberReader(plot);
  let line = 1, start = -1, startLine = 1, extended = false, macro = false;
  for (let i = 0; i < text.length && !plot.stopped; i++) {
    const ch = text[i];
    if (ch === "\n" || (ch === "\r" && text[i + 1] !== "\n")) line++;
    if (ch === "%") {
      if (start !== -1 && !macro) plot.issue(startLine, "Gerber command is missing its '*' terminator.");
      extended = !extended;
      macro = false;
      start = -1;
    } else if (ch === "*") {
      if (start !== -1 && !macro) {
        if (i - start > MAX_COMMAND) plot.stop(startLine, "Gerber command length limit exceeded.");
        else {
          const token = text.slice(start, i).trimEnd();
          if (extended) {
            if (reader.ended) plot.stop(startLine, "Unexpected parameter after the Gerber end (M02).");
            else reader.extended(token, startLine);
            macro = token.startsWith("AM");
          } else reader.data(token, startLine);
        }
      }
      start = -1;
    } else if (start === -1 && !/\s/.test(ch)) {
      start = i;
      startLine = line;
    }
  }
  if (!plot.stopped) {
    if (start !== -1 || extended) plot.issue(start === -1 ? line : startLine, "Truncated Gerber command or parameter block.");
    reader.finish(line);
  }
}
