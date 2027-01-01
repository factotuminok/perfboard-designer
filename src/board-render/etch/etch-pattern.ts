// The etch pattern of an etched PCB: the copper of one side as a pure black vector picture, true size, to print
// for a home etch (toner transfer, positive photoresist, negative photoresist). From a PCB's project file alone,
// from the copper shapes everything else reads (project-file/pcb/pcb-copper.ts), never through the Painter: a
// printed mask is black and nothing else, with no shading, colour or text.
//
// What a sheet holds, per board on it:
// - the copper of the side (pads, traces, vias), drawn as the outline of what the shapes cover together, so a
//   pad, its traces and its drill dot are one shape;
// - a clear dot 0.4 mm across at the centre of every drilled pad, via and mounting hole, so the drill finds its
//   place (a mounting hole has a 1.2 mm copper spot to hold it);
// - the board's outline, 0.2 mm wide, to cut along;
// - three registration marks, 5 mm outside the outline, in places no reflection or half turn of the set
//   can map onto itself, and the same in board coordinates on both sides;
// - BOTTOM or TOP, lettered with the stroke font, the pen no thinner than the board's narrow trace.
// And on the sheet two bars exactly 100 mm long, one along each axis, to measure what the printer made of them.
//
// The bottom copper is not mirrored: it is the board as the Layout view shows it from above, printed face down
// onto the copper side. The top copper is mirrored about the board's middle, as it is printed face down onto its
// own side, seen from above. Photo-negative changes only colour: the same shapes in the same places, as cut-outs
// of a black field, which is what negative-acting resist exposes. The SVG stays the size of the paper:
// calibration divides each axis of the viewBox by its scale, so the printer's error is corrected without
// placing anything outside the page.

import {boardSizeMm} from "../../project-file/board-size";
import {isPcbBoard} from "../../project-file/board-kinds";
import {mountingHoles} from "../../project-file/mounting-holes";
import {partPins} from "../../project-file/pin-positions";
import type {ProjectFile, SavedPcb} from "../../project-file/project-file";
import {CopperShape, mmOf, MM_PER_GRID} from "../../project-file/pcb/copper";
import {CopperItem, copperSides, pcbCopper} from "../../project-file/pcb/pcb-copper";
import {GLYPH_HEIGHT_MM, mirrorStrokes, Stroke, textStrokes, textWidth} from "../../project-file/pcb/stroke-font";
import {capsuleLoop, circleLoop, Loop, Pt, rectLoop, unionOutline} from "./polygon-union";

export type EtchMethod = "toner" | "photo-positive" | "photo-negative";
export type EtchSide = "bottom" | "top";
// What a sheet holds: one side, or both, the top mirrored beside the bottom so that folding the sheet down the
// middle lays them face to face with their registration marks together.
export type EtchSheetKind = EtchSide | "both";

export interface EtchScales {
  x: number;
  y: number;
}

export interface EtchPaper {
  width: number;
  height: number;
}

export interface EtchOptions {
  method?: EtchMethod;
  // How many of each side to lay out on a sheet; fewer when they don't fit (EtchSheet.placed says how many did).
  copies?: number;
  // The factors artwork is scaled by to correct the printer, per axis.
  scales?: EtchScales;
  // The paper, in mm, turned to whichever way holds more boards.
  paper?: EtchPaper;
}

export const ETCH_BAR_MM = 100;
export const DRILL_DOT_MM = 0.4;
// The copper spot a mounting hole is given to drill through.
export const MOUNT_SPOT_MM = 1.2;
export const OUTLINE_MM = 0.2;
export const MARK_RADIUS_MM = 1.5;
export const MARK_PEN_MM = 0.25;
// How far outside the outline a registration mark is, and the margin round a board that holds it and the label.
export const MARK_OFFSET_MM = 5;
export const CELL_MARGIN_MM = 8;
const FIELD_INSET_MM = 0.5;
export const MARK_REACH_MM = MARK_RADIUS_MM + 0.7;
const MARK_EXTENT_MM = MARK_REACH_MM + MARK_PEN_MM / 2;
const LABEL_CLEARANCE_MM = 0.5;
const LABEL_MAX_SCALE = 2;
const BAR_PEN_MM = 0.3;
const SHEET_MARGIN_MM = 8;
// The strips of the sheet the bars are in.
const BAR_STRIP_X = 16;
const BAR_STRIP_Y = 12;
const A4: EtchPaper = {width: 210, height: 297};

