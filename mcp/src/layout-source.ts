import * as z from "zod";
import {
  circuitFromBoard, circuitSources, type CircuitRequirements, fileVersionFor, hasLayout, hasLayoutItems, initialLayout, isPcbBoard, LAYOUT_KINDS, type LayoutKind, layoutEntries,
  layoutNameFor, layoutProject, layoutsOf, ProjectFile, withLayout, withTwinsInStep,
} from "./editor";
import {plural} from "./text";
import type {GivenOp} from "./edit-ops";
import type {OtherLayout} from "./edit-project";

// Each build is handed to tools as a project file of its own, the project's circuit with it.
// Left out, it's the build that's been started, so an agent designing a PCB can say so once.
export const layoutInput = z.enum(LAYOUT_KINDS).optional()
  .describe('Which build: "board" (perfboard or stripboard), "breadboard" (solderless) or "pcb" (etched copper). Left out, the build with something on it; if several do, prefer "board".');

// A standalone PCB layout is already in the file's own board, not a nested `pcb`.
const standalonePcb = (project: ProjectFile) => isPcbBoard(project.board) && !project.pcb;
const layoutSlot = (project: ProjectFile, layout: LayoutKind): LayoutKind =>
  layout === "pcb" && standalonePcb(project) ? "board" : layout;
export const layoutFor = (project: ProjectFile, given?: LayoutKind): LayoutKind =>
  given ?? (standalonePcb(project) ? "pcb" : initialLayout(project));

// The build a list of ops is for: undefined where none says, "both" where they target different builds.
const BOARD_OPS: readonly GivenOp["op"][] = ["set_board", "set_panel", "add_cuts", "remove_cuts"];
const PCB_OPS: readonly GivenOp["op"][] = ["set_pcb", "add_trace", "remove_trace", "add_via", "remove_via"];
// A build order is the board's, or the PCB's where it names etching or a via, or where the ops beside it are the PCB's.
export function layoutOfOps(ops: readonly GivenOp[]): LayoutKind | "both" | undefined {
  const pcb = ops.some(op => PCB_OPS.includes(op.op) || (op.op === "set_build_order"
    && op.steps.some(step => step.items.some(item => typeof item === "object" && ("etch" in item || "via" in item)))));
  const builds = [
    ops.some(op => BOARD_OPS.includes(op.op) || (op.op === "add_wire" && op.solder) || (op.op === "set_build_order" && !pcb)) && "board",
    ops.some(op => op.op === "set_breadboard") && "breadboard",
    pcb && "pcb",
  ] as const;
  const requested = builds.filter(kind => kind !== false);
  return requested.length > 1 ? "both" : requested[0];
}

// Which build a reply is about, once a project has more than one, and how to go on with it where the
// next call would be about another.
export function layoutSaid(project: ProjectFile, layout: LayoutKind): {layout?: LayoutKind; nextCalls?: string} {
  if (layout === "board" && layoutsOf(project).length === 1) return {};
  const usual = layoutFor(project);
  return {
    layout,
    ...(usual === layout ? {} : {nextCalls: `Pass layout "${layout}" to go on with this one: left out, tools work on the project's ${usual}.`}),
  };
}

// What render_board and show_board draw: the schematic, or a build by either name for it.
export const viewInput = z.enum([...LAYOUT_KINDS, "schematic"] as const).optional();
export function drawnView(project: ProjectFile, view: z.infer<typeof viewInput>, layout?: LayoutKind): "schematic" | LayoutKind | {error: string} {
  if (view && layout && view !== layout) return {error: `\`view\` "${view}" and \`layout\` "${layout}" are two pictures: give one of them.`};
  return view ?? layoutFor(project, layout);
}

// The build as a project file of its own.
export function layoutView(project: ProjectFile, layout: LayoutKind = "board"): ProjectFile {
  return layoutProject(project, layoutSlot(project, layout));
}

