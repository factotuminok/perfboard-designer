// The fabrication files of an etched PCB: what a board house takes to make it. A KiCad-named two-layer set,
// Gerber X2 for the copper, solder mask, silkscreen and outline, and metric Excellon for the drills, in mm,
// +Y up, the origin at the outline's bottom-left seen from the top (every layer as seen from the top, as
// KiCad plots them, so the bottom silkscreen's lettering is mirrored).
//
// They are written from the board's own copper shapes (project-file/pcb/pcb-copper.ts, the shapes the nets and
// the checks are worked out from, so the files can't disagree with them about where copper is) and the parts'
// body boxes, never through the renderer's painter: apertures, polarity and Y up don't map to styled pixel
// shapes. Pure and deterministic: the time is given, and the same board and time give the same text.

import type {ProjectFile, SavedPcb} from "../../project-file/project-file";
import {isPcbBoard} from "../../project-file/board-kinds";
import {boardSizeMm} from "../../project-file/board-size";
import {HOLE_PITCH_MM} from "../../project-file/grid";
import {cornerHole, mountingHoles, MOUNT_MM} from "../../project-file/mounting-holes";
import {catalogDefinitionFor} from "../../parts/custom-parts";
import {isOnBoard} from "../../project-file/off-board";
import {partPins, type PartPins} from "../../project-file/pin-positions";
import {copperOnBoard} from "../../project-file/pcb/pcb-board";
import {copperSides, pcbCopper, type CopperItem, type CopperSide} from "../../project-file/pcb/pcb-copper";
import {mmOf} from "../../project-file/pcb/copper";
import {GLYPH_HEIGHT_MM, GLYPHS, mirrorStrokes, STROKE_WIDTH_MM, type Stroke, textStrokes, textWidth} from "../../project-file/pcb/stroke-font";
import {isSolderPath, isTrace} from "../../project-file/wire-path";
import {type Aperture, type FabFrame, GerberLayer} from "./gerber";
import {excellonFile, type Hole} from "./excellon";

/** What a fabrication file is, for whoever chooses among them (the export's list). */
export interface FabFile {
  // KiCad's name for it: "F_Cu.gtl".
  name: string;
  text: string;
  // In words: "Top copper".
  what: string;
}

/** The files, and what couldn't be done as it should be (a mark with no room, hardware of an unknown drill size), in words. */
export interface FabSet {
  files: FabFile[];
  warnings: string[];
}

export interface FabOptions {
  // Whether the holes are plated through: the board's own setting unless given. A board house makes plated
  // holes; a home etch's are bare.
  plated?: boolean;
  // When the files were made: its ISO 8601 form goes in every file, so the same time gives the same files.
  when: {toISOString(): string};
}

export const FAB_SOFTWARE = "Perfboard Designer";

// KiCad's file names, in the order they're listed.
export const FAB_NAMES = {
  topCopper: "F_Cu.gtl",
  bottomCopper: "B_Cu.gbl",
  topMask: "F_Mask.gts",
  bottomMask: "B_Mask.gbs",
  topSilk: "F_Silkscreen.gto",
  bottomSilk: "B_Silkscreen.gbo",
  outline: "Edge_Cuts.gm1",
  plated: "PTH.drl",
  unplated: "NPTH.drl",
} as const;

// A solder mask opening is a pad and this much round it, mm; the mask file draws the openings.
export const MASK_MARGIN_MM = 0.05;
// The outline is drawn with a pen this wide.
export const OUTLINE_WIDTH_MM = 0.05;
// A silkscreen's lettering and lines stay this far from a pad.
const SILK_CLEARANCE_MM = 0.25;
const SILK_RADIUS = STROKE_WIDTH_MM / 2;
// The size of a reference's lettering: the font's size 1, capitals 1.5 mm high.
const LABEL_SIZE = 1;
// The pin-1 mark's dot.
const PIN_ONE_MM = 0.6;
// A diode's or LED's cathode bar, across the line between its pads, and the size of an electrolytic's "+" (the font's size 1 is 1.5 mm tall).
const POLARITY_BAR_MM = 1.8;
const PLUS_SIZE = 0.7;

const pen = (diameter: number): Aperture => ({shape: "C", diameter});
// The silkscreen's pen, mm: the font's stroke. The Gerber files and the placement print (etch/placement-sheet.ts) draw with it.
export const SILK_PEN_MM = STROKE_WIDTH_MM;
const silkPen = pen(SILK_PEN_MM);

