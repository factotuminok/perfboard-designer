import {fileVersionFor, ProjectFile} from "./project-file";
import {placedEntries, type PlacedEntry} from "./part-plans";
import {
  hasLayout, hasLayoutItems, LAYOUT_KINDS, type LayoutEntries, layoutBoardType, layoutEntries, layoutField, layoutFields, layoutInEditor, type LayoutKind, layoutNameFor,
} from "./layout-list";

// A project's circuit is built in several ways, its builds: soldered on its board (a perfboard or a
// stripboard, the file's own `board`, `wires` and parts), plugged into a breadboard (the file's
// `breadboard`) and etched as a PCB (the file's `pcb`). Each is a layout: a board, its wires and its parts, the same parts in every build (by
// `instanceId`). The circuit they build is the project's: its schematic, its requirements, its description.
//
// The builds are a list (layout-list.ts), each naming the project field that holds its layout (the
// board's is the file itself). Whatever works through every build (layoutEntries(), withLayout(),
// projectParts(), withTwinsInStep(), initialLayout(), the editor's held layouts) loops over that list, so
// a new build is a line in it and not a branch in each of them.
//
// Everything that reads a board reads one project file, so a build is handed to it as one
// (layoutProject(), breadboardProject()): its board, wires and parts in the file's places, the
// project's circuit as it is. A change made to that is put back with withLayout(). Pure, like the rest of
// src/project-file/.

export {
  emptyBreadboard, emptyLayoutEntries, emptyPcb, hasLayout, hasLayoutItems, keepsLayout, LAYOUT_KINDS, type LayoutDefinition, type LayoutEntries, layoutEntries, layoutField,
  layoutInEditor, layoutLabel, type LayoutKind, layoutNameFor, layoutsOf, registerLayoutKindForTests, unregisterLayoutKindForTests,
} from "./layout-list";

// Prefer the populated build. With several the editor can restore the last one looked at (`preferred`),
// else the first of them in the list.
export function initialLayout(project: ProjectFile, preferred: LayoutKind = "board"): LayoutKind {
  const populated = LAYOUT_KINDS.filter(kind => kind === "board"
    ? !!project.board.panels || hasLayoutItems(project) || (project.board.type === "stripboard" && project.board.cuts.length > 0)
    : hasLayout(project, kind) && hasLayoutItems(layoutEntries(project, kind)));
  if (populated.length) return populated.length > 1 && populated.includes(preferred) ? preferred : populated[0];
  // Nothing built yet: a build that was opened (a breadboard's size set) over the board.
  return LAYOUT_KINDS.find(kind => kind !== "board" && hasLayout(project, kind)) ?? "board";
}

// The build the editor opens a project on: initialLayout(), but the board where that's a build the editor
// can't show yet (a PCB that is the only one with anything on it, until the editor has its button).
export function editorLayout(project: ProjectFile, preferred?: LayoutKind): LayoutKind {
  const kind = initialLayout(project, preferred);
  return layoutInEditor(kind) ? kind : "board";
}

// A layout as a project file of its own: its board, notes, wires and parts in the file's places,
// and the project's circuit (requirements, schematic, description) and custom chips as they are. The
// board's build order is the board's alone, so no other build has one; nor does a build hold another.
export function layoutProject(project: ProjectFile, kind: LayoutKind): ProjectFile {
  if (!layoutField(kind)) return project;
  const view: ProjectFile = {...project, ...layoutEntries(project, kind)};
  delete view.build;
  for (const field of layoutFields()) delete (view as unknown as Record<string, unknown>)[field];
  return {...view, version: fileVersionFor(view)};
}

export function breadboardProject(project: ProjectFile): ProjectFile {
  return layoutProject(project, "breadboard");
}

