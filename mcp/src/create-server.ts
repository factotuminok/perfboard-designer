import {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";
import {instructions} from "./guide";
import {registerCatalogTools} from "./tools/catalog-tools";
import {registerProjectTools} from "./tools/project-tools";
import {registerAutorouteTool} from "./tools/autoroute-tool";
import {registerAutoplaceTool} from "./tools/autoplace-tool";
import {registerBoardTools} from "./tools/board-tools";
import {PUBLIC_EDITOR_URL, registerShareLinkTools} from "./tools/share-link-tools";
import {registerShowBoardTool} from "./tools/show-board-tool";
import {registerSchematicTools} from "./tools/schematic-tools";
import {registerExportGerberTool} from "./tools/export-gerber-tool";
import {registerServerStorageTool} from "./tools/server-storage-tool";
import {registerSimulateTool, SIMULATION_WORK} from "./tools/simulate-tool";
import {registerResources} from "./resources";
import {ProjectStorage} from "./stored-projects";
import type {PlaceEffort} from "./editor";

// The Perfboard Designer MCP server with all its tools and resources, for either transport:
// server.ts (stdio) or worker.ts (Streamable HTTP on Cloudflare). editorUrl is
// PERFBOARD_EDITOR_URL, where share links open. The hosted extras, which it works without: imageUrl
// serves pictures of boards (board-image.ts), storage keeps stored projects (stored-projects.ts).
// autoplaceEffort is how hard autoplace looks when an agent doesn't say: the editor's default
// unless set (the Worker's is "fast", as its CPU time is paid for; simulate works out less there too).
// projectServer is the base address of the homelab's project storage server (server/): with it,
// save_to_server puts boards in the user's editor project list; without it the tool isn't offered.
export function createServer({editorUrl, imageUrl, storage, autoplaceEffort, simulationFlag, projectServer}: {
  editorUrl?: string;
  imageUrl?: string;
  storage?: ProjectStorage;
  autoplaceEffort?: PlaceEffort;
  simulationFlag?: string;
  projectServer?: string;
}): McpServer {
  // Only an explicit server-side opt-in exposes the experimental tool to clients.
  const simulation = simulationFlag === "1";
  const server = new McpServer({name: "perfboard-designer", version: SERVER_VERSION}, {instructions: instructions(simulation)});
  registerCatalogTools(server);
  registerProjectTools(server);
  registerAutoplaceTool(server, autoplaceEffort);
  registerAutorouteTool(server);
  registerBoardTools(server);
  registerSchematicTools(server);
  registerExportGerberTool(server);
  if (simulation) registerSimulateTool(server, autoplaceEffort === "fast" ? SIMULATION_WORK.hosted : SIMULATION_WORK.usual);
  const editor = editorUrl?.trim() || PUBLIC_EDITOR_URL;
  registerShareLinkTools(server, editor, imageUrl, storage);
  registerShowBoardTool(server, editor);
  if (projectServer?.trim()) registerServerStorageTool(server, projectServer);
  registerResources(server, simulation);
  return server;
}