// The board's outline in the drawing's mm: as big as boardSizeMm() says, its middle where the grid's is.
export function fabFrame(board: SavedPcb): FabFrame {
  const {width, height} = boardSizeMm(board);
  const cx = (board.cols - 1) / 2 * HOLE_PITCH_MM, cy = (board.rows - 1) / 2 * HOLE_PITCH_MM;
  return {left: cx - width / 2, top: cy - height / 2, right: cx + width / 2, bottom: cy + height / 2};
}

// A copper shape flashed or drawn with its own aperture.
function paint(layer: GerberLayer, {shape}: CopperItem, grow = 0) {
  switch (shape.kind) {
  case "round":
    layer.flash(pen(2 * (shape.radius + grow)), shape.x, shape.y);
    break;
  case "rect":
    layer.flash({shape: "R", width: shape.right - shape.left + 2 * grow, height: shape.bottom - shape.top + 2 * grow}, (shape.left + shape.right) / 2, (shape.top + shape.bottom) / 2);
    break;
  case "stroke":
    layer.draw(pen(shape.width), shape.points);
    break;
  }
}

function copperLayer(items: CopperItem[], side: CopperSide, frame: FabFrame): GerberLayer {
  const layer = new GerberLayer(frame);
  for (const item of items) if (item.side === side) paint(layer, item);
  return layer;
}

// The openings of a side's solder mask: its pads, a little bigger than the copper. Traces and vias stay under
// the mask (vias are tented), so what's left bare is what's soldered.
function maskLayer(items: CopperItem[], side: CopperSide, frame: FabFrame): GerberLayer {
  const layer = new GerberLayer(frame);
  for (const item of items) {
    if (item.side === side && item.shape.kind !== "stroke" && !("via" in item.place)) paint(layer, item, MASK_MARGIN_MM);
  }
  return layer;
}

function outlineLayer({left, top, right, bottom}: FabFrame): GerberLayer {
  const layer = new GerberLayer({left, top, right, bottom});
  layer.draw(pen(OUTLINE_WIDTH_MM), [[left, top], [right, top], [right, bottom], [left, bottom], [left, top]]);
  return layer;
}

interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

const inset = ({left, top, right, bottom}: Box, gap: number): Box =>
  ({left: left + gap, top: top + gap, right: right - gap, bottom: bottom - gap});

const inside = ({left, top, right, bottom}: Box, x: number, y: number) =>
  x >= left && y >= top && x <= right && y <= bottom;

// A round pen's whole sweep fits if its vertices fit within a rectangle inset by the pen's radius.
function strokeFits(area: Box, stroke: Stroke, dx = 0, dy = 0): boolean {
  return stroke.every(([x, y]) => inside(area, x + dx, y + dy));
}

function drawAt(marks: SilkMark[], strokes: readonly Stroke[], dx: number, dy: number) {
  for (const stroke of strokes) marks.push({kind: "line", points: stroke.map(([x, y]): [number, number] => [x + dx, y + dy])});
}

function strokeBounds(strokes: readonly Stroke[]): Box {
  const box = {left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity};
  for (const stroke of strokes) for (const [x, y] of stroke) {
    box.left = Math.min(box.left, x);
    box.right = Math.max(box.right, x);
    box.top = Math.min(box.top, y);
    box.bottom = Math.max(box.bottom, y);
  }
  return box;
}

// Keep the portions of the body outline that fit without inventing a new edge where the part overhangs.
function drawBody(marks: SilkMark[], {left, top, right, bottom}: Box, area: Box): boolean {
  if (inside(area, left, top) && inside(area, right, bottom)) {
    marks.push({kind: "line", points: [[left, top], [right, top], [right, bottom], [left, bottom], [left, top]]});
    return true;
  }
  const x0 = Math.max(left, area.left), x1 = Math.min(right, area.right);
  const y0 = Math.max(top, area.top), y1 = Math.min(bottom, area.bottom);
  if (x0 < x1) for (const y of [top, bottom]) {
    if (y >= area.top && y <= area.bottom) marks.push({kind: "line", points: [[x0, y], [x1, y]]});
  }
  if (y0 < y1) for (const x of [left, right]) {
    if (x >= area.left && x <= area.right) marks.push({kind: "line", points: [[x, y0], [x, y1]]});
  }
  return false;
}