// Where the three registration marks are, in mm from the board's top-left corner, on the side seen from above:
// beside the top edge, beside the right edge and beside the bottom edge, each a different fraction along. No
// reflection or half turn of the board maps the set onto itself (the right edge's has no partner on the left).
export function registrationMarks(width: number, height: number): Pt[] {
  return [[0.25 * width, -MARK_OFFSET_MM], [width + MARK_OFFSET_MM, 0.3 * height], [0.75 * width, height + MARK_OFFSET_MM]];
}

// The pen the label is lettered with: the board's narrow trace, which it can etch, and at least 0.25 mm so
// a thin rule doesn't make the letters fragile. (The font's own 0.15 mm stroke is for silkscreen.)
export const etchPen = (board: Pick<SavedPcb, "rules">) => Math.max(board.rules.narrowTrace, 0.25);

export interface EtchLabel {
  text: string;
  strokes: Stroke[];
  pen: number;
  // The box the strokes are in, in mm from the board's top-left corner (as the side shows it: the top's mirrored).
  box: {x: number; y: number; width: number; height: number};
  // Lettered up the board's left margin instead of under the board, for a board too narrow to hold it there
  // clear of the registration mark.
  turned: boolean;
}

function labelInsets(size: EtchPaper, pen: number) {
  const clearance = pen / 2 + LABEL_CLEARANCE_MM;
  // The top mark is the closest mark to the left edge; on a tiny board its cross reaches past it.
  return {
    below: Math.max(2.2, OUTLINE_MM / 2 + clearance),
    beside: Math.max(1.5, Math.max(OUTLINE_MM / 2, MARK_EXTENT_MM - size.width / 4) + clearance),
  };
}

// The label on the side's sheet: the strokes in mm from the board's top-left corner (mirrored, and placed
// mirrored, for the top) and the pen. BOTTOM or TOP goes under the board at its left, as big as fits short of
// the bottom registration mark, 2 (a 3 mm capital) at most and 1 at least; on a board too narrow for that it
// reads up the left margin (the right margin on the top's mirrored page), where no mark is.
export function etchLabel(side: EtchSide, board: SavedPcb, size = boardSizeMm(board)): EtchLabel {
  return lettering(side === "top" ? "TOP" : "BOTTOM", side === "top", board, size);
}

// The same lettering for any words, placed as the label above is (the placement print's label is another text):
// mirrored for a sheet that is printed face down, and turned up the margin when it doesn't fit under the board.
export function lettering(text: string, mirrored: boolean, board: SavedPcb, size = boardSizeMm(board)): EtchLabel {
  const unit = textWidth(text, 1);
  const left = 1;
  const pen = etchPen(board);
  const {below, beside} = labelInsets(size, pen);
  const room = 0.75 * size.width - MARK_EXTENT_MM - LABEL_CLEARANCE_MM - pen / 2 - left;
  const scale = Math.min(LABEL_MAX_SCALE, room / unit);
  if (scale >= 1) {
    const width = textWidth(text, scale);
    const strokes = textStrokes(text, scale);
    const x = mirrored ? size.width - left - width : left;
    const y = size.height + below;
    const placed = (mirrored ? mirrorStrokes(strokes, width) : strokes)
      .map(stroke => stroke.map(([px, py]): [number, number] => [x + px, y + py]));
    return {text, strokes: placed, pen, box: {x, y, width, height: GLYPH_HEIGHT_MM * scale}, turned: false};
  }
  // Read upward in the left margin; reflect the strokes and their position on a mirrored sheet.
  const turnedScale = Math.max(0.6, Math.min(LABEL_MAX_SCALE, (size.height - 1) / unit));
  const length = textWidth(text, turnedScale), thick = GLYPH_HEIGHT_MM * turnedScale;
  const x0 = -beside - thick, y0 = size.height - 0.5;
  const mirror = (x: number) => mirrored ? size.width - x : x;
  const placed = textStrokes(text, turnedScale).map(stroke => stroke.map(([px, py]): [number, number] => [mirror(x0 + py), y0 - px]));
  const boxX = mirrored ? size.width - x0 - thick : x0;
  return {text, strokes: placed, pen, box: {x: boxX, y: y0 - length, width: thick, height: length}, turned: true};
}

