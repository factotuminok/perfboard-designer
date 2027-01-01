import {isPcbBoard} from "../../project-file/board-kinds";
import type {ProjectFile} from "../../project-file/project-file";
import {silkGeometry, SILK_PEN_MM, type SilkGeometry} from "../fab/fab-files";
import {INK} from "../ink";
import type {Painter} from "../painter/painter";
import {PCB_SILK_COLOR, PX_PER_MM} from "../palette";
import {mmPointToPx, mmToPx} from "./pcb-units";

// An etched PCB's component legend as the board house would print it: each part's outline, reference, pin 1 and
// polarity marks in white silkscreen on the solder mask, over the copper. The marks are the ones the Gerber files
// and the placement print are made from (fab/fab-files.ts's `silkGeometry()`, the one place a legend is worked
// out), each stroked with the silkscreen's own pen, so what's drawn is what's printed. The editor shows it with the
// parts hidden, which is the board as it comes from the fab house (the parts' own pictures cover it otherwise).
// Pure like the rest of the renderer.

export interface SilkOptions {
  // A black and white printer: the legend black, as the placement print is.
  ink?: boolean;
  // Seen from the solder side (inside the mirrored group): the bottom's legend, not the top's. Its lettering is
  // mirrored in the marks, as the bottom silkscreen's is, so it reads right from below.
  fromBelow?: boolean;
}

// The legend is worked out again only when the parts or the board change, not at every redraw (a hover).
let worked: {key: string; silk: SilkGeometry} | undefined;

// A PCB's legend, or nothing for a board that isn't one.
export function pcbLegend(project: ProjectFile): SilkGeometry | undefined {
  if (!isPcbBoard(project.board)) return undefined;
  const key = JSON.stringify([project.board, project.placedIcs, project.placedStandardComponents, project.placedAdvancedComponents, project.customIcs]);
  if (worked?.key !== key) worked = {key, silk: silkGeometry(project)};
  return worked.silk;
}

// The legend of a side: nothing for a board that isn't a PCB, whose warnings (an outline that doesn't fit) are for
// the print dialog and the Gerber export to say.
export function drawPcbSilkscreen(painter: Painter, project: ProjectFile, options: SilkOptions = {}) {
  const silk = pcbLegend(project);
  if (!silk) return;
  const paint = options.ink ? INK : PCB_SILK_COLOR;
  const pen = SILK_PEN_MM * PX_PER_MM;
  const dot = (x: number, y: number, diameter: number) => painter.circle(mmToPx(x), mmToPx(y), diameter * PX_PER_MM / 2, {fill: paint});
  for (const mark of options.fromBelow ? silk.bottom : silk.top) {
    if (mark.kind === "dot") dot(mark.x, mark.y, mark.diameter);
    // A run of points that is one point over and over is a dot in a round pen's width.
    else if (mark.points.every(([x, y]) => x === mark.points[0][0] && y === mark.points[0][1])) dot(mark.points[0][0], mark.points[0][1], SILK_PEN_MM);
    else painter.line(mark.points.map(mmPointToPx), {paint, width: pen, cap: "round", join: "round"});
  }
}