/**
 * One thing on the silkscreen, in mm in the board's hole frame (the same as the copper's, +Y down, as `fabFrame()` frames
 * it): a line drawn with the silkscreen pen (`SILK_PEN_MM`, round ends), the points of a run of straight legs, or a
 * filled dot of a diameter (a chip's pin 1).
 */
export type SilkMark = {kind: "line"; points: [number, number][]} | {kind: "dot"; x: number; y: number; diameter: number};

/**
 * The silkscreen of a PCB's project file: each side's marks as seen from the top (the bottom's lettering is mirrored),
 * in the order they're drawn, and what it couldn't draw, in words. The one place the legend is worked out: the Gerber
 * files and the component placement print both read it.
 */
export interface SilkGeometry {
  top: SilkMark[];
  bottom: SilkMark[];
  warnings: string[];
  // The board's outline in the marks' frame.
  frame: FabFrame;
}

// What a part draws on the silkscreen: a body outline (or for a part with leads only, the line between them),
// its polarity (a bar at a cathode, a "+" beside a + lead; a dot at pin 1 only on a part of more than two pins)
// and its reference, on the side its body is. Everything stays inside the board's outline, or is left out and said.
function silkMarks(parts: readonly PartPins[], board: SavedPcb, frame: FabFrame): Omit<SilkGeometry, "frame"> {
  const sides: Record<CopperSide, SilkMark[]> = {top: [], bottom: []};
  const warnings: string[] = [];
  const reach = board.rules.padDiameter / 2 + SILK_CLEARANCE_MM + SILK_RADIUS;
  const strokesInside = inset(frame, SILK_CLEARANCE_MM + SILK_RADIUS);
  const dotsInside = inset(frame, SILK_CLEARANCE_MM + PIN_ONE_MM / 2);
  for (const part of parts) {
    if (part.mountingHole || part.cornerMount) continue;
    if (!part.known) {
      warnings.push(`${part.ref} is not a part this editor knows, so it has no silkscreen outline or label.`);
      continue;
    }
    const pins = part.pins.filter(pin => isOnBoard(board, pin.at)).map(pin => ({...pin, point: mmOf(pin.at)}));
    if (!pins.length) continue;
    const bottomSide = part.side === "bottom" || part.bottomHeader;
    const marks = bottomSide ? sides.bottom : sides.top;
    const pinBox = {left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity};
    for (const {point: [x, y]} of pins) {
      pinBox.left = Math.min(pinBox.left, x);
      pinBox.right = Math.max(pinBox.right, x);
      pinBox.top = Math.min(pinBox.top, y);
      pinBox.bottom = Math.max(pinBox.bottom, y);
    }
    // The outline keeps clear of its pads: the body, or if that is smaller, the pins and room for their pads.
    const body: Box | undefined = part.body && {
      left: part.body.left * HOLE_PITCH_MM, top: part.body.top * HOLE_PITCH_MM, right: part.body.right * HOLE_PITCH_MM, bottom: part.body.bottom * HOLE_PITCH_MM,
    };
    const box: Box | undefined = body && {
      left: Math.min(body.left, pinBox.left - reach), top: Math.min(body.top, pinBox.top - reach),
      right: Math.max(body.right, pinBox.right + reach), bottom: Math.max(body.bottom, pinBox.bottom + reach),
    };
    const middle: [number, number] = [(pinBox.left + pinBox.right) / 2, (pinBox.top + pinBox.bottom) / 2];
    if (box && !drawBody(marks, box, strokesInside)) {
      warnings.push(`${part.ref} has an outline that doesn't fully fit on the board.`);
    }
    // The label must stay clear of this part's polarity or pin-1 mark as well as its body.
    let mark: Box | undefined;
    if (pins.length === 2 && part.pins.length === 2) {
      // A part with two leads: a line between its pads, if they're far enough apart to have room for one, and
      // its polarity by what its leads are called (a diode's and an LED's K, an electrolytic's +).
      const [a, b] = pins;
      const dx = b.point[0] - a.point[0], dy = b.point[1] - a.point[1];
      const length = Math.hypot(dx, dy);
      const ux = length ? dx / length : 1, uy = length ? dy / length : 0;
      if (length > 2 * reach && !box) {
        const line: Stroke = [[a.point[0] + ux * reach, a.point[1] + uy * reach], [b.point[0] - ux * reach, b.point[1] - uy * reach]];
        if (strokeFits(strokesInside, line)) marks.push({kind: "line", points: line});
        else warnings.push(`${part.ref} has no room on the board for its outline.`);
      }
      const cathode = pins.find(pin => pin.label?.toUpperCase() === "K");
      const plus = pins.find(pin => pin.label === "+");
      if (cathode) {
        // A bar across the line at the cathode's end, as a diode's symbol has it.
        const sx = cathode === a ? ux : -ux, sy = cathode === a ? uy : -uy;
        const gap = 0.1;
        const cx = cathode.point[0] + sx * (reach + gap), cy = cathode.point[1] + sy * (reach + gap);
        const bar: Stroke = [[cx - sy * POLARITY_BAR_MM / 2, cy + sx * POLARITY_BAR_MM / 2], [cx + sy * POLARITY_BAR_MM / 2, cy - sx * POLARITY_BAR_MM / 2]];
        if (length >= 2 * reach + gap && strokeFits(strokesInside, bar)) {
          marks.push({kind: "line", points: bar});
          mark = strokeBounds([bar]);
        } else warnings.push(`${part.ref} has no room on the board for its cathode mark between its leads.`);
      } else if (plus) {
        // Letter the positive lead, trying the other side if the first faces out of the board.
        const strokes = textStrokes("+", PLUS_SIZE);
        const halfX = GLYPHS["+"].width * PLUS_SIZE / 2, halfY = GLYPH_HEIGHT_MM * PLUS_SIZE / 2;
        const [nx, ny] = Math.abs(dx) >= Math.abs(dy) ? [0, 1] : [1, 0];
        const offset = reach + (nx ? halfX : halfY);
        const ink = strokeBounds(strokes);
        for (const sign of [-1, 1]) {
          const x = plus.point[0] + nx * sign * offset - halfX, y = plus.point[1] + ny * sign * offset - halfY;
          if (!inside(strokesInside, x + ink.left, y + ink.top) || !inside(strokesInside, x + ink.right, y + ink.bottom)) continue;
          drawAt(marks, strokes, x, y);
          mark = {left: x + ink.left, top: y + ink.top, right: x + ink.right, bottom: y + ink.bottom};
          break;
        }
        if (!mark) warnings.push(`${part.ref} has no room on the board for its + mark.`);
      }
    }
    // Pin 1's mark on a part of more than two pins: a dot outside the pad, away from the middle (straight away
    // from it, else along an axis), wherever it's on the board with clearance.
    const first = pins.find(pin => pin.pin === 1);
    if (first && part.pins.length > 2) {
      const [dx, dy] = [first.point[0] - middle[0], first.point[1] - middle[1]];
      const away = Math.hypot(dx, dy);
      const distance = board.rules.padDiameter / 2 + SILK_CLEARANCE_MM + PIN_ONE_MM / 2;
      const directions: [number, number][] = away > 1e-9
        ? [[dx / away, dy / away], [Math.sign(dx), 0], [0, Math.sign(dy)]] : [[-1, 0], [0, -1]];
      const spot = directions.filter(([ux, uy]) => ux || uy).map(([ux, uy]): [number, number] => [first.point[0] + ux * distance, first.point[1] + uy * distance])
        .find(([x, y]) => inside(dotsInside, x, y));
      if (spot) {
        const [x, y] = spot;
        marks.push({kind: "dot", x, y, diameter: PIN_ONE_MM});
        mark = inset({left: x, top: y, right: x, bottom: y}, SILK_RADIUS - PIN_ONE_MM / 2);
      } else warnings.push(`${part.ref} has no room on the board for its pin 1 mark.`);
    }
    // The reference: above the part, else below it, else inside its outline (a chip's middle), else left out.
    if (!part.ref.trim()) continue;
    const across = textWidth(part.ref, LABEL_SIZE);
    const glyphs = textStrokes(part.ref, LABEL_SIZE);
    const strokes = bottomSide ? mirrorStrokes(glyphs, across) : glyphs;
    const ink = strokeBounds(strokes);
    const minX = strokesInside.left - ink.left, maxX = strokesInside.right - ink.right;
    const x = Math.max(minX, Math.min(middle[0] - across / 2, maxX));
    const gap = SILK_CLEARANCE_MM + STROKE_WIDTH_MM;
    const shared = mark && x + ink.right + gap > mark.left && x + ink.left - gap < mark.right ? mark : undefined;
    const top = Math.min(box?.top ?? pinBox.top - reach + SILK_RADIUS, shared?.top ?? Infinity);
    const bottom = Math.max(box?.bottom ?? pinBox.bottom + reach - SILK_RADIUS, shared?.bottom ?? -Infinity);
    const candidates = [top - gap - ink.bottom, bottom + gap - ink.top];
    if (box) {
      const inner = inset(box, reach);
      const insideY = (box.top + box.bottom - ink.top - ink.bottom) / 2;
      const clearOfMark = !shared || insideY + ink.bottom + gap <= shared.top || insideY + ink.top - gap >= shared.bottom;
      if (clearOfMark && inside(inner, x + ink.left, insideY + ink.top) && inside(inner, x + ink.right, insideY + ink.bottom)) {
        // A module can have pins in the middle as well as round its edges.
        const clear = pins.every(({point: [px, py]}) =>
          Math.hypot(Math.max(x + ink.left - px, px - x - ink.right, 0),
            Math.max(insideY + ink.top - py, py - insideY - ink.bottom, 0)) >= reach);
        if (clear) candidates.push(insideY);
      }
    }
    const y = strokes.length && candidates.find(at =>
      inside(strokesInside, x + ink.left, at + ink.top) && inside(strokesInside, x + ink.right, at + ink.bottom));
    if (typeof y === "number") drawAt(marks, strokes, x, y);
    else warnings.push(`${part.ref} has no room on the board for its label.`);
  }
  return {top: sides.top, bottom: sides.bottom, warnings};
}

