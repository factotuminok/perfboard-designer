import assert from "node:assert/strict";
import {readdirSync, readFileSync} from "node:fs";
import {after, test} from "node:test";
import {fileURLToPath} from "node:url";
import {createServer} from "vite";

// The assistant's tools run in a browser worker: the build in front is the one its edits and its get_project go to.
const file = path => readFileSync(new URL(path, import.meta.url));
const ICONS = "../../assets/icons/components/", FONTS = "../fonts/";
Object.assign(globalThis, {
  SERVER_VERSION: "0.0.0", SHARE_LINKS_DOC: "", PROJECT_FILE_SOURCE: "", BOARD_VIEW_HTML: "", EXAMPLE_PROJECTS: {},
  COMPONENT_ICONS: Object.fromEntries(readdirSync(new URL(ICONS, import.meta.url)).filter(name => name.endsWith(".svg")).map(name => [name, file(ICONS + name).toString()])),
  PNG_FONTS: readdirSync(new URL(FONTS, import.meta.url)).filter(name => name.endsWith(".ttf")).sort().map(name => file(FONTS + name).toString("base64")),
});
// What a worker is given: a `self` to listen on and answer through.
const self = {onmessage: undefined, postMessage: undefined};
globalThis.self = self;
const vite = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)), configFile: false, logLevel: "error",
  server: {middlewareMode: true, hmr: false, watch: {ignored: "**/*"}}, optimizeDeps: {disabled: true},
  ssr: {external: ["zod", "@modelcontextprotocol/sdk/server/mcp.js", "@modelcontextprotocol/ext-apps/server", "@resvg/resvg-wasm"]},
});
after(() => vite.close());
await vite.ssrLoadModule("/mcp/src/editor-worker.ts");
const {pcbBoard} = await vite.ssrLoadModule("/src/project-file/pcb/pcb-board.ts");

const blank = {pads: [], wires: [], placedIcs: [], placedStandardComponents: [], placedAdvancedComponents: []};
const project = () => ({
  version: 22, board: {type: "perfboard", cols: 12, rows: 8}, ...blank, customIcs: [],
  pcb: {board: pcbBoard({cols: 12, rows: 8}), ...blank},
});
const steps = [
  {tool: "edit_project", args: {ops: [{op: "add_part", part: "resistor", ref: "R1", value: "1k", from: [2, 2], to: [6, 2]}]}},
  {tool: "get_project", args: {}},
];
const run = data => new Promise((resolve, reject) => {
  self.postMessage = message => message.error ? reject(new Error(message.error)) : resolve(message.result);
  self.onmessage({data});
});
const parts = result => JSON.parse(result.reports.find(report => report.tool === "get_project").text);

test("With the PCB in front, its edits and get_project are the PCB's, not the empty perfboard's", async () => {
  const result = await run({project: project(), steps, layout: "pcb"});
  assert.equal(result.layout, "pcb");
  assert.equal(result.changed, true);
  assert.equal(result.project.pcb.placedStandardComponents.length, 1);
  assert.equal(result.project.placedStandardComponents.length, 0);
  const seen = parts(result);
  assert.equal(seen.board.type, "pcb");
  assert.deepEqual(seen.parts.map(part => part.ref), ["R1"]);
});

test("With the perfboard in front the edits are reported on the perfboard, and a PCB op still goes to the PCB", async () => {
  const board = await run({project: project(), steps, layout: "board"});
  assert.equal(board.layout, "board");
  assert.equal(board.project.placedStandardComponents.length, 1);
  assert.equal(parts(board).board.type, "perfboard");

  const via = await run({
    project: project(), layout: "board",
    steps: [{tool: "edit_project", args: {ops: [{op: "add_via", at: [3, 3]}]}}, {tool: "get_project", args: {}}],
  });
  assert.deepEqual(via.project.pcb.board.vias, [[3, 3]]);
  assert.equal(via.layout, "board", "the build in front stays the one the user has open");
});
