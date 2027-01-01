import {withPanelCuts} from "../../project-file/panels";
import {DotState} from "../../state/DotState";
import {LineState} from "../../state/LineState";
import {PartState} from "../../state/PartState";
import {Canvas} from "../../state/Canvas";
import {Ic} from "../ic";
import type {PlacedStandardComponent} from "../standard-components/placed-standard-component";
import type {PlacedAdvancedComponent} from "../advanced-components/placed-advanced-component";
import {fileVersionFor, ProjectFile, projectIcEntries, SavedBoard, SavedBuildPlan, SavedPad, SavedWire} from "../../project-file/project-file";
import {holesAlong, toGridPos, wireGridPos} from "../../project-file/grid";
import {BoardState} from "../../state/BoardState";
import {LayoutContents, LayoutState} from "../../state/LayoutState";
import {keepsLayout, LAYOUT_KINDS, layoutField, layoutHasBuildPlan, LayoutEntries, LayoutKind} from "../../project-file/layouts";
import {breadboardBoard} from "../../project-file/breadboard";
import {partRefs, savedPrograms} from "../../project-file/programs";
import {ProjectState} from "../../state/ProjectState";
import {DescriptionState} from "../../state/DescriptionState";
import {BuildState} from "../../state/BuildState";
import {ProgramState} from "../../state/ProgramState";
import {RequirementsState} from "../../state/RequirementsState";
import {SchematicState} from "../../state/SchematicState";
import type {ILine} from "../../interfaces/line.interface";
import {reportUsage} from "../analytics";
import {isBreadboardBoard, isPcbBoard} from "../../project-file/board-kinds";
import {pcbBoard} from "../../project-file/pcb/pcb-board";
import {PCB_DEFAULTS} from "../../project-file/pcb/rules";

