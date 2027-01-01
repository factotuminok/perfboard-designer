import {breadboardBoard, type BreadboardSetup, BreadboardSize, DEFAULT_BREADBOARD_SIZE} from "./breadboard";
import type {ProjectFile, SavedBreadboardLayout, SavedBuildPlan, SavedPcbLayout} from "./project-file";
import {isBreadboardBoard, isPcbBoard} from "./board-kinds";
import {isNewPcb, pcbBoard} from "./pcb/pcb-board";

// The project's builds as a list (layouts.ts says what they are): each names the project field that
// holds its layout (the board's is the file itself). This is the list and what only needs the list, apart
// from project-file.ts and layouts.ts so both may use it. Pure, like the rest of src/project-file/.

// The builds that ship. The list behind it can be added to at run time by a test only
// (registerLayoutKindForTests()), which is why the functions below take a kind from the list, not from
// this union.
export type LayoutKind = "board" | "breadboard" | "pcb";

// What a layout holds: its board, the notes on its holes, its wires and its parts, and where its build has
// its own order (`build`, a PCB's: layoutBuildPlan()) the order to build it in.
export type LayoutEntries = Pick<ProjectFile, "board" | "pads" | "wires" | "placedIcs" | "placedStandardComponents" | "placedAdvancedComponents" | "build">;

// One build in the list.
export interface LayoutDefinition {
  kind: string;
  // What the build is called in words ("breadboard"; the board's, by its board, "perfboard" or "stripboard").
  name: (board: {type: string}) => string;
  // Its name on a button or a title ("Breadboard").
  label: string;
  // The project field that holds this build's layout. None for the board: its layout is the file's own.
  field?: string;
  // The type its board has to be (a layout put in the field with another is refused).
  boardType?: string;
  // The layout with nothing on it, for a project that has never had one. Every build but the board has one.
  empty?: () => LayoutEntries;
  // Whether a layout with nothing on it is worth keeping in the file (a breadboard of a size other than a
  // new one's).
  keepsWhenEmpty?: (entries: LayoutEntries) => boolean;
  // Whether the build has a build order of its own to set (the file's `build` for the board, the layout's
  // `build` for another). A build without one is built in the automatic order, and can't be changed.
  buildPlan?: true;
}

// A breadboard with nothing on it, of a size, or several side by side.
export function emptyBreadboard(setup: BreadboardSetup | BreadboardSize = DEFAULT_BREADBOARD_SIZE): SavedBreadboardLayout {
  return {board: breadboardBoard(setup), pads: [], wires: [], placedIcs: [], placedStandardComponents: [], placedAdvancedComponents: []};
}

// A PCB with nothing on it, as a new one is (pcb/pcb-board.ts), or of the size, sides and rules given.
export function emptyPcb(setup: Parameters<typeof pcbBoard>[0] = {}): SavedPcbLayout {
  return {board: pcbBoard(setup), pads: [], wires: [], placedIcs: [], placedStandardComponents: [], placedAdvancedComponents: []};
}

const LAYOUTS: LayoutDefinition[] = [
  {kind: "board", name: board => board.type === "stripboard" ? "stripboard" : "perfboard", label: "Board", buildPlan: true},
  {
    kind: "breadboard", name: () => "breadboard", label: "Breadboard", field: "breadboard", boardType: "breadboard", empty: () => emptyBreadboard(),
    keepsWhenEmpty: ({board}) => isBreadboardBoard(board) && (!!board.arrangement || board.size !== DEFAULT_BREADBOARD_SIZE || !!board.offBoardSpace),
  },
  {
    kind: "pcb", name: () => "PCB", label: "PCB", field: "pcb", boardType: "pcb", empty: () => emptyPcb(), buildPlan: true,
    keepsWhenEmpty: ({board}) => isPcbBoard(board) && !isNewPcb(board),
  },
];

// How many of them ship: what a test adds comes after.
const SHIPPED = LAYOUTS.length;

const KINDS: LayoutKind[] = LAYOUTS.map(({kind}) => kind as LayoutKind);

// Every build's kind, the board first, then in the order they were added to the list. The same array
// for good, so what is registered later shows in it.
export const LAYOUT_KINDS: readonly LayoutKind[] = KINDS;

function definitionOf(kind: string): LayoutDefinition {
  const found = LAYOUTS.find(layout => layout.kind === kind);
  if (!found) throw new Error(`There is no "${kind}" build.`);
  return found;
}

