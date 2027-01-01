import assert from "node:assert/strict";
import {readdirSync, readFileSync} from "node:fs";
import {after, test} from "node:test";
import {fileURLToPath} from "node:url";
import {createServer} from "vite";

// What a published build's page says and shows of its board (docs/build-posts.md), for a project whose only build is a PCB.
const file = path => readFileSync(new URL(path, import.meta.url));
const ICONS = "../../assets/icons/components/";
Object.assign(globalThis, {
  COMPONENT_ICONS: Object.fromEntries(readdirSync(new URL(ICONS, import.meta.url)).filter(name => name.endsWith(".svg")).map(name => [name, file(ICONS + name).toString()])),
});
const vite = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)), configFile: false, logLevel: "error",
  server: {middlewareMode: true, hmr: false, watch: {ignored: "**/*"}}, optimizeDeps: {disabled: true},
  ssr: {external: ["zod", "@modelcontextprotocol/sdk/server/mcp.js", "@modelcontextprotocol/ext-apps/server", "@resvg/resvg-wasm"]},
});
after(() => vite.close());
const {boardDetails, boardPictures, DETAILS_VERSION} = await vite.ssrLoadModule("/mcp/src/build-posts/board-details.ts");
const {pcbBoard} = await vite.ssrLoadModule("/src/project-file/pcb/pcb-board.ts");
const {readProjectFile} = await vite.ssrLoadModule("/src/project-file/read-project-file.ts");
const {boardSizePx} = await vite.ssrLoadModule("/src/board-render/index.ts");

const blank = {pads: [], wires: [], placedIcs: [], placedStandardComponents: [], placedAdvancedComponents: []};
const resistor = (ref, from, to) => ({ref, definitionId: "resistor", from, to, value: "1k"});
// A small empty perfboard of its own, and a bigger PCB with two parts, a trace and a jumper.
const pcbOnly = () => readProjectFile({
  version: 22, board: {type: "perfboard", cols: 6, rows: 4}, ...blank, customIcs: [],
  pcb: {
    board: pcbBoard({cols: 12, rows: 8}), ...blank,
    placedStandardComponents: [resistor("R1", [2, 2], [6, 2]), resistor("R2", [2, 5], [6, 5])],
    wires: [{kind: "trace", from: [6, 2], to: [6, 5], widthMm: 0.4064}, {from: [8, 1], to: [9, 1], color: "#ff0000"}],
  },
}).project;

test("A project whose only build is a PCB is described and drawn as that PCB, its traces counted apart from wires", () => {
  const project = pcbOnly();
  const details = boardDetails(project, "https://perfboarddesigner.com/");
  assert.equal(details.version, DETAILS_VERSION);
  assert.match(details.board, /^PCB, 12 × 8 holes$/);
  assert.deepEqual([details.counts.parts, details.counts.wires, details.counts.traces, details.counts.solderPaths], [2, 1, 1, 0]);
  assert.deepEqual(Object.keys(details.boxes).sort(), ["R1", "R2"]);

  const pictures = boardPictures(project);
  assert.deepEqual(pictures.map(picture => picture.kind), ["top", "circuit", "bottom"]);
  const {width, height} = boardSizePx(project.pcb.board);
  for (const picture of pictures) {
    assert.ok(picture.width >= width && picture.height >= height, `${picture.kind} is the PCB's size, not the 6 × 4 perfboard's`);
    assert.match(picture.svg, /R1/, `${picture.kind} shows the PCB's parts`);
  }
});