// Each build in words: "breadboard", "perfboard".
export const buildName = (project: ProjectFile, layout: LayoutKind) => layoutNameFor(layout, project.board);

// The build to place parts on or wire, `circuit` saying so where the parts and connections it's to have
// come from another one: a project with no circuit of its own (a schematic, required connections)
// built another way already, to build this way, as the editor's buildOtherCircuit() takes them. With
// several builds, the most populated other one (the editor's default source).
export function layoutToBuild(project: ProjectFile, layout: LayoutKind): {view: ProjectFile; circuit?: string} {
  const view = layoutView(project, layout);
  const sources = circuitSources(layoutSlot(project, layout), kind => {
    const {placedIcs, placedStandardComponents, placedAdvancedComponents} = layoutEntries(project, kind);
    return placedIcs.length + placedStandardComponents.length + placedAdvancedComponents.length;
  });
  const source = sources.find(candidate => layoutSlot(project, candidate.kind) !== layoutSlot(project, layout)
    && hasLayoutItems(layoutEntries(project, candidate.kind)));
  const other = source && layoutView(project, source.kind);
  if (project.schematic || !other) return {view};
  const built = circuitFromBoard(other);
  const own = view.requirements;
  const plans = new Map(built.components.map(component => [component.id, component]));
  const known = new Set(own?.components.map(component => component.id));
  const components = [
    ...(own?.components ?? []).map(component => component.part ? component : {...component, ...(plans.get(component.id)?.part ? {part: plans.get(component.id)?.part} : {})}),
    ...built.components.filter(component => !known.has(component.id)),
  ];
  const nets = own?.nets.length ? own.nets : built.nets;
  if (own && nets === own.nets && components.length === own.components.length && components.every((component, i) => !component.part === !own.components[i].part)) {
    return {view};
  }
  const requirements: CircuitRequirements = {...built, ...own, components, nets};
  return {
    view: {...view, requirements, version: fileVersionFor({...view, requirements})},
    circuit: `The ${buildName(project, source.kind)}'s: its ${plural(built.components.length, "part")}${
      nets === built.nets ? ` and the ${plural(nets.length, "net")} its wiring makes are` : " are"} now this project's circuit, for every build to be checked against.`,
  };
}

// The other builds, whose parts are the same parts, for applyEdits (undefined when there's none).
export function otherLayout(project: ProjectFile, layout: LayoutKind = "board"): OtherLayout | undefined {
  const others = LAYOUT_KINDS.filter(kind => kind !== layoutSlot(project, layout) && hasLayout(project, kind));
  if (!others.length) return undefined;
  const entries = others.map(kind => layoutEntries(project, kind));
  return {
    name: others.map(kind => buildName(project, kind)).join(" or the "),
    parts: entries.length === 1 ? entries[0] : {
      placedIcs: entries.flatMap(layout => layout.placedIcs),
      placedStandardComponents: entries.flatMap(layout => layout.placedStandardComponents),
      placedAdvancedComponents: entries.flatMap(layout => layout.placedAdvancedComponents),
    },
  };
}

// A build's project file, changed, put back into its project: its entries in the build's place, the
// project's circuit as the change left it, and the same parts on the other builds taking the facts
// they now have.
export function withLayoutView(project: ProjectFile, layout: LayoutKind, view: ProjectFile): ProjectFile {
  if (layoutSlot(project, layout) === "board") return withTwinsInStep(view, "board");
  const circuit: ProjectFile = {...project, customIcs: view.customIcs};
  if (view.requirements) circuit.requirements = view.requirements; else delete circuit.requirements;
  if (view.schematic) circuit.schematic = view.schematic; else delete circuit.schematic;
  if (view.description) circuit.description = view.description; else delete circuit.description;
  const merged = withTwinsInStep(withLayout(circuit, layout, view), layout);
  return {...merged, version: fileVersionFor(merged)};
}