// The project with `kind`'s layout replaced by `entries` (a layout's project file, as
// layoutProject() gave it and a change left it): for programs that change a layout as a file.
export function withLayout(project: ProjectFile, kind: LayoutKind, entries: LayoutEntries): ProjectFile {
  const field = layoutField(kind), boardType = layoutBoardType(kind);
  const {board, pads, wires, placedIcs, placedStandardComponents, placedAdvancedComponents} = entries;
  if (!field) {
    const next = {...project, board, pads, wires, placedIcs, placedStandardComponents, placedAdvancedComponents};
    return {...next, version: fileVersionFor(next)};
  }
  if (boardType && board.type !== boardType) throw new Error(`A ${layoutNameFor(kind, board)}'s layout must be on a ${boardType}.`);
  const next = {...project, [field]: {board, pads, wires, placedIcs, placedStandardComponents, placedAdvancedComponents}};
  return {...next, version: fileVersionFor(next)};
}

// Every part of the project by identity, on any build: the board's first, then those only on the
// later builds, in the list's order. What the schematic and the refs follow.
export function projectParts(project: ProjectFile): Map<string, PlacedEntry> {
  const parts = placedEntries(project);
  for (const kind of LAYOUT_KINDS) {
    if (kind === "board" || !hasLayout(project, kind)) continue;
    for (const [id, entry] of placedEntries(layoutEntries(project, kind))) if (!parts.has(id)) parts.set(id, entry);
  }
  return parts;
}

// The builds a circuit can be brought from onto the build being edited: every other build in the list,
// the most populated first (`parts`: how many parts each has), ties in the list's order. The first is the
// one to offer; with a single other build that is the only one.
export interface CircuitSource {
  kind: LayoutKind;
  parts: number;
}

export function circuitSources(active: LayoutKind, parts: (kind: LayoutKind) => number): CircuitSource[] {
  return LAYOUT_KINDS.filter(kind => kind !== active).map(kind => ({kind, parts: parts(kind)})).sort((a, b) => b.parts - a.parts);
}

// Gives `target`'s parts the facts (ref, value, colour, pin names) their twins have in `source`: true
// when any changed.
function takeFacts(target: LayoutEntries, source: Map<string, PlacedEntry>): boolean {
  let changed = false;
  const follow = (id: string | undefined, apply: (twin: PlacedEntry) => boolean) => {
    const twin = id === undefined ? undefined : source.get(id);
    if (twin && apply(twin)) changed = true;
  };
  for (const entry of target.placedIcs) {
    follow(entry.instanceId, twin => twin.kind === "ic" && twin.entry.ref !== entry.ref && !!(entry.ref = twin.entry.ref));
  }
  for (const entry of target.placedStandardComponents) {
    follow(entry.instanceId, twin => {
      if (twin.kind !== "standard-component") return false;
      const {ref, value, color} = twin.entry;
      if (entry.ref === ref && entry.value === value && entry.color === color) return false;
      entry.ref = ref;
      if (value) entry.value = value; else delete entry.value;
      if (color) entry.color = color; else delete entry.color;
      return true;
    });
  }
  for (const entry of target.placedAdvancedComponents) {
    follow(entry.instanceId, twin => {
      if (twin.kind !== "advanced-component") return false;
      const {ref, value, pinDescription} = twin.entry;
      if (entry.ref === ref && entry.value === value && JSON.stringify(entry.pinDescription) === JSON.stringify(pinDescription)) return false;
      entry.ref = ref;
      if (value) entry.value = value; else delete entry.value;
      if (pinDescription) entry.pinDescription = {...pinDescription}; else delete entry.pinDescription;
      return true;
    });
  }
  return changed;
}

// The parts on the other builds take the facts (ref, value, colour, pin names) the same parts have
// on build `from`: after a change made there, so a part is one part on all of them. For programs that
// change a layout as a file (the editor keeps its builds in step as it goes).
export function withTwinsInStep(project: ProjectFile, from: LayoutKind): ProjectFile {
  if (!hasLayout(project, from)) return project;
  const source = placedEntries(layoutEntries(project, from));
  let result = project;
  for (const kind of LAYOUT_KINDS) {
    if (kind === from || !hasLayout(project, kind)) continue;
    const target = structuredClone(layoutEntries(project, kind));
    if (takeFacts(target, source)) result = withLayout(result, kind, target);
  }
  return result;
}
