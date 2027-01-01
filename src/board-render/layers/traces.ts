import {gridToPx} from "../../project-file/grid";
import type {ProjectFile} from "../../project-file/project-file";
import {isPcbBoard} from "../../project-file/board-kinds";
import {CopperItem, pcbCopper} from "../../project-file/pcb/pcb-copper";
import {CopperShape, MM_PER_GRID} from "../../project-file/pcb/copper";
import {isTrace} from "../../project-file/wire-path";
import {BoardView, isHovered, isSelected, soleSelected} from "../board-view";
import {INK} from "../ink";
import type {Painter, Point} from "../painter/painter";
import {PCB_BOTTOM_COPPER, PCB_BOTTOM_OPACITY, PCB_TOP_COPPER, PX_PER_MM, SELECTION_COLOR} from "../palette";
import {drawWireHandles} from "./wires";

// An etched PCB's copper as the editor draws it, from the same shapes the nets and the checks measure
// (project-file/pcb/pcb-copper.ts), so what's drawn is what's joined and what's too close: every pad, via and
// trace at its real size in millimetres, each side in its own colour. The bottom copper shows through the
// board from above, a little fainter, under the top's. Drawn straight after the bare board, so parts, holes
// and wires stand on it as they stand on a board. Pure like the rest of the renderer.

const HOVER_COLOR = "#94a3b8";
// In the circuit view a pad is a quiet ring: the nets' colours are on the traces and on each pad's dot.
const CIRCUIT_PAD = "#2c4038";
// How much wider than a trace its glow is, in drawing px.
const SELECTED_GLOW = 6;
const HOVERED_GLOW = 3;
// A trace seen in the circuit view, and the bottom's in it, faint as the bottom jumpers are.
const CIRCUIT_BOTTOM = 0.6;

const px = (mm: number) => gridToPx(mm / MM_PER_GRID);
const point = ([x, y]: readonly [number, number]): Point => ({x: px(x), y: px(y)});

export interface CopperOptions {
  // A black and white printer: all copper black.
  ink?: boolean;
  // The circuit view: each trace in its net's colour (by the wire's index), pads quiet.
  netColors?: string[];
  // Seen from the solder side: the bottom copper in full, the top's faint through the board.
  fromBelow?: boolean;
  // The selected trace's handles, drawn here unless the caller draws them over everything (false).
  handles?: boolean;
}

// A shape's picture: a round pad, a rectangle or a stroke, in drawing px.
function paintShape(painter: Painter, shape: CopperShape, paint: string) {
  switch (shape.kind) {
  case "round":
    painter.circle(px(shape.x), px(shape.y), shape.radius * PX_PER_MM, {fill: paint});
    break;
  case "rect":
    painter.rect(px(shape.left), px(shape.top), (shape.right - shape.left) * PX_PER_MM, (shape.bottom - shape.top) * PX_PER_MM, {fill: paint});
    break;
  case "stroke":
    painter.line(shape.points.map(point), {paint, width: shape.width * PX_PER_MM, cap: "round", join: "round"});
    break;
  }
}

// What one side's copper is painted in.
function colorOf(item: CopperItem, options: CopperOptions): string {
  if (options.ink) return INK;
  if (options.netColors) {
    if ("wire" in item.place) return options.netColors[item.place.wire];
    return CIRCUIT_PAD;
  }
  return item.side === "top" ? PCB_TOP_COPPER : PCB_BOTTOM_COPPER;
}

// The copper of the project's PCB, and the glow under a selected or hovered trace with its handles when it's
// the one thing selected. Nothing for a board that isn't a PCB.
export function drawPcbCopper(painter: Painter, project: ProjectFile, view: BoardView, options: CopperOptions = {}) {
  if (!isPcbBoard(project.board)) return;
  const items = pcbCopper(project);
  const glow = (item: CopperItem) => {
    if (!("wire" in item.place) || item.shape.kind !== "stroke") return;
    const thing = {kind: "wire", index: item.place.wire} as const;
    const selected = isSelected(view, thing);
    if (!selected && !isHovered(view, thing)) return;
    painter.line(item.shape.points.map(point), {
      paint: selected ? SELECTION_COLOR : HOVER_COLOR, width: item.shape.width * PX_PER_MM + (selected ? SELECTED_GLOW : HOVERED_GLOW), cap: "round", join: "round",
    });
  };
  const far = options.fromBelow ? "top" : "bottom";
  for (const side of options.fromBelow ? ["top", "bottom"] as const : ["bottom", "top"] as const) {
    const onSide = items.filter(item => item.side === side);
    if (!onSide.length) continue;
    const faint = side === far && !options.ink;
    painter.group({opacity: options.netColors ? (faint ? CIRCUIT_BOTTOM : 1) : faint ? PCB_BOTTOM_OPACITY : 1, isolate: true}, () => {
      // A trace's glow under all the side's copper, so it lights only the edge.
      for (const item of onSide) glow(item);
      for (const item of onSide) paintShape(painter, item.shape, colorOf(item, options));
    });
  }
  if (options.handles === false) return;
  const sole = soleSelected(view);
  const handled = sole?.kind === "wire" ? project.wires[sole.index] : undefined;
  if (handled && isTrace(handled)) drawWireHandles(painter, handled);
}

