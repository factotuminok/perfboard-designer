import {hasLayout, layoutProject} from "../../project-file/layouts";
import type {ProjectFile} from "../../project-file/project-file";
import {LayoutState} from "../../state/LayoutState";
import {LineState} from "../../state/LineState";
import {PartState} from "../../state/PartState";
import {getSaveJson} from "./save-project";

// The project's PCB build, for what's made from it as a whole: the etch pattern (print-etch.ts) and the
// fabrication files (export-fab.ts). One rule for whether there is a PCB and whether it has anything to make.

// Whether the PCB build has a part or a trace on it. Read from the editor's live state (the open build's
// parts and lines, a held one's own), so a menu entry follows each change.
export function pcbHasCopper(): boolean {
  if (LayoutState.active === "pcb") return PartState.parts.length > 0 || LineState.lines.length > 0;
  const held = LayoutState.held.get("pcb");
  return !!held && (held.parts.length > 0 || held.lines.length > 0);
}

// The project's PCB as a project file of its own, or nothing for a project without one.
export function pcbProject(file: ProjectFile = getSaveJson()): ProjectFile | undefined {
  return hasLayout(file, "pcb") ? layoutProject(file, "pcb") : undefined;
}
