import {initialLayout, LAYOUT_KINDS, layoutBuildPlan, layoutsOf, projectParts} from "../../project-file/layouts";
import {placedPartPlan} from "../../project-file/part-plans";
import {withOwnPcbAsBuild} from "../../project-file/pcb/own-pcb";
import {programsByPart} from "../../project-file/programs";
import {redrawCanvas} from "../draw-canvas";
import {Ic} from "../ic";
import {resetForNewBoard} from "../reset-interaction";
import {readProjectFile} from "../../project-file/read-project-file";
import {CustomParts} from "../custom-parts";
import {layoutsFromProject, openLayouts, rememberedLayout} from "../layouts";
import {DescriptionState} from "../../state/DescriptionState";
import {BuildState} from "../../state/BuildState";
import {ProgramState} from "../../state/ProgramState";
import {RequirementsState} from "../../state/RequirementsState";
import {schematicOpened} from "../schematic/schematic-document";

// Replaces the board (and the breadboard) with a project file's (any version). The file is read and
// checked in full first, so a file that isn't a project throws ProjectFileError with the board
// untouched. Returns how many malformed or off-board entries were left out. A file whose own board is a
// PCB (a layout's file) opens as the project's PCB build, over a blank perfboard (withOwnPcbAsBuild()).
export function loadProject(raw: unknown): {skipped: number} {
  const read = readProjectFile(raw);
  const {skipped} = read;
  const project = withOwnPcbAsBuild(read.project);

  resetForNewBoard();
  // Older manual requirements can name parts without giving the other layout a plan.
  if (project.requirements && !project.schematic) {
    const placed = projectParts(project);
    for (const component of project.requirements.components) {
      const match = placed.get(component.id);
      if (match && !component.part) component.part = placedPartPlan(match);
    }
  }
  RequirementsState.current = project.requirements;
  DescriptionState.current = project.description;
  BuildState.plans.clear();
  for (const kind of LAYOUT_KINDS) {
    const plan = layoutBuildPlan(project, kind);
    if (plan) BuildState.plans.set(kind, plan);
  }
  ProgramState.programs = programsByPart(project);
  schematicOpened(project.schematic);
  // Prefer the populated layout when the project only has one build.
  const layout = initialLayout(project, rememberedLayout());
  openLayouts(layoutsFromProject(project), layout);

  // A file's custom ICs join the catalog (and are kept, like ones made here) rather than replacing it,
  // and so do the custom parts placed on it, so more of them can be placed.
  if (Ic.addCustomIcs(project.customIcs) > 0) Ic.saveCustomIcsToLocalStorage();
  CustomParts.merge(layoutsOf(project).flatMap(layout => layout.placedAdvancedComponents).flatMap(part => part.custom ? [part.custom] : []));

  redrawCanvas();
  return {skipped};
}