/** The silkscreen of the project's PCB (a project file whose own board is one), worked out from its parts' pins. */
export function silkGeometry(project: ProjectFile, parts: readonly PartPins[] = partPins(project)): SilkGeometry {
  const {board} = project;
  if (!isPcbBoard(board)) throw new Error("A silkscreen needs a PCB.");
  const frame = fabFrame(board);
  return {...silkMarks(parts, board, frame), frame};
}

// A side's marks as a Gerber layer, drawn in their order with the silkscreen's pen.
function silkLayer(marks: readonly SilkMark[], frame: FabFrame): GerberLayer {
  const layer = new GerberLayer(frame);
  for (const mark of marks) {
    if (mark.kind === "line") layer.draw(silkPen, mark.points);
    else layer.flash(pen(mark.diameter), mark.x, mark.y);
  }
  return layer;
}

// Every hole to drill, each place once at its largest drill: a through-hole pin (not a surface-mount pad), a
// jumper link's end and a via at the board's drill or the part's own where that is bigger (`drillMm`), and the
// mounting holes (the board's own, and pinless hardware's at its own size).
function holesOf(project: ProjectFile, board: SavedPcb, parts: readonly PartPins[]): {electrical: Hole[]; mounting: Hole[]; warnings: string[]} {
  const {drill} = board.rules;
  const warnings: string[] = [];
  const entries = new Map(project.placedAdvancedComponents.map(entry => [entry.ref, entry]));
  const electrical = new Map<string, Hole>(), mounting = new Map<string, Hole>();
  const drillAt = (holes: Map<string, Hole>, at: readonly number[], diameter: number) => {
    const [x, y] = mmOf(at);
    const key = `${Math.round(x * 1e6)},${Math.round(y * 1e6)}`;
    const old = holes.get(key);
    if (!old || old.diameter < diameter) holes.set(key, {x, y, diameter});
  };
  for (const {center} of mountingHoles(board)) drillAt(mounting, center, MOUNT_MM);
  for (const part of parts) {
    const entry = entries.get(part.ref);
    const own = entry ? catalogDefinitionFor(entry)?.drillMm : undefined;
    if (part.cornerMount) {
      const hole = entry && cornerHole(board, entry.at);
      if (!hole) warnings.push(`${part.ref} is fixed in a corner mounting hole this board doesn't have.`);
      else if (own) drillAt(mounting, hole.center, own);
      else warnings.push(`${part.ref} needs a corner drill size that isn't known; the board's own hole is unchanged.`);
    } else if (part.mountingHole) {
      if (!isOnBoard(board, part.mountingHole)) continue;
      if (own) drillAt(mounting, part.mountingHole, own);
      else warnings.push(`${part.ref} is hardware with a hole whose size isn't known, so it isn't drilled.`);
    } else if (part.side !== "bottom") {
      for (const pin of part.pins) if (isOnBoard(board, pin.at)) drillAt(electrical, pin.at, Math.max(drill, own ?? 0));
    }
  }
  for (const wire of project.wires) {
    if (isTrace(wire) || isSolderPath(wire)) continue;
    for (const at of [wire.from, wire.to]) if (isOnBoard(board, at)) drillAt(electrical, at, drill);
  }
  for (const at of board.vias) if (copperOnBoard(board, at)) drillAt(electrical, at, drill);
  let shared = false;
  for (const [key, hole] of mounting) {
    const pin = electrical.get(key);
    if (!pin) continue;
    electrical.delete(key);
    hole.diameter = Math.max(hole.diameter, pin.diameter);
    shared = true;
  }
  if (shared) warnings.push("A mounting hole shares a drill with a pin or via. It is exported once, as an unplated hole.");
  return {electrical: [...electrical.values()], mounting: [...mounting.values()], warnings};
}