// For tests only, never called by the program: adds a build to the list after the ones that ship (as
// `pcb` was added after the breadboard), so what works through every build can be checked with one more. Undone by unregisterLayoutKindForTests().
export function registerLayoutKindForTests(definition: LayoutDefinition): void {
  if (LAYOUTS.some(({kind}) => kind === definition.kind)) throw new Error(`There is a "${definition.kind}" build already.`);
  if (!definition.field || !definition.empty) throw new Error("A build other than the board needs a field and an empty layout.");
  LAYOUTS.push(definition);
  KINDS.push(definition.kind as LayoutKind);
}

// For tests only: takes a build added by registerLayoutKindForTests() out of the list again.
export function unregisterLayoutKindForTests(kind: string): void {
  const at = LAYOUTS.findIndex(layout => layout.kind === kind);
  if (at < SHIPPED) throw new Error(`"${kind}" is not a build a test added.`);
  LAYOUTS.splice(at, 1);
  KINDS.splice(at, 1);
}

// What a build is called in words, given the project's own board: "breadboard", "perfboard", "stripboard".
export function layoutNameFor(kind: LayoutKind, board: {type: string}): string {
  return definitionOf(kind).name(board);
}

// What a build is called on a button or a title: "Board", "Breadboard".
export function layoutLabel(kind: LayoutKind): string {
  return definitionOf(kind).label;
}

const layoutIn = (project: object, {field}: LayoutDefinition): LayoutEntries | undefined =>
  field ? (project as Record<string, LayoutEntries | undefined>)[field] : undefined;

// Whether the project holds a layout for a build: the board always, the others once they have been opened.
export function hasLayout(project: object, kind: LayoutKind): boolean {
  const layout = definitionOf(kind);
  return !layout.field || !!layoutIn(project, layout);
}

// The project file's field that holds a build's layout: undefined for the board, whose layout is the file itself.
export function layoutField(kind: LayoutKind): string | undefined {
  return definitionOf(kind).field;
}

// Whether a build has a build order of its own to set: the board and the PCB do, the breadboard (nothing is soldered
// on it) doesn't.
export function layoutHasBuildPlan(kind: LayoutKind): boolean {
  return !!definitionOf(kind).buildPlan;
}

// A build's own build order in a project, if it has one set: the board's is the file's `build`, another's its
// layout's.
export function layoutBuildPlan(project: Pick<ProjectFile, "build">, kind: LayoutKind): SavedBuildPlan | undefined {
  const layout = definitionOf(kind);
  if (!layout.buildPlan) return undefined;
  return layout.field ? layoutIn(project, layout)?.build : project.build;
}

// The type a build's board has to be, where it has to be one ("breadboard"); undefined for the board.
export function layoutBoardType(kind: LayoutKind): string | undefined {
  return definitionOf(kind).boardType;
}

// Every project field that holds a build's layout (the board's, the file itself, has none).
export function layoutFields(): string[] {
  return LAYOUTS.flatMap(({field}) => field ?? []);
}

// A layout with nothing on it, for a build that has none yet (not the board, which always does).
export function emptyLayoutEntries(kind: LayoutKind): LayoutEntries {
  const empty = definitionOf(kind).empty;
  if (!empty) throw new Error(`The ${kind} is always there.`);
  return empty();
}

// Whether a layout has anything on it: a part, a wire, a note.
export function hasLayoutItems(layout: Omit<LayoutEntries, "board">): boolean {
  return !!(layout.pads.length || layout.wires.length || layout.placedIcs.length
    || layout.placedStandardComponents.length || layout.placedAdvancedComponents.length);
}

// Whether a layout is worth keeping in the file: something on it, or a size or space other than a new one's.
export function keepsLayout(kind: LayoutKind, entries: LayoutEntries): boolean {
  const layout = definitionOf(kind);
  return (!layout.boardType || entries.board.type === layout.boardType) && (hasLayoutItems(entries) || !!layout.keepsWhenEmpty?.(entries));
}

// A build's layout in a project: the board's, or the layout its field holds (an empty one when it has none).
export function layoutEntries(project: LayoutEntries, kind: LayoutKind): LayoutEntries {
  const layout = definitionOf(kind);
  if (layout.field) return layoutIn(project, layout) ?? emptyLayoutEntries(kind);
  const {board, pads, wires, placedIcs, placedStandardComponents, placedAdvancedComponents} = project;
  return {board, pads, wires, placedIcs, placedStandardComponents, placedAdvancedComponents};
}

// Every layout the project holds, the board's first: what reads the parts on all of them.
export function layoutsOf(project: LayoutEntries): LayoutEntries[] {
  return LAYOUT_KINDS.filter(kind => hasLayout(project, kind)).map(kind => layoutEntries(project, kind));
}
