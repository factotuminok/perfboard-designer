import assert from "node:assert/strict";
import {readdirSync, readFileSync} from "node:fs";
import {after, test} from "node:test";
import {fileURLToPath} from "node:url";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {InMemoryTransport} from "@modelcontextprotocol/sdk/inMemory.js";
import {createServer} from "vite";

// Designing an etched PCB through the MCP server's own tools, called as an agent's client calls them.
const file = path => readFileSync(new URL(path, import.meta.url));
// What build.mjs bakes in, as far as these tools need it.
const ICONS = "../../assets/icons/components/", FONTS = "../fonts/";
Object.assign(globalThis, {
  SERVER_VERSION: "0.0.0", SHARE_LINKS_DOC: "", PROJECT_FILE_SOURCE: "", BOARD_VIEW_HTML: "", EXAMPLE_PROJECTS: {},
  COMPONENT_ICONS: Object.fromEntries(readdirSync(new URL(ICONS, import.meta.url)).filter(name => name.endsWith(".svg")).map(name => [name, file(ICONS + name).toString()])),
  PNG_FONTS: readdirSync(new URL(FONTS, import.meta.url)).filter(name => name.endsWith(".ttf")).sort().map(name => file(FONTS + name).toString("base64")),
});
const vite = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)), configFile: false, logLevel: "error",
  server: {middlewareMode: true, hmr: false, watch: {ignored: "**/*"}}, optimizeDeps: {disabled: true},
  // The server's own packages are Node's to load, from mcp/node_modules.
  ssr: {external: ["zod", "@modelcontextprotocol/sdk/server/mcp.js", "@modelcontextprotocol/ext-apps/server", "@resvg/resvg-wasm"]},
});
const {createServer: createMcpServer} = await vite.ssrLoadModule("/mcp/src/create-server.ts");
const {setResvgWasm} = await vite.ssrLoadModule("/mcp/src/board-png.ts");
setResvgWasm(async () => file("../node_modules/@resvg/resvg-wasm/index_bg.wasm"));
const client = new Client({name: "test", version: "0.0.0"});
const [here, there] = InMemoryTransport.createLinkedPair();
await Promise.all([createMcpServer({autoplaceEffort: "fast"}).connect(there), client.connect(here)]);
after(async () => {
  await client.close();
  await vite.close();
});

// A tool's reply: its JSON, or its text where it isn't.
async function called(name, args) {
  const {content, isError} = await client.callTool({name, arguments: args});
  const text = content.filter(item => item.type === "text").map(item => item.text).join("\n");
  let data = text;
  try {
    data = JSON.parse(text);
  } catch { /* a picture as text, or words */ }
  return {data, text, isError: !!isError, image: content.find(item => item.type === "image")};
}
async function call(name, args) {
  const reply = await called(name, args);
  assert.ok(!reply.isError, `${name}: ${reply.text}`);
  return reply;
}
async function refused(name, args) {
  const reply = await called(name, args);
  assert.ok(reply.isError, `${name} wasn't refused: ${reply.text.slice(0, 300)}`);
  return reply.text;
}
const pcbOf = async projectId => (await call("get_project", {projectId})).data.project.pcb;
const edit = (projectId, ...ops) => call("edit_project", {projectId, layout: "pcb", ops});
const blank = {pads: [], wires: [], placedIcs: [], placedStandardComponents: [], placedAdvancedComponents: [], customIcs: []};

test("A new PCB is a build of its own, with its rules kept to what a home etch can hold", async () => {
  const {data} = await call("new_project", {type: "pcb", cols: 12, rows: 8, layers: 1, plated: true, rules: {trace: 0.1, clearance: 0.3}});
  assert.equal(data.layout, "pcb");
  assert.match(data.board, /^12×8 single-sided PCB with plated holes/);
  // The clamped rule is said; the one that was fine isn't.
  assert.match(data.changes[0], /Design rules adjusted: trace from 0\.1 mm to 0\.2032 mm \(8 mil\)\./);
  assert.ok(!data.changes[0].includes("clearance"));
  const {board, wires} = await pcbOf(data.projectId);
  assert.deepEqual([board.type, board.cols, board.rows, board.layers, board.plated, board.vias], ["pcb", 12, 8, 1, true, []]);
  assert.deepEqual([board.rules.trace, board.rules.clearance], [0.2032, 0.3]);
  assert.deepEqual(wires, []);

  assert.match(await refused("new_project", {type: "perfboard", layers: 1}), /are for a PCB/);
  assert.match(await refused("new_project", {type: "pcb", strips: "vertical"}), /strips/);
  assert.match(await refused("new_project", {type: "pcb", rules: {drill: 1}, example: "555-led-blinker"}), /example/);
});

