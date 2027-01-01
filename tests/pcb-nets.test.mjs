import assert from "node:assert/strict";
import {after, test} from "node:test";
import {createServer} from "vite";

const vite = await createServer({configFile: false, server: {middlewareMode: true, hmr: false, watch: {ignored: "**/*"}}, optimizeDeps: {disabled: true}});
after(() => vite.close());
const load = name => vite.ssrLoadModule(`/src/${name}.ts`);
const {computeNets} = await load("project-file/nets");
const {pcbBoard} = await load("project-file/pcb/pcb-board");
const {copperDistance, copperTouches, roundPad, rectPad, squarePad, traceShape, nearbyPairs, MM_PER_GRID} = await load("project-file/pcb/copper");
const {pcbCopper} = await load("project-file/pcb/pcb-copper");
const {wireList} = await load("project-file/wire-list");
const {wireLengths} = await load("project-file/wire-lengths");
const {layoutProjectWires} = await load("project-file/wire-crossings");
const {buildSteps} = await load("project-file/build-order");
const {BoardFrame} = await load("viewer-3d/scene-kit");
const {stackWires} = await load("viewer-3d/wire-stack");

// A PCB project: its board (16 x 10 holes, two layers, the default rules) with these wires and parts.
const pcb = (wires = [], extra = {}, board = {}) => ({
  version: 22, board: pcbBoard({cols: 16, rows: 10, ...board}), pads: [], wires,
  placedIcs: [], placedStandardComponents: [], placedAdvancedComponents: [], customIcs: [], ...extra,
});
// A trace along these places, 16 mil wide unless `extra` says.
const trace = (points, extra = {}) => ({
  kind: "trace", widthMm: 0.4064, from: points[0], to: points[points.length - 1], ...(points.length > 2 ? {via: points.slice(1, -1)} : {}), ...extra,
});
const bottom = (points, extra) => trace(points, {side: "bottom", ...extra});
const resistor = (ref, from, to) => ({ref, definitionId: "resistor", from, to});
const refs = net => net.pins.map(pin => `${pin.ref}.${pin.pin}`);
// The nets' wires, as sorted lists of indexes.
const wireNets = project => computeNets(project).nets.map(net => net.wires).filter(wires => wires.length).sort((a, b) => a[0] - b[0]);

test("Copper distance is millimetres between edges: round, square and stroked shapes, touching counted as 0", () => {
  const pad = roundPad([0, 0], 1.651);
  const far = roundPad([1, 0], 1.651);
  assert.ok(Math.abs(copperDistance(pad, far) - (MM_PER_GRID - 1.651)) < 1e-9);
  assert.equal(copperDistance(pad, roundPad([0.5, 0], 1.651)), 0, "overlapping pads");
  // A trace's own width and round end count: a 0.4 mm trace ending 1 mm from a pad's centre is 1 - 0.2 - r.
  const line = traceShape([[3, 0], [3, 4]], 0.4);
  assert.ok(Math.abs(copperDistance(roundPad([2, 0], 1), line) - (MM_PER_GRID - 0.5 - 0.2)) < 1e-9);
  // Past its end the trace is its round cap's radius closer.
  const end = traceShape([[0, 0], [1, 0]], 1);
  assert.ok(Math.abs(copperDistance(end, roundPad([3, 0], 0)) - (2 * MM_PER_GRID - 0.5)) < 1e-9);
  // Squares and rectangles: the gap between edges, or nothing where one holds the other.
  const square = squarePad([0, 0], 2);
  assert.ok(Math.abs(copperDistance(square, squarePad([2, 0], 2)) - (MM_PER_GRID * 2 - 2)) < 1e-9);
  assert.equal(copperDistance(square, rectPad([0, 0], 0.5, 0.5)), 0, "one inside the other");
  assert.equal(copperDistance(rectPad([0, 0], 10, 0.2), rectPad([0, 0], 0.2, 10)), 0, "a cross");
  // A trace through a pad's middle and one crossing another's.
  assert.equal(copperDistance(traceShape([[-1, 0], [1, 0]], 0.2), square), 0);
  assert.equal(copperDistance(traceShape([[0, 0], [2, 2]], 0.2), traceShape([[0, 2], [2, 0]], 0.2)), 0);
  assert.equal(copperTouches(traceShape([[0, 0], [2, 0]], 1.27), traceShape([[0, 1], [2, 1]], 1.27)), false, "1 hole (2.54) apart centre to centre, 1.27 wide");
  assert.equal(copperTouches(traceShape([[0, 0], [2, 0]], 2.54), traceShape([[0, 1], [2, 1]], 2.54)), true, "edges exactly meeting");
});

test("nearbyPairs finds every pair within the margin and no others", () => {
  const shapes = [roundPad([0, 0], 1), roundPad([1, 0], 1), roundPad([9, 9], 1), traceShape([[0, 1], [9, 9]], 0.4), roundPad([0, 0.5], 1)];
  const brute = [];
  for (let i = 0; i < shapes.length; i++) for (let j = i + 1; j < shapes.length; j++) if (copperDistance(shapes[i], shapes[j]) <= 0.5) brute.push([i, j]);
  const found = nearbyPairs(shapes, 0.5).filter(([i, j]) => copperDistance(shapes[i], shapes[j]) <= 0.5);
  assert.deepEqual(found, brute);
});