/**
 * The files of the project's PCB, which is a project file whose own board is one (`layoutProject(project, "pcb")`;
 * nothing for any other), and whatever couldn't be made as it should be, in words. F_Cu and F_Mask are left out of a
 * board of one layer, which has no copper on top; PTH.drl when no hole is plated, NPTH.drl when no hole is unplated.
 */
export function fabricationFiles(project: ProjectFile, options: FabOptions): FabSet {
  const {board} = project;
  if (!isPcbBoard(board)) return {files: [], warnings: []};
  const created = options.when.toISOString().replace(/(\.\d+)?Z$/, "+00:00");
  const header = {software: FAB_SOFTWARE, created};
  const plated = options.plated ?? board.plated;
  const frame = fabFrame(board);
  const sides = copperSides(board);
  const items = pcbCopper(project);
  const parts = partPins(project);
  const silk = silkGeometry(project, parts);
  const files: FabFile[] = [];
  const add = (name: string, what: string, layer: GerberLayer, fileFunction: string, polarity: "Positive" | "Negative" = "Positive") =>
    files.push({name, what, text: layer.text({fileFunction, polarity}, header)});
  // Copper is numbered from the top: a one-layer board's only layer is its first, on the bottom.
  const bottomLayer = sides.length;

  if (sides.includes("top")) add(FAB_NAMES.topCopper, "Top copper", copperLayer(items, "top", frame), "Copper,L1,Top");
  add(FAB_NAMES.bottomCopper, "Bottom copper", copperLayer(items, "bottom", frame), `Copper,L${bottomLayer},Bot`);
  if (sides.includes("top")) add(FAB_NAMES.topMask, "Top solder mask", maskLayer(items, "top", frame), "Soldermask,Top", "Negative");
  add(FAB_NAMES.bottomMask, "Bottom solder mask", maskLayer(items, "bottom", frame), "Soldermask,Bot", "Negative");
  add(FAB_NAMES.topSilk, "Top silkscreen", silkLayer(silk.top, frame), "Legend,Top");
  add(FAB_NAMES.bottomSilk, "Bottom silkscreen", silkLayer(silk.bottom, frame), "Legend,Bot");
  add(FAB_NAMES.outline, "Board outline", outlineLayer(frame), "Profile,NP");

  const {electrical: holes, mounting, warnings} = holesOf(project, board, parts);
  const layers = sides.length === 1 ? 1 : 2;
  const drills = [
    excellonFile(plated ? holes : [], "plated", layers, frame, FAB_SOFTWARE, created),
    excellonFile(plated ? mounting : [...holes, ...mounting], "unplated", layers, frame, FAB_SOFTWARE, created),
  ];
  if (drills[0]) files.push({name: FAB_NAMES.plated, what: "Plated holes (pins and vias)", text: drills[0]});
  if (drills[1]) files.push({name: FAB_NAMES.unplated, what: plated ? "Unplated holes (mounting)" : "Unplated holes (pins, vias and mounting)", text: drills[1]});
  return {files, warnings: [...silk.warnings, ...warnings]};
}
