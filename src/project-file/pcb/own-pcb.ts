import {isPcbBoard} from "../board-kinds";
import {fileVersionFor, type ProjectFile, type SavedPcbLayout} from "../project-file";

// A project never has a PCB as its own board: its PCB is its `pcb` build beside a perfboard or a
// stripboard. A file that does (a layout's file, layouts.ts's layoutProject(), as programs pass a
// build round and the MCP server and the `view/` page accept) is the project with that PCB moved into
// `pcb`, its parts, wires, notes and build order with it, over a blank perfboard of the same size.
// The project's circuit (requirements, schematic, description, sketches) is the file's already. Any
// other project is returned as it is. Pure, like the rest of src/project-file/.
export function withOwnPcbAsBuild(project: ProjectFile): ProjectFile {
  const {board} = project;
  if (!isPcbBoard(board)) return project;
  const {pads, wires, placedIcs, placedStandardComponents, placedAdvancedComponents, build} = project;
  const pcb: SavedPcbLayout = {board, pads, wires, placedIcs, placedStandardComponents, placedAdvancedComponents, ...(build ? {build} : {})};
  const next: ProjectFile = {
    ...project,
    board: {type: "perfboard", cols: board.cols, rows: board.rows},
    pads: [], wires: [], placedIcs: [], placedStandardComponents: [], placedAdvancedComponents: [],
    pcb,
  };
  delete next.build;
  return {...next, version: fileVersionFor(next)};
}
