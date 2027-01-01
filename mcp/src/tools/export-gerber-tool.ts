import type {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import {checkBoard, fabricationFiles, hasLayout, isPcbBoard, layoutProject, readProjectFile, zipped} from "../editor";
import {projectIdInput, projectInput, projectSource} from "../project-source";
import {base64, failure, reply} from "../reply";
import {errorMessage} from "../text";

export function registerExportGerberTool(server: McpServer) {
  server.registerTool("export_gerber", {
    title: "Export fabrication files (Gerber)",
    description: "Exports the project's PCB as a base64 ZIP of Gerber X2 copper, mask, legend and outline layers and metric Excellon drills. It does not edit or reroute the project. Check reported errors and preview the layers before sending them to a board house.",
    inputSchema: {
      projectId: projectIdInput,
      project: projectInput,
      plated: z.boolean().optional().describe("Whether the board house plates through-holes. Defaults to true. Mounting holes are never plated."),
      when: z.iso.datetime({offset: true}).optional().describe("Archive creation time. Set for reproducible output; otherwise uses the current time."),
    },
    annotations: {readOnlyHint: true, destructiveHint: false, openWorldHint: false},
  }, async ({project, projectId, plated = true, when}) => {
    const from = await projectSource({project, projectId});
    if ("error" in from) return failure(from.error);
    let read;
    try {
      read = readProjectFile(from.raw);
    } catch (error) {
      return failure(errorMessage(error));
    }
    if (read.skipped) return failure("Some project entries could not be read. Fix them with validate_project before exporting.");
    const saved = read.project;
    if (!isPcbBoard(saved.board) && !hasLayout(saved, "pcb")) {
      return failure('This project has no PCB to export. Create one with new_project type "pcb" or edit_project using set_pcb.');
    }
    const pcb = isPcbBoard(saved.board) ? saved : layoutProject(saved, "pcb");
    const date = when ? new Date(when) : new Date();
    const {files, warnings} = fabricationFiles(pcb, {plated, when: date});
    const archive = zipped(new Map(files.map(({name, text}) => [name, text])), date);
    const errors = checkBoard(pcb).filter(problem => problem.level === "error").length;
    return reply({
      filename: "perfboard-gerber.zip",
      mimeType: "application/zip",
      files: files.map(({name}) => name),
      errors,
      warnings,
      base64: base64(archive),
    });
  });
}
