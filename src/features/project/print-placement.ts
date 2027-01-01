import {placementSheet, type PlacementSheet} from "../../board-render";
import type {ProjectFile} from "../../project-file/project-file";
import {reportUsage} from "../analytics";
import {EtchCalibration, etchScales, saveEtchCalibration} from "./etch-calibration";
import {etchHtml, etchPaper} from "./print-etch";
import {printInFrame} from "./print-frame";

// File › Print Component Placement: the open project's PCB legend (its parts' outlines, references and pin 1 and
// polarity marks, src/board-render/etch/placement-sheet.ts) as a true-size page, through the browser's print dialog,
// which has to be set to print at 100%. It is corrected for the printer by the same two 100 mm bars as the etch
// pattern (etch-calibration.ts), so one measurement serves both.

// The dialog's choices, as it left them.
export interface PlacementSettings {
  // Printed face down, to transfer onto the component side.
  mirrored: boolean;
  copies: number;
}

const SETTINGS_KEY = "placement_settings";
export const DEFAULT_PLACEMENT_SETTINGS: PlacementSettings = {mirrored: false, copies: 1};

export function placementSettings(): PlacementSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    const stored = raw === null ? {} : JSON.parse(raw) as Partial<Record<keyof PlacementSettings, unknown>>;
    const copies = stored.copies;
    return {
      mirrored: stored.mirrored === true,
      copies: typeof copies === "number" && Number.isInteger(copies) && copies >= 1 && copies <= 99 ? copies : DEFAULT_PLACEMENT_SETTINGS.copies,
    };
  } catch (e) {
    console.error("Failed to read the placement print settings from localStorage", e);
    return {...DEFAULT_PLACEMENT_SETTINGS};
  }
}

function savePlacementSettings(settings: PlacementSettings) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch (e) {
    console.error("Failed to save the placement print settings to localStorage", e);
  }
}

// The sheet the settings ask for, drawn for `measured` bars (what the bars measured: the saved ones by default).
export function placementSheetFor(project: ProjectFile, settings: PlacementSettings, measured?: EtchCalibration): PlacementSheet {
  return placementSheet(project, {mirrored: settings.mirrored, copies: settings.copies, scales: etchScales(measured), paper: etchPaper()});
}

// Prints the same sheet the dialog previewed, keeping the measurements and choices for next time.
export function printComponentPlacement(sheet: PlacementSheet, settings: PlacementSettings, measured: EtchCalibration) {
  saveEtchCalibration(measured);
  savePlacementSettings(settings);
  reportUsage({name: "placement_print", placement_mirrored: settings.mirrored ? "yes" : "no"});
  printInFrame(etchHtml([sheet], "Component placement"));
}