export interface EtchBoard {
  side: EtchSide;
  // The board's top-left corner on the sheet, and its size, in mm as the sheet is drawn (before calibration).
  x: number;
  y: number;
  width: number;
  height: number;
  // Whether the copper is mirrored.
  mirrored: boolean;
}

export interface EtchSheet {
  svg: string;
  // The paper, mm (turned the way that held most boards): the svg's `width` and `height`.
  paper: EtchPaper;
  // The sheet as it is drawn, mm: the paper over the scales, so that once each axis is made that much bigger
  // it is the paper's size and everything in it is on the paper. Boards' places are in these units.
  drawing: EtchPaper;
  boards: EtchBoard[];
  // How many of each side were asked for and how many were laid out.
  requested: number;
  placed: number;
  // Whether everything is within the paper's margins: false for a board bigger than the paper.
  fits: boolean;
}

// A number as the sheets' SVG writes it: to a ten-thousandth of a mm.
export const n = (value: number) => String(Math.round(value * 1e4) / 1e4);

function loopData(loop: readonly Pt[]): string {
  return `M${loop.map(([x, y]) => `${n(x)} ${n(y)}`).join("L")}Z`;
}

// The loops a copper shape covers, its points put through `map`.
function shapeLoops(shape: CopperShape, map: (x: number, y: number) => Pt): Loop[] {
  switch (shape.kind) {
  case "round": {
    const [x, y] = map(shape.x, shape.y);
    return [circleLoop(x, y, shape.radius)];
  }
  case "rect":
    return [[map(shape.left, shape.top), map(shape.right, shape.top), map(shape.right, shape.bottom), map(shape.left, shape.bottom)]];
  case "stroke":
    return strokeLoops(shape.points.map(([x, y]) => map(x, y)), shape.width / 2);
  }
}

function strokeLoops(points: readonly Pt[], radius: number, closed = false): Loop[] {
  const sides = radius > 0.5 ? 16 : 8;
  if (points.length === 1) return [circleLoop(points[0][0], points[0][1], radius, sides * 2)];
  const loops: Loop[] = [];
  const count = closed ? points.length : points.length - 1;
  for (let i = 0; i < count; i++) {
    const [a, b] = [points[i], points[(i + 1) % points.length]];
    loops.push(capsuleLoop(a[0], a[1], b[0], b[1], radius, sides));
  }
  return loops;
}