test("Same-side traces that overlap join, though they share no hole and run in parallel; ones a clearance apart don't", () => {
  // 1.3 mm wide, a half hole (1.27 mm) apart: overlapping, a hole of clearance between their middles but not their edges.
  const wide = {widthMm: 1.3};
  const joined = pcb([trace([[1, 1], [6, 1]], wide), trace([[2, 1.5], [5, 1.5]], wide)]);
  assert.deepEqual(wireNets(joined), [[0, 1]]);
  // The same two at 16 mil are 0.86 mm apart.
  const apart = pcb([trace([[1, 1], [6, 1]]), trace([[2, 1.5], [5, 1.5]])]);
  assert.deepEqual(wireNets(apart), [[0], [1]]);
  // Exactly meeting edges join, and a gap of a hair does not.
  assert.deepEqual(wireNets(pcb([trace([[1, 1], [6, 1]], {widthMm: 1.27}), trace([[2, 1.5], [5, 1.5]], {widthMm: 1.27})])), [[0, 1]]);
  assert.deepEqual(wireNets(pcb([trace([[1, 1], [6, 1]], {widthMm: 1.2699}), trace([[2, 1.5], [5, 1.5]], {widthMm: 1.27})])), [[0], [1]]);
  // Crossing traces (no shared end) join, as do traces meeting end to end and one ending on the other's side.
  assert.deepEqual(wireNets(pcb([trace([[1, 1], [6, 6]]), trace([[1, 6], [6, 1]])])), [[0, 1]]);
  assert.deepEqual(wireNets(pcb([trace([[1, 1], [3, 1]]), trace([[3, 1], [3, 4]])])), [[0, 1]]);
  assert.deepEqual(wireNets(pcb([trace([[1, 1], [6, 1]]), trace([[3, 1], [3, 4]])])), [[0, 1]]);
  // A bent trace's own corners and a chain of joined traces.
  assert.deepEqual(wireNets(pcb([trace([[1, 1], [3, 1], [3, 3]]), trace([[3, 3], [6, 3]]), trace([[8, 8], [9, 8]])])), [[0, 1], [2]]);
});

test("A trace on a board's other side never joins, even where the two lie right over each other", () => {
  const project = pcb([trace([[1, 1], [6, 1]]), bottom([[1, 1], [6, 1]]), bottom([[3, 0], [3, 3]])]);
  assert.deepEqual(wireNets(project), [[0], [1, 2]]);
});

test("Through a pin, a trace joins the other side's: a through-hole pin is a pad on both", () => {
  const project = pcb(
    [trace([[1, 3], [2, 3]]), bottom([[2, 3], [2, 6]]), bottom([[7, 1], [7, 3]])],
    {placedStandardComponents: [resistor("R1", [2, 3], [6, 3])]},
  );
  const {nets} = computeNets(project);
  const net = nets.find(n => n.pins.length && refs(n).includes("R1.1"));
  assert.deepEqual(net.wires, [0, 1]);
  assert.deepEqual(refs(net), ["R1.1"]);
  assert.deepEqual(nets.find(n => refs(n).includes("R1.2")).wires, []);
  assert.deepEqual(nets.find(n => n.wires.includes(2)).pins, []);
});

test("A via joins a top trace to a bottom one, at a place with no hole too; and a via touching nothing is no net", () => {
  const project = pcb(
    [trace([[2, 2], [3.5, 2]]), bottom([[3.5, 2], [5, 2]]), bottom([[3.5, 4], [5, 4]])],
    {}, {vias: [[3.5, 2], [10, 7]]},
  );
  assert.deepEqual(wireNets(project), [[0, 1], [2]]);
  const [joined] = computeNets(project).nets;
  assert.deepEqual(joined.vias, [0]);
  assert.ok(!computeNets(project).nets.some(net => net.vias?.includes(1)), "the far via joins nothing");
  // Without the via the two traces stay apart.
  assert.deepEqual(wireNets(pcb([trace([[2, 2], [3.5, 2]]), bottom([[3.5, 2], [5, 2]])])), [[0], [1]]);
});

test("A top trace over a place with no hole joins nothing there: no pad is on that side", () => {
  // A bottom trace runs under the top one, and a surface-mount part's pad (solder side only) under another.
  const chip = {ref: "R2", definitionId: "resistor-1206", from: [8, 6], to: [9, 6]};
  const project = pcb(
    [trace([[3, 0], [3, 5]]), bottom([[1, 2], [6, 2]]), trace([[8, 5], [8, 7]])],
    {placedStandardComponents: [chip]},
  );
  assert.deepEqual(wireNets(project), [[0], [1], [2]]);
  const pad = computeNets(project).nets.find(net => net.pins.some(pin => pin.ref === "R2" && pin.pin === 1));
  assert.deepEqual(pad.wires, [], "the top trace doesn't reach the pad on the other face");
  // The same trace on the solder side does.
  const below = pcb([bottom([[8, 5], [8, 7]])], {placedStandardComponents: [chip]});
  assert.deepEqual(computeNets(below).nets.find(net => net.pins.some(pin => pin.ref === "R2" && pin.pin === 1)).wires, [0]);
});