// Downloads are named after the project (the open one by default), minus characters file systems
// don't allow.
export function downloadFileName(extension: string, projectName = ProjectState.current?.name): string {
  const name = (projectName ?? "").replace(/[\\/:*?"<>|]+/g, "-").trim();
  return `${name || "perfboard-project"}.${extension}`;
}

export function downloadProjectFile(json: string, projectName?: string) {
  const downloadAnchorNode = document.createElement('a');
  downloadAnchorNode.setAttribute("href", "data:text/json;charset=utf-8," + encodeURIComponent(json));
  downloadAnchorNode.setAttribute("download", downloadFileName("json", projectName));
  document.body.appendChild(downloadAnchorNode); // required for firefox
  downloadAnchorNode.click();
  downloadAnchorNode.remove();
  reportUsage({name: "export", export_format: "project"});
}

// File → Save Project to File: the board as a project file, named after the project.
export function saveProjectToFile() {
  downloadProjectFile(JSON.stringify(getSaveJson()));
}

// A stripboard lists its cuts. A perfboard has none to list: cuts made while the board was a
// stripboard stay on the dots, but they mean nothing on a perfboard, so they aren't saved. A
// breadboard's size says its grid.
function savedBoard(layout: LayoutContents): SavedBoard {
  if (isBreadboardBoard(layout.setup)) return breadboardBoard(layout.breadboard, layout.offBoardSpace);
  const cols = holesAlong(layout.gridWidth);
  const rows = holesAlong(layout.gridHeight);
  const space = layout.offBoardSpace ? {offBoardSpace: layout.offBoardSpace} : {};
  if (layout.setup.panels) {
    const cuts = layout.dots.filter(dot => dot.cut).map(toGridPos);
    return {type: "perfboard", cols, rows, ...space, panels: withPanelCuts(layout.setup.panels, cuts)};
  }
  const appearance = layout.setup.appearances[layout.setup.type];
  const details = {
    ...(layout.holeNames ? {holeNames: {...layout.holeNames}} : {}),
    appearance: {...appearance},
  };
  if (isPcbBoard(layout.setup)) return pcbBoard({cols, rows, ...space, ...details, ...layout.setup.pcb});
  if (layout.setup.type !== "stripboard") return {type: "perfboard", cols, rows, ...space, ...details};
  const cuts = layout.dots.filter(dot => dot.cut).map(toGridPos);
  return {type: "stripboard", cols, rows, ...space, ...details, strips: layout.setup.strips, cuts};
}

// Holes with a note.
function savedPads(layout: LayoutContents): SavedPad[] {
  return layout.dots.flatMap(dot => dot.description?.trim() ? [{at: toGridPos(dot), note: dot.description}] : []);
}

// A wire's entry in the project file.
export function savedWire(line: ILine): SavedWire {
  // A trace's ends may lie between holes (the half grid), as a jumper's bends do.
  if (line.kind === "trace") {
    return {
      from: wireGridPos(line.start), to: wireGridPos(line.end),
      ...(line.via?.length ? {via: line.via.map(wireGridPos)} : {}),
      kind: "trace", widthMm: line.widthMm ?? PCB_DEFAULTS.trace, ...(line.side === "bottom" ? {side: "bottom" as const} : {}),
    };
  }
  return {
    from: toGridPos(line.start),
    to: toGridPos(line.end),
    ...(line.via?.length ? {via: line.via.map(wireGridPos)} : {}),
    ...(line.kind === "solder" ? {kind: "solder" as const} : {
      ...(line.color ? {color: line.color} : {}),
      ...(line.width ? {width: line.width} : {}),
      ...(line.side === "bottom" ? {side: "bottom" as const} : {}),
    }),
  };
}

// The layout being edited, as the editor's state holds it.
export function activeLayout(): LayoutContents {
  return {
    setup: BoardState.setup, breadboard: BoardState.breadboard, offBoardSpace: BoardState.offBoardSpace,
    ...(BoardState.holeNames ? {holeNames: BoardState.holeNames} : {}),
    gridWidth: Canvas.gridWidth, gridHeight: Canvas.gridHeight,
    dots: DotState.dots, lines: LineState.lines, parts: PartState.parts,
  };
}

// A layout's entries in the project file. The file keeps one array per kind of part. The parts
// are grouped by kind in the same order, so each array comes out in the order it was loaded and drawn.
export function savedLayout(layout: LayoutContents): LayoutEntries {
  const parts = layout.parts;
  return {
    board: savedBoard(layout),
    pads: savedPads(layout),
    wires: layout.lines.map(savedWire),
    placedIcs: parts.filter((p): p is Ic => p.kind === "ic").map(p => p.serialize()),
    placedStandardComponents: parts
      .filter((p): p is PlacedStandardComponent => p.kind === "standard-component").map(p => p.serialize()),
    placedAdvancedComponents: parts
      .filter((p): p is PlacedAdvancedComponent => p.kind === "advanced-component").map(p => p.serialize()),
  };
}

// The project's own, whichever layout is open: its circuit (requirements, schematic) and its
// description.
function circuit() {
  const requirements = RequirementsState.current;
  const description = DescriptionState.current;
  const schematic = SchematicState.current;
  return {
    ...(requirements ? {requirements} : {}),
    ...(description ? {description} : {}),
    ...(schematic ? {schematic} : {}),
  };
}

// Use only the layouts and circuit going into this file when checking the catalog's links.
function asProject(entries: LayoutEntries, build: SavedBuildPlan | undefined, others: Record<string, LayoutEntries> = {}): ProjectFile {
  const project = {
    ...circuit(),
    ...(build ? {build} : {}),
    ...entries,
    ...others,
  } as Omit<ProjectFile, "version">;
  return {
    version: fileVersionFor(project),
    ...project,
    customIcs: projectIcEntries(Ic.customIcEntries(), project),
  };
}

// The open project as its file: the board (the layout open, or the one waiting while another is),
// and each other build's layout, when it has one worth keeping. What's saved, shared and downloaded.
export function getSaveJson(): ProjectFile {
  const layouts = new Map<LayoutKind, LayoutEntries>([[LayoutState.active, savedLayout(activeLayout())]]);
  for (const [kind, held] of LayoutState.held) layouts.set(kind, savedLayout(held));
  const others: Record<string, LayoutEntries> = {};
  for (const kind of LAYOUT_KINDS) {
    const entries = layouts.get(kind);
    const field = layoutField(kind);
    // A build with an order of its own (the PCB) keeps it in its layout.
    const build = layoutHasBuildPlan(kind) ? BuildState.plans.get(kind) : undefined;
    if (field && entries && keepsLayout(kind, entries)) others[field] = {...entries, board: entries.board, ...(build ? {build} : {})};
  }
  const project = asProject(layouts.get("board") ?? layouts.get(LayoutState.active) as LayoutEntries, BuildState.plans.get("board"), others);
  // Only a full project carries source code. Drawing, routing and net checks use boardSnapshot()
  // and should not have to process a large sketch on each redraw or keystroke.
  if (ProgramState.programs.size) {
    const programs = savedPrograms(ProgramState.programs, partRefs(project));
    if (programs) {
      project.programs = programs;
      project.version = fileVersionFor(project);
    }
  }
  return project;
}

// The layout open as a project file of its own (layouts.ts's layoutProject()): the board, the
// breadboard or the PCB, with the project's circuit, and the build order of its own where it has one. What's
// drawn, and what the nets, the checks, the ratsnest and the autorouter read.
export function boardSnapshot(): ProjectFile {
  return asProject(savedLayout(activeLayout()), layoutHasBuildPlan(LayoutState.active) ? BuildState.plan : undefined);
}