// The holes to drill, in the hole frame (mm from the top-left hole): each through-hole pin, via and jumper
// link's end once. A surface-mount part's pads aren't drilled.
function drillHoles(project: ProjectFile, items: readonly CopperItem[]): Pt[] {
  const surface = new Set(partPins(project).filter(part => part.side === "bottom").map(part => part.ref));
  const seen = new Set<string>();
  const holes: Pt[] = [];
  for (const {place} of items) {
    if ("wire" in place || ("ref" in place && surface.has(place.ref))) continue;
    const key = `${place.at[0]},${place.at[1]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    holes.push(mmOf(place.at));
  }
  return holes;
}

interface Cell {
  x: number;
  y: number;
}

// Where the boards go on a sheet of this paper: each side's cells (row by row from the top left of the area
// the bars leave), as many as are asked for and fit. The top's cells of a "both" sheet are the bottom's mirrored
// about the sheet's middle, and the bars' strips are the same on both sides of it, so folding the sheet lays
// the one on the other.
function layOut(paper: EtchPaper, cell: EtchPaper, kind: EtchSheetKind, copies: number) {
  const both = kind === "both";
  const left = SHEET_MARGIN_MM + (both ? BAR_STRIP_X : 0);
  const right = paper.width - SHEET_MARGIN_MM - BAR_STRIP_X;
  const top = SHEET_MARGIN_MM;
  const bottom = paper.height - SHEET_MARGIN_MM - BAR_STRIP_Y;
  const across = Math.floor(((both ? paper.width / 2 : right) - left + 1e-9) / cell.width);
  const down = Math.floor((bottom - top + 1e-9) / cell.height);
  const capacity = Math.max(0, across) * Math.max(0, down);
  const placed = Math.min(copies, capacity);
  const cells: Cell[] = [];
  for (let i = 0; i < placed; i++) {
    const columns = Math.max(1, across);
    cells.push({x: left + (i % columns) * cell.width, y: top + Math.floor(i / columns) * cell.height});
  }
  return {cells, placed, capacity, fits: capacity > 0};
}

// What a sheet is laid out as: the paper turned whichever way holds more boards (upright when it's the same),
// the boards' cells on it, and the sheet drawn in units that calibration makes the paper's size: the paper
// over the scales, so no bar or board ends up past the paper's edge.
export function planSheet(project: ProjectFile, kind: EtchSheetKind, options: EtchOptions) {
  const {board} = project;
  if (!isPcbBoard(board)) throw new Error("An etch pattern needs a PCB.");
  const scales = options.scales ?? {x: 1, y: 1};
  const requested = Math.max(1, Math.floor(options.copies ?? 1));
  const size = boardSizeMm(board);
  const pen = etchPen(board);
  const {below, beside} = labelInsets(size, pen);
  const margin = Math.max(CELL_MARGIN_MM, Math.max(below, beside) + GLYPH_HEIGHT_MM * LABEL_MAX_SCALE + pen / 2 + FIELD_INSET_MM + LABEL_CLEARANCE_MM);
  const cell = {width: size.width + 2 * margin, height: size.height + 2 * margin};
  const base = options.paper ?? A4;
  const drawn = (paper: EtchPaper): EtchPaper => ({width: paper.width / scales.x, height: paper.height / scales.y});
  const upright = layOut(drawn(base), cell, kind, requested);
  const turnedPaper = {width: base.height, height: base.width};
  const turned = layOut(drawn(turnedPaper), cell, kind, requested);
  const useTurned = Math.min(requested, turned.capacity) > Math.min(requested, upright.capacity);
  const paper = useTurned ? turnedPaper : base;
  return {board, requested, size, cell, margin, paper, drawing: drawn(paper), layout: useTurned ? turned : upright};
}

// The sheet of a PCB's project file (a layout's file, layouts.ts, whose board is a PCB). A "both" sheet is
// for boards that fit twice across it: `etchSheets()` falls back to a page each for one that doesn't, and
// this refuses rather than lay the two over each other.
export function etchSheet(project: ProjectFile, kind: EtchSheetKind, options: EtchOptions = {}): EtchSheet {
  const {board, requested, size, cell, margin, paper, drawing, layout} = planSheet(project, kind, options);
  if (kind === "both" && !layout.fits) throw new Error("The top and bottom don't fit side by side on one sheet.");
  const {method = "toner"} = options;

  const sides: EtchSide[] = kind === "both" ? ["bottom", "top"] : [kind];
  const boards: EtchBoard[] = [];
  const sheet = {paper, drawing, boards, requested, placed: layout.placed, fits: layout.fits};
  if (!sheet.fits) return {...sheet, svg: sheetSvg(paper, drawing)};

  const body: string[] = [];
  // The hole frame's origin, in the board's own: the grid is centred in the board's outline.
  const originX = (board.cols - 1) / 2 * MM_PER_GRID - size.width / 2;
  const originY = (board.rows - 1) / 2 * MM_PER_GRID - size.height / 2;
  const items = pcbCopper(project);
  const drills = drillHoles(project, items);
  const mounts = mountingHoles(board);
  const negative = method === "photo-negative";

  // One side's art for a board whose cell is at the sheet's origin: its loops, and the drill dots (which are
  // holes in them). Each copy is this moved to its cell.
  const artOf = (side: EtchSide): Loop[] => {
    const mirrored = side === "top";
    const bx = margin, by = margin;
    // A place in the board's own frame (mm from its top-left corner) on the sheet, mirrored for the top.
    const put = (x: number, y: number): Pt => [bx + (mirrored ? size.width - x : x), by + y];
    const fromHole = (x: number, y: number): Pt => put(x - originX, y - originY);

    const ink: Loop[] = [];
    for (const item of items) if (item.side === side) ink.push(...shapeLoops(item.shape, fromHole));
    const dots: Loop[] = [];
    for (const [x, y] of drills) {
      const [px, py] = fromHole(x, y);
      dots.push(circleLoop(px, py, DRILL_DOT_MM / 2, 16));
    }
    for (const hole of mounts) {
      const [px, py] = put(size.width / 2 + hole.x, size.height / 2 + hole.y);
      ink.push(circleLoop(px, py, MOUNT_SPOT_MM / 2));
      dots.push(circleLoop(px, py, DRILL_DOT_MM / 2, 16));
    }
    ink.push(...strokeLoops([[0, 0], [size.width, 0], [size.width, size.height], [0, size.height]].map(([x, y]) => put(x, y)), OUTLINE_MM / 2, true));
    for (const [mx, my] of registrationMarks(size.width, size.height)) {
      const ring = Array.from({length: 24}, (_, i): Pt => put(mx + MARK_RADIUS_MM * Math.cos(2 * Math.PI * i / 24), my + MARK_RADIUS_MM * Math.sin(2 * Math.PI * i / 24)));
      ink.push(...strokeLoops(ring, MARK_PEN_MM / 2, true));
      ink.push(...strokeLoops([put(mx - MARK_REACH_MM, my), put(mx + MARK_REACH_MM, my)], MARK_PEN_MM / 2));
      ink.push(...strokeLoops([put(mx, my - MARK_REACH_MM), put(mx, my + MARK_REACH_MM)], MARK_PEN_MM / 2));
    }
    // The label's strokes are already mirrored and placed for the side; they go on the sheet unmirrored.
    const label = etchLabel(side, board, size);
    for (const stroke of label.strokes) ink.push(...strokeLoops(stroke.map(([x, y]): Pt => [bx + x, by + y]), label.pen / 2));
    return [...unionOutline(ink), ...dots];
  };

  for (const side of sides) {
    const art = artOf(side);
    layout.cells.forEach((where, index) => {
      // Reflect the top cells about the drawing's middle, which calibration maps to the page's middle.
      const x0 = side === "top" && kind === "both" ? drawing.width - where.x - cell.width : where.x;
      boards.push({side, x: x0 + margin, y: where.y + margin, width: size.width, height: size.height, mirrored: side === "top"});
      const moved = art.map(loop => loop.map(([x, y]): Pt => [x + x0, y + where.y]));
      const field = negative ? [rectLoop(x0 + FIELD_INSET_MM, where.y + FIELD_INSET_MM, x0 + cell.width - FIELD_INSET_MM, where.y + cell.height - FIELD_INSET_MM)] : [];
      body.push(`<path id="etch-${side}-${index}" data-side="${side}" fill="#000000" fill-rule="evenodd" stroke="none" d="${[...field, ...moved].map(loopData).join("")}"/>`);
    });
  }

  return {...sheet, svg: sheetSvg(paper, drawing, body.join(""))};
}

export function sheetSvg(paper: EtchPaper, drawing: EtchPaper, artwork = ""): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${n(paper.width)}mm" height="${n(paper.height)}mm" viewBox="0 0 ${n(drawing.width)} ${n(drawing.height)}" preserveAspectRatio="none">${artwork}${calibrationBars(drawing).join("")}</svg>`;
}

// The picture of a sheet, as SVG text.
export function renderEtchPatternSvg(project: ProjectFile, kind: EtchSheetKind, options: EtchOptions = {}): string {
  return etchSheet(project, kind, options).svg;
}

// The pages to print for the sides asked for: one sheet each of the bottom and the top, or both on one, where
// the board is narrow enough to have both across a sheet. A foldable sheet that doesn't fit falls back to
// separate pages; a board that doesn't fit alone is reported by the sheets' `fits`.
export function etchSheets(project: ProjectFile, sides: EtchSheetKind, oneSheet: boolean, options: EtchOptions = {}): EtchSheet[] {
  if (sides !== "both") return [etchSheet(project, sides, options)];
  if (oneSheet && planSheet(project, "both", options).layout.fits) return [etchSheet(project, "both", options)];
  return [etchSheet(project, "bottom", options), etchSheet(project, "top", options)];
}

// The two bars, 100 mm from end to end as drawn (before calibration): along the bottom of the sheet and down
// its right edge, each with a tick every 10 mm and "100 MM" beside it.
export function calibrationBars(paper: EtchPaper): string[] {
  const y = paper.height - SHEET_MARGIN_MM - 3;
  const x = paper.width - SHEET_MARGIN_MM - 3;
  const x0 = paper.width / 2 - ETCH_BAR_MM / 2, y0 = paper.height / 2 - ETCH_BAR_MM / 2;
  const ticks = Array.from({length: ETCH_BAR_MM / 10 + 1}, (_, i) => i * 10);
  const stroke = (d: string, id: string, width: number) =>
    `<path id="${id}" d="${d}" fill="none" stroke="#000000" stroke-width="${width}" stroke-linecap="butt"/>`;
  const label = textStrokes("100 MM", 1);
  const labelWidth = textWidth("100 MM", 1);
  const lettering = (id: string, at: Pt) => {
    const d = label.map(s => s.map(([px, py], i) => `${i ? "L" : "M"}${n(at[0] + px)} ${n(at[1] + py)}`).join("")).join("");
    return stroke(d, id, MARK_PEN_MM).replace('stroke-linecap="butt"', 'stroke-linecap="round" stroke-linejoin="round"');
  };
  return [
    stroke(`M${n(x0)} ${n(y)}L${n(x0 + ETCH_BAR_MM)} ${n(y)}`, "bar-x", BAR_PEN_MM),
    stroke(ticks.map(t => `M${n(x0 + t)} ${n(y - 1.5)}L${n(x0 + t)} ${n(y + 1.5)}`).join(""), "bar-x-ticks", MARK_PEN_MM),
    lettering("bar-x-label", [paper.width / 2 - labelWidth / 2, y - 6.5]),
    stroke(`M${n(x)} ${n(y0)}L${n(x)} ${n(y0 + ETCH_BAR_MM)}`, "bar-y", BAR_PEN_MM),
    stroke(ticks.map(t => `M${n(x - 1.5)} ${n(y0 + t)}L${n(x + 1.5)} ${n(y0 + t)}`).join(""), "bar-y-ticks", MARK_PEN_MM),
    lettering("bar-y-label", [x - 3 - labelWidth, paper.height / 2 - 0.75]),
  ];
}

// Every side a PCB has copper on (a one-sided board's bottom only), for the print to offer.
export function etchSides(project: ProjectFile): EtchSide[] {
  return isPcbBoard(project.board) ? copperSides(project.board).reverse() : [];
}
