import {fabricationFiles, type FabSet} from "../../board-render";
import {checkBoard} from "../../project-file/board-checks";
import {computeNets} from "../../project-file/nets";
import type {ProjectFile} from "../../project-file/project-file";
import {zipped} from "../../project-file/zip";
import {ProjectState} from "../../state/ProjectState";
import {reportUsage} from "../analytics";
import {downloadFileName} from "./save-project";

// File › Export Fabrication Files: the open project's PCB as the Gerber and Excellon files a board house
// takes, in one ZIP. The files are the board renderer's (src/board-render/fab/), made from the PCB build's
// project file (pcbProject(), pcb-build.ts); this zips the files and downloads the ZIP.

// The files of `pcb` (pcbProject()), its holes plated or not, as of `when`, and what couldn't be done as it should.
export const fabricationFileList = (pcb: ProjectFile, plated: boolean, when = new Date()): FabSet => fabricationFiles(pcb, {plated, when});

// How many errors the PCB's own checks find (worked out on the PCB itself, as the Nets panel only covers the open build).
export function fabricationErrors(pcb: ProjectFile): number {
  return checkBoard(pcb, computeNets(pcb)).filter(problem => problem.level === "error").length;
}

// Downloads them as one ZIP named after the project; nothing said about the board goes to analytics.
export function downloadFabricationFiles(pcb: ProjectFile, plated: boolean) {
  const when = new Date();
  const {files} = fabricationFileList(pcb, plated, when);
  const archive = zipped(new Map(files.map(file => [file.name, file.text])), when);
  const url = URL.createObjectURL(new Blob([archive as BlobPart], {type: "application/zip"}));
  const link = document.createElement("a");
  link.href = url;
  link.download = downloadFileName("zip", `${ProjectState.current?.name?.trim() || "perfboard-project"}-gerber`);
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  reportUsage({name: "fab_export", fab_plated: plated ? "yes" : "no"});
}
