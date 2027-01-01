import {BoardGrid, boardSizeMm, DEFAULT_PERFBOARD_BORDER} from "./board-size";
import {isPcbType} from "./board-kinds";
import type {SavedPcb, SavedPerfboard, SavedStripboard, SolderedBoardType} from "./project-file";

// Optional, descriptive project data. The electrical pattern is always the board type.
// Missing settings, including those in older project files, use the board type's default.
export interface BoardAppearance {
  color: string;
  finish: "tin" | "copper" | "gold";
  sides: "single" | "double";
  pads: "round" | "square" | "locator";
  silk: "auto" | "white" | "black" | "none";
  // Older saves could have mounting checked in a preset but no room to draw it.
  autoMargins?: true;
  edgePads?: boolean;
  mounting: boolean;
  rounded: boolean;
}

export const BOARD_COLORS = {
  Green: "#126346", Brown: "#a16b3f", Black: "#24282d", Blue: "#184d91",
  Red: "#a92e34", White: "#f0eee3", Purple: "#563785",
};

const standard: BoardAppearance = {
  color: BOARD_COLORS.Green, finish: "tin", sides: "double", pads: "round",
  silk: "auto", autoMargins: true, mounting: true, rounded: true,
};

const green: BoardAppearance = {...standard, ...DEFAULT_PERFBOARD_BORDER, silk: "white"};

const phenolic: BoardAppearance = {
  ...standard, color: BOARD_COLORS.Brown, finish: "copper", sides: "single",
  silk: "none", mounting: false, rounded: false,
};

// A PCB's look: green solder mask, tinned copper, white silkscreen, square-cornered, and no mounting holes
// until the board asks for them (a perfboard starts with them). Only the colour, finish, silk, mounting
// and corners mean anything on a PCB: its sides are its `layers` and its pads are round.
export const PCB_APPEARANCE: BoardAppearance = {
  ...standard, silk: "white", mounting: false, rounded: false,
};

// Presets are starting points. Only the user's actual choices go in the file, never
// an index into a catalogue whose contents may change.
export const BOARD_PRESETS: Record<SolderedBoardType, {name: string; appearance: BoardAppearance}[]> = {
  perfboard: [
    {name: "Green FR-4", appearance: green},
    {name: "Phenolic", appearance: phenolic},
    {name: "Black & gold", appearance: {...standard, color: BOARD_COLORS.Black, finish: "gold"}},
    {name: "Blue FR-4", appearance: {...standard, color: BOARD_COLORS.Blue}},
    {name: "Red FR-4", appearance: {...standard, color: BOARD_COLORS.Red}},
    {name: "White FR-4", appearance: {...standard, color: BOARD_COLORS.White}},
  ],
  stripboard: [
    {name: "Phenolic", appearance: phenolic},
    {name: "Tinned", appearance: {...phenolic, color: "#bd9058", finish: "tin", silk: "auto"}},
    {name: "Green FR-4", appearance: {...standard, sides: "single", mounting: false}},
  ],
};

// The look a board of a type has when its file says none: a perfboard's or a stripboard's, or the PCB's.
export type AppearanceType = SolderedBoardType | "pcb";

export const DEFAULT_APPEARANCES: Readonly<Record<AppearanceType, BoardAppearance>> = {
  perfboard: green, stripboard: phenolic, pcb: PCB_APPEARANCE,
};

// Renderers may also receive a board assembled in memory, without going through the file reader.
export function boardAppearance(board: SavedPerfboard | SavedStripboard | SavedPcb): BoardAppearance {
  return board.appearance ?? DEFAULT_APPEARANCES[board.type];
}

// Project files and remembered preferences are untrusted. In particular, never
// forward arbitrary CSS (URLs, etc.) into the SVG or canvas painter.
export function readAppearance(type: AppearanceType, value: unknown, grid?: Pick<BoardGrid, "cols" | "rows">): BoardAppearance {
  const base = DEFAULT_APPEARANCES[type];
  if (!value || typeof value !== "object" || Array.isArray(value)) return {...base};
  const a = value as Record<string, unknown>;
  const validColor = typeof a.color === "string" && /^#[0-9a-f]{6}$/i.test(a.color);
  // A perfboard's or stripboard's look without a colour is not a look anyone chose; a PCB's is only its
  // mounting holes and the like, and keeps the mask's own colour.
  if (!validColor && !isPcbType(type)) return {...base};
  // Preserve the old outline on load. A preset used to save options even
  // on grids where the controls were disabled and the options had no effect.
  const legacy = !isPcbType(type) && grid && a.autoMargins !== true && boardSizeMm({...grid, type, appearance: {mounting: true}}).expanded;
  return {
    autoMargins: true,
    color: validColor ? (a.color as string).toLowerCase() : base.color,
    finish: a.finish === "copper" || a.finish === "tin" || a.finish === "gold" ? a.finish : base.finish,
    sides: type === "perfboard" && (a.sides === "single" || a.sides === "double") ? a.sides : base.sides,
    pads: type === "perfboard" && (a.pads === "square" || a.pads === "locator") ? a.pads : base.pads,
    silk: a.silk === "white" || a.silk === "black" || a.silk === "none" || a.silk === "auto" ? a.silk : base.silk,
    ...(!legacy && type === "perfboard" && a.edgePads === true ? {edgePads: true} : {}),
    mounting: !legacy && (typeof a.mounting === "boolean" ? a.mounting : base.mounting),
    rounded: typeof a.rounded === "boolean" ? a.rounded : base.rounded,
  };
}

export function sameAppearance(a: BoardAppearance, b: BoardAppearance): boolean {
  return a.color === b.color && a.finish === b.finish && a.sides === b.sides && a.pads === b.pads
    && !!a.edgePads === !!b.edgePads && a.silk === b.silk && a.mounting === b.mounting && a.rounded === b.rounded;
}
