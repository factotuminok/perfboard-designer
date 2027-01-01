// Which pins a trace on the component side of an etched PCB can't be soldered to: the checks warn about a top
// trace that meets one (`top-trace-unsolderable`), and the autorouter keeps its top traces off it. From a
// project file alone. Only on a board whose holes aren't plated: a plated hole carries the joint itself.

import type {PartPins} from "../pin-positions";
import type {ProjectFile} from "../project-file";
import {advancedDefinitionFor} from "../../parts/custom-parts";

// Why nobody can solder to the top of the part's pins, if nobody can: "chip" (a chip sits on its pins,
// whether soldered in or in a socket), "part" (a fixed-pin part that doesn't say it stands on its leads,
// `topSolder: true`: headers, modules, terminals). A two-lead part's leads are reachable, and a part the
// catalog doesn't know is someone else's error.
export function topBlockedBy(project: ProjectFile, part: PartPins): "chip" | "part" | undefined {
  if (part.kind === "ic") return "chip";
  if (part.kind !== "advanced-component") return undefined;
  const entry = project.placedAdvancedComponents.find(placed => placed.ref === part.ref);
  const definition = entry && advancedDefinitionFor(entry);
  return definition && definition.topSolder !== true ? "part" : undefined;
}
