import assert from "node:assert/strict";
import {after, test} from "node:test";
import {fileURLToPath} from "node:url";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {InMemoryTransport} from "@modelcontextprotocol/sdk/inMemory.js";
import {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";
import {createServer} from "vite";

const vite = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)), configFile: false, logLevel: "error",
  server: {middlewareMode: true, hmr: false, watch: {ignored: "**/*"}}, optimizeDeps: {disabled: true}, ssr: {external: ["zod"]},
});
const {registerExportGerberTool} = await vite.ssrLoadModule("/mcp/src/tools/export-gerber-tool.ts");
const {fabricationFiles} = await vite.ssrLoadModule("/src/board-render/index.ts");
const {emptyPcb} = await vite.ssrLoadModule("/src/project-file/layout-list.ts");
const {readProjectFile} = await vite.ssrLoadModule("/src/project-file/read-project-file.ts");
const {layoutProject} = await vite.ssrLoadModule("/src/project-file/layouts.ts");
const {zipped} = await vite.ssrLoadModule("/src/project-file/zip.ts");
const {instructions, guide} = await vite.ssrLoadModule("/mcp/src/guide.ts");
const client = new Client({name: "export-gerber-test", version: "1"});
const server = new McpServer({name: "export-gerber-test", version: "1"});
registerExportGerberTool(server);
const [one, two] = InMemoryTransport.createLinkedPair();
await Promise.all([client.connect(one), server.connect(two)]);
after(async () => {
  await client.close();
  await server.close();
  await vite.close();
});

const pcb = emptyPcb({cols: 6, rows: 5, layers: 2, vias: [[2, 2]]});
pcb.wires.push(
  {kind: "trace", side: "bottom", from: [0, 1], to: [2, 2], widthMm: 0.4},
  {kind: "trace", from: [2, 2], to: [4, 2.5], widthMm: 0.4},
);
const blank = {version: 3, board: {type: "perfboard", cols: 6, rows: 5}, pads: [], wires: [],
  placedIcs: [], placedStandardComponents: [], placedAdvancedComponents: [], customIcs: []};
const project = {...blank, pcb};
const when = "2026-12-01T12:30:02Z";
const call = (input) => client.callTool({name: "export_gerber", arguments: {when, ...input}});

test("MCP export returns the same ZIP as the editor's PCB export, without Buffer", async () => {
  const normalized = readProjectFile(project).project;
  const layout = layoutProject(normalized, "pcb");
  const date = new Date(when);
  const {files} = fabricationFiles(layout, {plated: true, when: date});
  const expected = zipped(new Map(files.map(({name, text}) => [name, text])), date);
  assert.ok(files.some(file => file.name === "PTH.drl"), "the test board has a plated via");
  const buffer = globalThis.Buffer;
  let result;
  try {
    delete globalThis.Buffer;
    result = await call({project});
  } finally {
    globalThis.Buffer = buffer;
  }
  assert.ok(!result.isError, result.content[0]?.text);
  const {files: names, base64, mimeType} = JSON.parse(result.content[0].text);
  assert.equal(mimeType, "application/zip");
  assert.deepEqual(names, files.map(file => file.name));
  assert.deepEqual(Uint8Array.from(atob(base64), char => char.charCodeAt(0)), expected);
  const standalone = await call({project: layout, plated: false});
  assert.ok(!standalone.isError, standalone.content[0]?.text);
  const unplated = JSON.parse(standalone.content[0].text).files;
  assert.ok(unplated.includes("NPTH.drl"));
  assert.ok(!unplated.includes("PTH.drl"));
});

test("MCP export refuses a missing PCB and entries that would otherwise be silently dropped", async () => {
  const missing = await call({project: blank});
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /no PCB to export/);
  const unreadable = await call({project: {...project, pcb: {...pcb, wires: [{...pcb.wires[0], to: [-20, 2]}]}}});
  assert.equal(unreadable.isError, true);
  assert.match(unreadable.content[0].text, /could not be read/);
});

test("Both instruction variants fit under 2 KiB and the guide describes how to fabricate a PCB", () => {
  for (const simulation of [false, true]) {
    const text = instructions(simulation);
    assert.ok(new TextEncoder().encode(text).length < 2048);
    assert.equal(text.split("\n").filter(line => line.startsWith("PCBs:")).length, 1);
    for (const term of ["set_pcb", 'layout: "pcb"', "trace", "via", "plated", "export_gerber"]) assert.ok(guide(simulation).includes(term), term);
  }
});
