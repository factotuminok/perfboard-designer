import {LAYOUT_KINDS, layoutField} from "../../project-file/layouts";
import {DEFAULT_APPEARANCES} from "../../project-file/board-appearance";
import {DEFAULT_PERFBOARD_GRID} from "../../project-file/board-size";
import {DEFAULT_PROJECT_NAME} from "../project/current-project";
import {savedBoardFor} from "../project/new-board";

// A project nobody has started: the empty one every fresh browser opens with. It's not worth a
// place on the server (every browser would add one of its own), so the sync leaves it alone until it
// has something on it or a name of its own. Before a copy is thrown away without the server having
// it, more is asked of it: that nothing at all was set (isUntouchedProject()).

// "Untitled project", or "Untitled project 2" where that name was taken (unusedProjectName()).
export function isDefaultName(name: string): boolean {
  const trimmed = name.trim();
  return trimmed.startsWith(DEFAULT_PROJECT_NAME) && /^( \d+)?$/.test(trimmed.slice(DEFAULT_PROJECT_NAME.length));
}

// What a layout holds: holes with a note, wires, parts of any kind, cuts, panels, a PCB's vias.
const ITEM_FIELDS = ["pads", "wires", "placedIcs", "placedStandardComponents", "placedAdvancedComponents"];

const isEmpty = (value: unknown) => value === undefined || value === null || (Array.isArray(value) && value.length === 0);

function layoutHasItems(layout: unknown): boolean {
  if (layout === undefined || layout === null) return false;
  if (typeof layout !== "object") return true;
  const entries = layout as Record<string, unknown>;
  if (ITEM_FIELDS.some(field => !isEmpty(entries[field]))) return true;
  const board = entries.board;
  if (board && typeof board === "object") {
    const {cuts, panels, vias} = board as Record<string, unknown>;
    return !isEmpty(cuts) || !isEmpty(vias) || panels !== undefined;
  }
  return false;
}

// Whether `file`, a project file as stored (its text parsed), is blank and called by the default
// name: nothing on its board, breadboard or PCB, no schematic, requirements, description, build
// order or programs. Anything it doesn't understand counts as content, so it's still kept.
export function isBlankProject(file: unknown, name: string): boolean {
  if (!isDefaultName(name) || !file || typeof file !== "object") return false;
  const project = file as Record<string, unknown>;
  if (!["schematic", "requirements", "build"].every(field => project[field] === undefined || project[field] === null)) return false;
  if (!isEmpty(project.programs) || (typeof project.description === "string" ? project.description.trim() : !isEmpty(project.description))) return false;
  // The board's own layout is the file; the others are in a field of theirs.
  const layouts = LAYOUT_KINDS.map(kind => layoutField(kind)).map(field => field === undefined ? project : project[field]);
  return !layouts.some(layoutHasItems);
}

// A value as text with every object's keys in order, to compare by content.
const canonical = (value: unknown) => JSON.stringify(value, (_key, item: unknown) =>
  item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : 1)) : item);

// Blank, and on the board every new project starts with: no size, hole names, look or mounting holes
// of its own, and no breadboard or PCB begun.
export function isUntouchedProject(file: unknown, name: string): boolean {
  if (!isBlankProject(file, name)) return false;
  const project = file as Record<string, unknown>;
  if (LAYOUT_KINDS.some(kind => {
    const field = layoutField(kind);
    return field !== undefined && project[field] !== undefined;
  })) return false;
  const plain = savedBoardFor({type: "perfboard", strips: "horizontal", ...DEFAULT_PERFBOARD_GRID, appearances: DEFAULT_APPEARANCES});
  return canonical(project.board) === canonical(plain);
}
