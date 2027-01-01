// The component placement of an etched PCB: the legend of its component side (each part's outline, its reference,
// its pin 1 and polarity marks) as a pure black vector picture, true size, to print and lay over the board while
// the parts are soldered in. From a PCB's project file alone.
//
// The legend is the silkscreen the Gerber export writes (fab/fab-files.ts's `silkGeometry()`: the one place it's worked
// out, so the print and the files can't disagree about a part's outline or where its label goes), the top side's,
// drawn with the silkscreen's own pen. What a sheet holds, per copy:
// - the legend, as it's seen from above the component side (the way the Layout view shows it), or mirrored about the
//   board's middle to be printed face down onto the board (toner transfer, or a label cut out from the back);
// - the board's outline, 0.2 mm wide, to cut along;
// - three registration marks, 5 mm outside the outline (the etch sheet's, in the same places, mirrored the same way);
// - "TOP (components)" (or "TOP (mirrored)") lettered like the etch sheet's label.
// And on the sheet two bars exactly 100 mm long, one along each axis, which calibrate it as the etch pattern's do
// (etch-pattern.ts's `calibrationBars()`, `planSheet()`: the same layout, scales and paper, so the same measurements
// correct both). The SVG stays the size of the paper: calibration divides each axis of the viewBox by its scale.

import {isPcbBoard} from "../../project-file/board-kinds";
import type {ProjectFile} from "../../project-file/project-file";
import {silkGeometry, SILK_PEN_MM} from "../fab/fab-files";
import {
  EtchBoard, EtchOptions, EtchSheet, lettering, MARK_PEN_MM, MARK_RADIUS_MM, MARK_REACH_MM, OUTLINE_MM, n, planSheet, registrationMarks, sheetSvg,
} from "./etch-pattern";
import type {Pt} from "./polygon-union";

export interface PlacementOptions {
  // Printed face down, to transfer onto the board's component side: the legend is mirrored about the board's middle.
  mirrored?: boolean;
  // How many copies to lay out on a sheet; fewer when they don't fit (EtchSheet.placed says how many did).
  copies?: number;
  scales?: EtchOptions["scales"];
  paper?: EtchOptions["paper"];
}

// A component placement sheet: the same shape as an etch sheet (its boards are all the top, `mirrored` as asked), and
// the parts whose legend couldn't be drawn as it should be, in words.
export interface PlacementSheet extends EtchSheet {
  warnings: string[];
}

const pathOf = (lines: readonly (readonly Pt[])[]) =>
  lines.map(line => line.map(([x, y], i) => `${i ? "L" : "M"}${n(x)} ${n(y)}`).join("")).join("");

// The sheet of a PCB's project file (a layout's file, layouts.ts, whose board is a PCB).
export function placementSheet(project: ProjectFile, options: PlacementOptions = {}): PlacementSheet {
  if (!isPcbBoard(project.board)) throw new Error("A component placement print needs a PCB.");
  const {board, requested, size, margin, paper, drawing, layout} = planSheet(project, "top", options);
  const mirrored = options.mirrored === true;
  const silk = silkGeometry(project);
  const boards: EtchBoard[] = [];
  const sheet = {paper, drawing, boards, requested, placed: layout.placed, fits: layout.fits, warnings: silk.warnings};
  if (!sheet.fits) return {...sheet, svg: sheetSvg(paper, drawing)};

  // The one label for every copy, in mm from the board's top-left corner: the long words, else, for a board too
  // narrow for them under it, the short.
  const words = mirrored ? "TOP (mirrored)" : "TOP (components)";
  let label = lettering(words, mirrored, board, size);
  if (label.turned) label = lettering("TOP", mirrored, board, size);

  const body: string[] = [];
  layout.cells.forEach((where, index) => {
    const bx = where.x + margin, by = where.y + margin;
    boards.push({side: "top", x: bx, y: by, width: size.width, height: size.height, mirrored});
    // A place in the board's own frame (mm from its top-left corner) on the sheet, mirrored for a face-down print.
    const put = (x: number, y: number): Pt => [bx + (mirrored ? size.width - x : x), by + y];
    const fromSilk = (x: number, y: number): Pt => put(x - silk.frame.left, y - silk.frame.top);

    const lines: Pt[][] = [], dots: string[] = [];
    const dot = ([x, y]: Pt, diameter: number) => dots.push(`<circle cx="${n(x)}" cy="${n(y)}" r="${n(diameter / 2)}"/>`);
    for (const mark of silk.top) {
      if (mark.kind === "dot") dot(fromSilk(mark.x, mark.y), mark.diameter);
      // A run of points that is one point over and over is a dot in a round pen's width.
      else if (mark.points.every(([x, y]) => x === mark.points[0][0] && y === mark.points[0][1])) dot(fromSilk(mark.points[0][0], mark.points[0][1]), SILK_PEN_MM);
      else lines.push(mark.points.map(([x, y]) => fromSilk(x, y)));
    }
    const outline: Pt[] = [[0, 0], [size.width, 0], [size.width, size.height], [0, size.height]].map(([x, y]) => put(x, y));
    const registration: Pt[][] = [];
    for (const [mx, my] of registrationMarks(size.width, size.height)) {
      registration.push(Array.from({length: 25}, (_, i): Pt => put(mx + MARK_RADIUS_MM * Math.cos(2 * Math.PI * i / 24), my + MARK_RADIUS_MM * Math.sin(2 * Math.PI * i / 24))));
      registration.push([put(mx - MARK_REACH_MM, my), put(mx + MARK_REACH_MM, my)]);
      registration.push([put(mx, my - MARK_REACH_MM), put(mx, my + MARK_REACH_MM)]);
    }
    // The label's strokes are already mirrored and placed for the sheet's side.
    const lettered = label.strokes.map(stroke => stroke.map(([x, y]): Pt => [bx + x, by + y]));
    const pen = (width: number) => `fill="none" stroke="#000000" stroke-width="${n(width)}" stroke-linecap="round" stroke-linejoin="round"`;
    body.push(
      `<g id="placement-${index}" data-side="top" data-mirrored="${mirrored}">`
      + `<path id="placement-outline-${index}" ${pen(OUTLINE_MM)} stroke-linejoin="miter" d="${pathOf([outline])}Z"/>`
      + `<path id="placement-legend-${index}" ${pen(SILK_PEN_MM)} d="${pathOf(lines)}"/>`
      + `<g id="placement-dots-${index}" fill="#000000" stroke="none">${dots.join("")}</g>`
      + `<path id="placement-marks-${index}" ${pen(MARK_PEN_MM)} d="${pathOf(registration)}"/>`
      + `<path id="placement-label-${index}" ${pen(label.pen)} d="${pathOf(lettered)}"/>`
      + "</g>",
    );
  });
  return {...sheet, svg: sheetSvg(paper, drawing, body.join(""))};
}

// The picture of the sheet, as SVG text.
export function renderPlacementSvg(project: ProjectFile, options: PlacementOptions = {}): string {
  return placementSheet(project, options).svg;
}