test("Traces on the half grid, by hole or pin, refused whole where they can't be", async () => {
  const {data: {projectId}} = await call("new_project", {type: "pcb", cols: 12, rows: 8});
  const {data} = await edit(projectId,
    {op: "add_part", part: "resistor", ref: "R1", value: "1k", from: [2, 2], to: [6, 2]},
    {op: "add_part", part: "resistor", ref: "R2", value: "1k", from: [2, 5], to: [6, 5]},
    {op: "add_trace", from: "R1.2", to: "R2.2"},
    {op: "add_trace", from: [8, 1], to: [9.5, 1.5], via: [[9, 1]], side: "bottom", widthMm: 0.6},
  );
  assert.equal(data.layout, "pcb");
  assert.match(data.changes[2], /^Added wires\[0\], a top trace from \[6, 2\] to \[6, 5\], 0\.4064 mm wide\.$/);
  assert.match(data.changes[3], /bottom trace from \[8, 1\] to \[9\.5, 1\.5\], bending at \[9, 1\], 0\.6 mm wide/);
  const {wires} = await pcbOf(projectId);
  assert.deepEqual([wires[0].kind, wires[0].from, wires[0].to, wires[0].side], ["trace", [6, 2], [6, 5], undefined]);
  assert.deepEqual([wires[1].from, wires[1].to, wires[1].via, wires[1].side, wires[1].widthMm], [[8, 1], [9.5, 1.5], [[9, 1]], "bottom", 0.6]);

  // Copper joins what it touches: the two pins are one net, by the trace.
  const {data: nets} = await call("get_nets", {projectId, layout: "pcb"});
  assert.deepEqual(nets.nets.map(net => [net.pins, net.wires]), [[["R1.2", "R2.2"], [0]]]);

  // Atomic: the valid first op isn't kept when the second is refused.
  const before = JSON.stringify(await pcbOf(projectId));
  for (const [op, why] of [
    [{op: "add_trace", from: [1, 1], to: [12, 3]}, /`to` \[12, 3\] is off the 12×8 board/],
    [{op: "add_trace", from: [1.3, 1], to: [3, 3]}, /`from` must be a \[column, row\] pair in whole or half steps/],
    [{op: "add_trace", from: [1, 1], to: [3, 3], via: [[1, 9]]}, /via\[0\] \[1, 9\] is off/],
    [{op: "add_trace", from: [1, 1], to: [1, 1]}, /start and end at \[1, 1\]/],
    [{op: "add_trace", from: "R9.1", to: [3, 3]}, /R9/],
    [{op: "remove_trace", wire: 5}, /wires\[5\] isn't a PCB trace/],
    [{op: "add_wire", from: [1, 1], to: [3, 3], solder: true}, /use add_trace/],
    [{op: "update_wire", wire: 0, color: "red"}, /is a trace/],
  ]) {
    assert.match(await refused("edit_project", {projectId, layout: "pcb", ops: [{op: "add_trace", from: [0, 0], to: [1, 0]}, op]}), why);
  }
  assert.equal(JSON.stringify(await pcbOf(projectId)), before);

  // A trace out by its index, the later ones moving up.
  await edit(projectId, {op: "remove_trace", wire: 0});
  assert.deepEqual((await pcbOf(projectId)).wires.map(wire => wire.from), [[8, 1]]);
  // Not on the soldered board, whose ops don't mix with the PCB's.
  assert.match(await refused("edit_project", {projectId, ops: [{op: "set_pcb", rows: 9}, {op: "set_board", rows: 9}]}), /more than one build/);
});

test("Vias join the two sides, and only a two-sided board has them", async () => {
  const {data: {projectId}} = await call("new_project", {type: "pcb", cols: 10, rows: 6});
  assert.match((await edit(projectId, {op: "add_via", at: [4, 3]}, {op: "add_via", at: [5.5, 3]})).data.changes.join(" "), /Added a via at \[4, 3\]\. Added a via at \[5\.5, 3\]\./);
  assert.deepEqual((await pcbOf(projectId)).board.vias, [[4, 3], [5.5, 3]]);
  // A via there on both sides is one net: a top trace and a bottom trace meet at it.
  await edit(projectId, {op: "add_trace", from: [1, 3], to: [4, 3]}, {op: "add_trace", from: [4, 3], to: [4, 5], side: "bottom"});
  assert.match(await refused("edit_project", {projectId, layout: "pcb", ops: [{op: "add_via", at: [4, 3]}]}), /already a via at \[4, 3\]/);
  assert.match(await refused("edit_project", {projectId, layout: "pcb", ops: [{op: "remove_via", at: [2, 2]}]}), /no via at \[2, 2\]/);
  assert.match(await refused("edit_project", {projectId, layout: "pcb", ops: [{op: "add_via", at: [4.25, 3]}]}), /whole or half steps/);

  // Going to one side would discard the top trace and the vias: refused with what, then done once they're gone.
  assert.match(await refused("edit_project", {projectId, layout: "pcb", ops: [{op: "set_pcb", layers: 1}]}), /discard 1 top trace \(wires\[0\]\) and 2 vias/);
  await edit(projectId, {op: "remove_trace", wire: 0}, {op: "remove_via", at: [4, 3]}, {op: "remove_via", at: [5.5, 3]});
  assert.match((await edit(projectId, {op: "set_pcb", layers: 1})).data.changes[0], /single-sided PCB/);
  // Its copper is the bottom's.
  await edit(projectId, {op: "add_trace", from: [1, 1], to: [3, 1]});
  const {wires, board} = await pcbOf(projectId);
  assert.deepEqual([board.layers, wires.at(-1).side], [1, "bottom"]);
  assert.match(await refused("edit_project", {projectId, layout: "pcb", ops: [{op: "add_trace", from: [1, 2], to: [3, 2], side: "top"}]}), /bottom only/);
  assert.match(await refused("edit_project", {projectId, layout: "pcb", ops: [{op: "add_via", at: [2, 2]}]}), /layers: 2/);
});

test("A size that wouldn't hold the copper is refused, and a resize keeps what fits", async () => {
  const {data: {projectId}} = await call("new_project", {type: "pcb", cols: 12, rows: 8});
  await edit(projectId,
    {op: "add_part", part: "resistor", ref: "R1", value: "1k", from: [2, 2], to: [6, 2]},
    {op: "add_trace", from: [10, 1], to: [10.5, 6.5]},
  );
  assert.match(await refused("edit_project", {projectId, layout: "pcb", ops: [{op: "set_pcb", cols: 8}]}), /wouldn't fit on a 8×8 PCB: trace wires\[0\]/);
  assert.match(await refused("edit_project", {projectId, layout: "pcb", ops: [{op: "set_pcb", cols: 5}]}), /wouldn't fit/);
  assert.match(await refused("edit_project", {projectId, layout: "pcb", ops: [{op: "set_board", cols: 5}]}), /set_pcb/);
  const {data} = await edit(projectId, {op: "set_pcb", cols: 14, rows: 10, rules: {clearance: 0.05, padDiameter: 2}});
  assert.match(data.changes[0], /PCB is now a 14×10 double-sided PCB with unplated holes\. Design rules adjusted: clearance from 0\.05 mm to 0\.2032 mm/);
  const {board, wires, placedStandardComponents} = await pcbOf(projectId);
  assert.deepEqual([board.cols, board.rows, board.rules.padDiameter, wires.length, placedStandardComponents[0].to], [14, 10, 2, 1, [6, 2]]);
});

test("Copper too close is a problem, worded with holes and the wires' places", async () => {
  const {data: {projectId}} = await call("new_project", {type: "pcb", cols: 10, rows: 6});
  await edit(projectId,
    {op: "add_trace", from: [1, 2], to: [8, 2], widthMm: 1.2},
    {op: "add_trace", from: [1, 2.5], to: [8, 2.5], widthMm: 1.2},
  );
  const {data} = await call("validate_project", {projectId});
  assert.equal(data.layout, "pcb");
  const close = data.problems.find(({message}) => /mm apart/.test(message));
  assert.ok(close, JSON.stringify(data.problems));
  assert.match(close.message, /^wires\[\d\] and wires\[\d\] are [\d.]+ mm apart on the top side, closer than the board's 0\.254 mm clearance/);
  assert.equal(close.severity, "error");
  assert.equal(data.ok, false);
});

test("A PCB as text and as a picture, with its traces and vias", async () => {
  const {data: {projectId}} = await call("new_project", {type: "pcb", cols: 10, rows: 6});
  await edit(projectId, {op: "add_via", at: [4, 3]}, {op: "add_via", at: [5.5, 3]}, {op: "add_trace", from: [1, 3], to: [4, 3]}, {op: "add_trace", from: [4, 3], to: [5.5, 3.5], side: "bottom"});
  const {text} = await call("render_board", {projectId});
  assert.match(text, /^10×6 double-sided PCB with unplated holes\. Holes are \[column, row\] from 0; copper also runs between holes/);
  assert.match(text, /0: top trace \[1, 3\]-\[4, 3\]/);
  assert.match(text, /1: bottom trace \[4, 3\]-\[5\.5, 3\.5\]/);
  assert.match(text, /Vias \(join the two copper sides\): \[4, 3\], \[5\.5, 3\]/);
  // The via on a hole shows in the grid, the trace's end and the half step's via not.
  const row = text.split("\n").find(line => /^3 /.test(line));
  assert.match(row, /^3 {2}\. t \. \. v \. /);

  const {text: picture, image} = await call("render_board", {projectId, format: "png"});
  assert.ok(image, picture);
  assert.match(picture, /picture of the 10×6 double-sided PCB/);
  assert.equal((await called("render_board", {projectId, view: "pcb", format: "png"})).isError, false);
  assert.equal((await called("show_board", {projectId, view: "pcb"})).isError, false);
  assert.match(await refused("render_board", {projectId, view: "board", layout: "pcb"}), /two pictures/);
});

test("The build order of an unplated PCB starts with its etching and its vias", async () => {
  const {data: {projectId}} = await call("new_project", {type: "pcb", cols: 10, rows: 6});
  await edit(projectId,
    {op: "add_part", part: "resistor", ref: "R1", value: "1k", from: [2, 1], to: [6, 1]},
    {op: "add_via", at: [4, 3]}, {op: "add_trace", from: "R1.2", to: [4, 3]},
  );
  const {data: steps} = await call("get_build_steps", {projectId, layout: "pcb"});
  const items = steps.steps.flatMap(step => step.items.map(item => item.as));
  assert.equal(steps.layout, "pcb");
  assert.deepEqual(items.slice(0, 2), [{etch: true}, {via: [4, 3]}]);
  assert.ok(items.includes("R1"));
  // The traces are etched with the board: no step names one.
  assert.ok(!items.some(as => typeof as === "object" && "wire" in as));

  // Its own order, named by what it's made of: the etching and vias beside the parts, without saying the build.
  const {data: set} = await call("edit_project", {projectId, ops: [{op: "set_build_order", steps: [
    {title: "Make the board", items: [{etch: true}, {via: [4, 3]}]}, {items: ["R1", "test"]},
  ]}]});
  assert.equal(set.layout, "pcb");
  assert.match(set.changes[0], /Set the build order: 2 steps naming 4 things/);
  assert.deepEqual((await pcbOf(projectId)).build.steps[0].items, [{etch: true}, {via: [4, 3]}]);
  const {data: own} = await call("get_build_steps", {projectId, layout: "pcb"});
  assert.match(own.order, /the board's own/);
  assert.deepEqual(own.steps[0].items.map(item => item.as), [{etch: true}, {via: [4, 3]}]);
  // The perfboard's order isn't touched.
  assert.equal((await call("get_project", {projectId})).data.project.build, undefined);

  assert.match(await refused("edit_project", {projectId, layout: "pcb", ops: [{op: "set_build_order", steps: [{items: [{via: [2, 2]}]}]}]}), /no via at \[2, 2\]/);
  assert.match(await refused("edit_project", {projectId, layout: "board", ops: [{op: "set_build_order", steps: [{items: [{etch: true}]}]}]}), /steps of a PCB's build order/);
  // A board house's plated PCB comes drilled: no etching in its order.
  await edit(projectId, {op: "set_pcb", plated: true});
  assert.match(await refused("edit_project", {projectId, layout: "pcb", ops: [{op: "set_build_order", steps: [{items: [{etch: true}]}]}]}), /plated PCB/);
  const {data: plated} = await call("get_build_steps", {projectId, layout: "pcb"});
  assert.ok(!plated.steps.flatMap(step => step.items.map(item => item.as)).some(as => typeof as === "object" && ("etch" in as || "via" in as)));
  assert.match(await refused("get_build_steps", {projectId, layout: "breadboard"}), /breadboard/);
});

test("A file whose own board is a PCB is edited, checked and drawn as it is", async () => {
  const project = {
    version: 22, board: {type: "pcb", cols: 8, rows: 5, layers: 2, rules: {}, plated: false, vias: []}, ...blank,
  };
  const {data} = await call("edit_project", {project, ops: [
    {op: "add_trace", from: [1, 1], to: [5, 1], side: "bottom"},
    {op: "add_via", at: [5, 1]},
    {op: "add_trace", from: [5, 1], to: [5, 4]},
  ]});
  assert.equal(data.layout, "pcb");
  assert.match(data.board, /^8×5 double-sided PCB/);
  assert.equal(data.wires, 2);
  const kept = (await call("get_project", {projectId: data.projectId})).data.project;
  // Still that file: the PCB is its board, not a build beside a perfboard.
  assert.deepEqual([kept.board.type, kept.pcb, kept.board.vias, kept.wires.map(wire => wire.kind)], ["pcb", undefined, [[5, 1]], ["trace", "trace"]]);
  assert.equal(kept.version, 22);
  const {text} = await call("render_board", {projectId: data.projectId});
  assert.match(text, /8×5 double-sided PCB/);
  const nets = (await call("get_nets", {projectId: data.projectId})).data;
  assert.deepEqual(nets.strayWires, [0, 1]);
  // Its build order keeps the etching and the via it names.
  await call("edit_project", {projectId: data.projectId, ops: [{op: "set_build_order", steps: [{items: [{etch: true}, {via: [5, 1]}]}]}]});
  assert.deepEqual((await call("get_project", {projectId: data.projectId})).data.project.build.steps[0].items, [{etch: true}, {via: [5, 1]}]);
});

test("Entries the reader would leave out of a PCB are named, half steps and all", async () => {
  const pcb = {
    board: {type: "pcb", cols: 6, rows: 5, layers: 2, rules: {}, plated: false, vias: []}, pads: [], wires: [
      {kind: "trace", from: [0, 0], to: [2.5, 2], widthMm: 0.4},
      {kind: "trace", from: [0, 1], to: [7, 2], widthMm: 0.4},
      {kind: "trace", from: [0, 1], to: [1.3, 2], widthMm: 0.4},
      {kind: "trace", from: [0, 3], to: [2, 3]},
    ], placedIcs: [], placedStandardComponents: [], placedAdvancedComponents: [],
  };
  const {data} = await call("validate_project", {project: {version: 21, board: {type: "perfboard", cols: 6, rows: 5}, ...blank, pcb}, layout: "pcb"});
  const messages = data.problems.map(({message}) => message);
  assert.ok(messages.some(message => /pcb\.wires\[1\] was left out: `to` \[7, 2\] is off the 6×5 board/.test(message)), messages.join("\n"));
  assert.ok(messages.some(message => /pcb\.wires\[2\] was left out: `to` must be a \[column, row\] pair in whole or half steps/.test(message)), messages.join("\n"));
  assert.ok(messages.some(message => /pcb\.wires\[3\] was left out: `widthMm` must be the trace's width in mm/.test(message)), messages.join("\n"));
  assert.ok(!messages.some(message => /pcb\.wires\[0\]/.test(message)), messages.join("\n"));
  // A trace on a perfboard is another board's copper.
  const {data: plain} = await call("validate_project", {project: {version: 22, board: {type: "perfboard", cols: 6, rows: 5}, ...blank, wires: [{kind: "trace", from: [0, 0], to: [2, 2]}]}});
  assert.match(plain.problems[0].message, /wires\[0\] was left out: a trace is a PCB's copper, and this board isn't a PCB/);
});

test("Parts are placed on a PCB by autoplace, wired by autoroute with traces and vias in the report", async () => {
  const {data: {projectId}} = await call("create_circuit", {
    components: {R1: "resistor 1k", R2: "resistor 2k", J1: "header-pins 1x2"}, nets: {A: ["J1.1", "R1.1"], B: ["R1.2", "R2.1"], GND: ["R2.2", "J1.2"]},
  });
  await call("edit_project", {projectId, layout: "pcb", ops: [{op: "set_pcb", cols: 14, rows: 10}]});
  const placed = (await call("autoplace", {projectId, layout: "pcb"})).data;
  assert.equal(placed.layout, "pcb");
  assert.equal(placed.notPlaced, undefined);
  const routed = (await call("autoroute", {projectId, layout: "pcb"})).data;
  assert.deepEqual([routed.layout, routed.ok], ["pcb", true]);
  assert.match(routed.added, /\d+ traces?/);
  assert.equal(routed.settings.halfGrid, true);
  const {wires} = await pcbOf(projectId);
  assert.ok(wires.length > 0 && wires.every(wire => ["trace", "jumper", undefined].includes(wire.kind)));
});