test("A trace ending on a pad joins that pad, whether at its middle or by its edge, and a trace past its pad's edge doesn't", () => {
  const parts = {placedStandardComponents: [resistor("R1", [2, 3], [6, 3])]};
  const onPin = pcb([bottom([[2, 3], [2, 8]])], parts);
  assert.deepEqual(refs(computeNets(onPin).nets.find(net => net.wires.includes(0))), ["R1.1"]);
  // A 65 mil pad is 0.83 mm from its middle to its edge: a trace a hole away is clear, one 0.5 mm off overlaps it.
  const near = pcb([bottom([[1, 2], [1, 4]], {widthMm: 1.2})], parts);
  assert.deepEqual(computeNets(near).nets.find(net => net.wires.includes(0)).pins, []);
  const touching = pcb([bottom([[1.5, 2], [1.5, 4]], {widthMm: 1.2})], parts);
  assert.deepEqual(refs(computeNets(touching).nets.find(net => net.wires.includes(0))), ["R1.1"]);
  // Two pads a trace passes over are joined by it: a short.
  const both = pcb([bottom([[1, 3], [7, 3]])], parts);
  assert.deepEqual(refs(computeNets(both).nets.find(net => net.wires.includes(0))), ["R1.1", "R1.2"]);
  // netAt gives the net of a hole with a pad, and nothing where only a trace passes.
  const netlist = computeNets(both);
  assert.equal(netlist.netAt([2, 3]), netlist.netAt([6, 3]));
  assert.equal(netlist.netAt([4, 3]), undefined);
});

test("A jumper link on a PCB still joins its two holes, and a trace touching either end's pad joins them", () => {
  const project = pcb(
    [{from: [2, 2], to: [8, 2]}, bottom([[8, 2], [8, 6]])],
    {placedStandardComponents: [resistor("R1", [1, 2], [2, 2]), resistor("R2", [8, 6], [10, 6])]},
  );
  const net = computeNets(project).nets.find(n => n.wires.includes(1));
  assert.deepEqual(refs(net), ["R1.2", "R2.1"]);
  assert.deepEqual(net.wires, [0, 1]);
});

test("A board of one layer has copper on the solder side only: a top trace or pad there joins nothing", () => {
  const parts = {placedStandardComponents: [resistor("R1", [2, 3], [6, 3])]};
  const top = pcb([trace([[2, 3], [2, 8]])], parts, {layers: 1});
  assert.deepEqual(computeNets(top).nets.find(net => net.wires.includes(0)).pins, []);
  const under = pcb([bottom([[2, 3], [2, 8]])], parts, {layers: 1});
  assert.deepEqual(refs(computeNets(under).nets.find(net => net.wires.includes(0))), ["R1.1"]);
  assert.ok(pcbCopper(top).length && pcbCopper(top).every(item => item.side === "bottom"));
});

test("Pads: round, pin 1 square on a part of several pins, surface-mount pads rectangles on the solder side, each by the rules' diameter", () => {
  const project = pcb([], {
    placedStandardComponents: [resistor("R1", [2, 1], [5, 1]), {ref: "R2", definitionId: "resistor-1206", from: [8, 6], to: [9, 6]}],
    placedAdvancedComponents: [{ref: "J1", definitionId: "header-pins", at: [2, 5], rotation: 0, rows: 1, cols: 3}],
  }, {rules: {padDiameter: 2}});
  const pads = pcbCopper(project).filter(item => "ref" in item.place);
  const of = (ref, pin, side) => pads.find(item => item.place.ref === ref && item.place.pin === pin && item.side === side);
  assert.equal(of("R1", 1, "top").shape.kind, "round");
  assert.equal(of("R1", 1, "top").shape.radius, 1);
  assert.equal(of("J1", 1, "bottom").shape.kind, "rect", "pin 1 of a header is square");
  assert.equal(of("J1", 2, "bottom").shape.kind, "round");
  assert.equal(of("R2", 1, "top"), undefined);
  assert.equal(of("R2", 1, "bottom").shape.kind, "rect");
  assert.equal(of("R2", 1, "bottom").shape.right - of("R2", 1, "bottom").shape.left, 2);
});

test("Nets of vias alone sort without a wire to go by: two overlapping vias are one net, in a total order with the rest", () => {
  const project = pcb([trace([[1, 1], [2, 1]]), trace([[8, 8], [9, 8]])], {}, {vias: [[4, 4], [4.5, 4], [12, 2], [12.5, 2]]});
  const {nets} = computeNets(project);
  assert.deepEqual(nets.map(net => [net.wires, net.vias ?? []]), [[[0], []], [[1], []], [[], [0, 1]], [[], [2, 3]]]);
});
