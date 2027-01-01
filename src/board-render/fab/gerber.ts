// A Gerber file (RS-274X with the X2 attributes) written from flashes and draws: the writer is ours, from the
// format's specification. Coordinates are 4.6 in millimetres (%FSLAX46Y46*%, %MOMM*%): a millionth of a
// millimetre is the unit, written as a whole number. Nothing here reads a clock or a random number, so the
// same calls give the same text.
//
// The writer takes points in the frame the board is drawn in (mm, +Y down from the top-left hole, as
// project-file/pcb/copper.ts has them) and writes them +Y up with the origin at the board's bottom-left seen
// from the top, as KiCad's plots are, whatever side the layer is.

/** The board's outline in the drawing's mm, which is where the files' origin is: its left and bottom edges. */
export interface FabFrame {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** A point as the files write it: mm from the outline's bottom-left, Y up. */
export const fabPoint = (frame: FabFrame, x: number, y: number): [number, number] => [x - frame.left, frame.bottom - y];

// A length in mm as a number of millionths of a millimetre, written whole.
const units = (mm: number) => String(Math.round(mm * 1e6) || 0);

// A size in mm to six places, as an aperture's definition gives it.
const size = (mm: number) => (Math.round(mm * 1e6) / 1e6).toFixed(6);

export type Aperture = {shape: "C"; diameter: number} | {shape: "R" | "O"; width: number; height: number};

const apertureText = (aperture: Aperture) => aperture.shape === "C"
  ? `C,${size(aperture.diameter)}`
  : `${aperture.shape},${size(aperture.width)}X${size(aperture.height)}`;

/** What a layer is, for the X2 attributes. */
export interface GerberKind {
  // %TF.FileFunction's value, "Copper,L1,Top".
  fileFunction: string;
  polarity: "Positive" | "Negative";
}

export interface GerberHeader {
  // The program's name, and a time as ISO 8601 with an offset ("2024-05-17T09:30:20+00:00").
  software: string;
  created: string;
}

// Text that goes in a comment or an attribute can't hold the characters the format ends or splits on.
export const gerberText = (text: string) => text.replace(/[*%,\r\n]/g, " ").trim();

/** One layer's drawing: flashes and draws by aperture, in the order each aperture was first used. */
export class GerberLayer {
  private readonly codes = new Map<string, number>();
  private readonly definitions: string[] = [];
  private readonly operations = new Map<number, string[]>();

  constructor(private readonly frame: FabFrame) {}

  // The aperture's D-code, 10 and up, defined the first time it's asked for.
  private select(aperture: Aperture): string[] {
    const text = apertureText(aperture);
    let code = this.codes.get(text);
    if (code === undefined) {
      code = 10 + this.codes.size;
      this.codes.set(text, code);
      this.definitions.push(`%ADD${code}${text}*%`);
      this.operations.set(code, []);
    }
    return this.operations.get(code) as string[];
  }

  private place(x: number, y: number): string {
    const [gx, gy] = fabPoint(this.frame, x, y);
    return `X${units(gx)}Y${units(gy)}`;
  }

  /** The aperture's shape once, centred on a point. */
  flash(aperture: Aperture, x: number, y: number) {
    this.select(aperture).push(`${this.place(x, y)}D03*`);
  }

  /** A line of straight legs through the points, as a pen of the aperture draws it (a round one leaves round ends). */
  draw(aperture: Aperture, points: readonly (readonly number[])[]) {
    if (!points.length) return;
    const operations = this.select(aperture);
    if (points.length === 1 || points.every(([x, y]) => x === points[0][0] && y === points[0][1])) {
      operations.push(`${this.place(points[0][0], points[0][1])}D03*`);
      return;
    }
    points.forEach(([x, y], i) => operations.push(`${this.place(x, y)}${i ? "D01" : "D02"}*`));
  }

  /** The file. */
  text({fileFunction, polarity}: GerberKind, {software, created}: GerberHeader): string {
    const lines = [
      `G04 ${gerberText(software)} fabrication file*`,
      `%TF.GenerationSoftware,${gerberText(software)},${gerberText(software)},1*%`,
      `%TF.CreationDate,${gerberText(created)}*%`,
      "%TF.SameCoordinates,Original*%",
      `%TF.FileFunction,${fileFunction}*%`,
      `%TF.FilePolarity,${polarity}*%`,
      "%TF.Part,Single*%",
      "%FSLAX46Y46*%",
      "%MOMM*%",
      "%LPD*%",
      "G01*",
      ...this.definitions,
    ];
    for (const [code, operations] of this.operations) lines.push(`D${code}*`, ...operations);
    lines.push("M02*");
    return lines.join("\n") + "\n";
  }
}
