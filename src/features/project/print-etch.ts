import {etchSheets, EtchPaper, EtchSheet} from "../../board-render";
import type {ProjectFile} from "../../project-file/project-file";
import {reportUsage} from "../analytics";
import {EtchCalibration, etchScales, EtchSettings, saveEtchCalibration, saveEtchSettings} from "./etch-calibration";
import {printInFrame} from "./print-frame";
import {PAPERS, regionalPaper} from "./print-style";

// File › Print Etch Pattern: the open project's PCB as the sheets to print for a home etch
// (src/board-render/etch/), through the browser's print dialog, which has to be set to print at 100%.

export function etchPaper(): EtchPaper {
  const {width, height} = PAPERS[regionalPaper()];
  return {width, height};
}

// The sheets the settings ask for, drawn for `measured` bars (what the bars measured: the saved ones by default).
export function etchSheetsFor(project: ProjectFile, settings: EtchSettings, measured?: EtchCalibration): EtchSheet[] {
  return etchSheets(project, settings.sides, settings.oneSheet, {
    method: settings.method, copies: settings.copies, scales: etchScales(measured), paper: etchPaper(),
  });
}

// The page the browser prints: each sheet on a page of its own, at the size of the paper and no margin. (The
// component placement print's too: print-placement.ts.)
export function etchHtml(sheets: EtchSheet[], title = "Etch pattern"): string {
  const {width, height} = sheets[0].paper;
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><style>
    @page { size: ${width}mm ${height}mm; margin: 0; }
    html, body { margin: 0; padding: 0; background: #fff; }
    .sheet { width: ${width}mm; height: ${height}mm; overflow: hidden; break-after: page; }
    .sheet:last-child { break-after: auto; }
    .sheet svg { display: block; }
  </style></head><body>${sheets.map(sheet => `<div class="sheet">${sheet.svg}</div>`).join("")}</body></html>`;
}

// Prints the same sheets the dialog previewed, keeping the measurements and choices for next time.
export function printEtchPattern(sheets: EtchSheet[], settings: EtchSettings, measured: EtchCalibration) {
  saveEtchCalibration(measured);
  saveEtchSettings(settings);
  reportUsage({
    name: "etch_print", etch_method: settings.method === "toner" ? "toner" : settings.method === "photo-positive" ? "photo_positive" : "photo_negative", etch_sides: settings.sides,
  });
  printInFrame(etchHtml(sheets));
}
