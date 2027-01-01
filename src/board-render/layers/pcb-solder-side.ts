import {gridToPx} from "../../project-file/grid";
import {pcbDrills} from "../../project-file/pcb/pcb-drills";
import type {ProjectFile} from "../../project-file/project-file";
import type {Painter} from "../painter/painter";
import {PCB_DRILL_COLOR, PX_PER_MM} from "../palette";

// The holes drilled through an etched PCB, as the solder side shows them: the same places and sizes
// that are etched and exported (project-file/pcb/pcb-drills.ts), each a hole through the copper on both
// faces. A board's mounting holes are its look's own, so only those a lead, a link or a via goes through
// are drawn here. Drawn over the copper, inside the mirrored group.
export function drawPcbDrillsFromBelow(painter: Painter, project: ProjectFile) {
  for (const {at, diameter, kind} of pcbDrills(project)) {
    if (kind !== "lead") continue;
    painter.circle(gridToPx(at[0]), gridToPx(at[1]), diameter * PX_PER_MM / 2, {fill: PCB_DRILL_COLOR, stroke: {paint: "rgba(255,255,255,0.32)", width: 1}});
  }
}
