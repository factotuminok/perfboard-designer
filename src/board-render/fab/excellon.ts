// An Excellon drill file, metric, with coordinates as decimal millimetres (+Y up, the origin where the Gerber
// files' is: the outline's bottom-left seen from the top). One tool per diameter, smallest first, each hole
// once. Written from the format's description, like gerber.ts; nothing here reads a clock.

import {FabFrame, fabPoint, gerberText} from "./gerber";

export interface Hole {
  // The centre, in the drawing's mm (+Y down), and the drill's diameter.
  x: number;
  y: number;
  diameter: number;
}

/** What the file holds, for its X2 attribute: plated holes, or non-plated ones. */
export type DrillKind = "plated" | "unplated";

const fixed = (mm: number) => (Math.round(mm * 1000) / 1000 || 0).toFixed(3);

/** The file for these holes, or undefined when there are none. `layers` is how many copper layers the drill goes through (1 or 2). */
export function excellonFile(
  holes: readonly Hole[], kind: DrillKind, layers: 1 | 2, frame: FabFrame, software: string, created: string,
): string | undefined {
  if (!holes.length) return undefined;
  const diameters = [...new Set(holes.map(hole => fixed(hole.diameter)))].sort((a, b) => Number(a) - Number(b));
  const tool = (diameter: string) => `T${String(diameters.indexOf(diameter) + 1).padStart(2, "0")}`;
  const lines = [
    "M48",
    `; DRILL file created by ${gerberText(software)}`,
    `; #@! TF.GenerationSoftware,${gerberText(software)},${gerberText(software)},1`,
    `; #@! TF.CreationDate,${gerberText(created)}`,
    `; #@! TF.FileFunction,${kind === "plated" ? "Plated" : "NonPlated"},1,${layers},${kind === "plated" ? "PTH" : "NPTH"}`,
    "; #@! TF.FilePolarity,Positive",
    "FMAT,2",
    "METRIC,TZ",
    ...diameters.map(diameter => `${tool(diameter)}C${diameter}`),
    "%",
    "G90",
    "G05",
  ];
  const seen = new Set<string>();
  for (const diameter of diameters) {
    lines.push(tool(diameter));
    for (const hole of holes) {
      if (fixed(hole.diameter) !== diameter) continue;
      const [x, y] = fabPoint(frame, hole.x, hole.y);
      const at = `X${fixed(x)}Y${fixed(y)}`;
      if (seen.has(`${diameter}${at}`)) continue;
      seen.add(`${diameter}${at}`);
      lines.push(at);
    }
  }
  lines.push("T00", "M30");
  return lines.join("\n") + "\n";
}
