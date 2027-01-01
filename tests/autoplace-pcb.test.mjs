import assert from "node:assert/strict";
import {after, test} from "node:test";
import {createServer} from "vite";
import {pcbFixtures} from "./pcb-router-fixtures.mjs";

// The auto-placer on an etched PCB: its parts go in holes as on a perfboard, but the copper they make (a pad a
// part) has to keep the PCB's own rules, and the autorouter that judges layouts is the PCB's.
const vite = await createServer({configFile: false, server: {middlewareMode: true, hmr: false, watch: {ignored: "**/*"}}, optimizeDeps: {disabled: true}});
after(() => vite.close());
const load = name => vite.ssrLoadModule(`/src/project-file/${name}.ts`);
const {autoplace, withPlacement} = await load("autoplace/autoplace");
const {forWholeLayout} = await load("autoplace/from-scratch");
const {autoroute, withAdditions} = await load("autoroute/autoroute");
const {checkBoard} = await load("board-checks");
const {partPins} = await load("pin-positions");
const {validateRequirements} = await load("requirements");
const {blinkerPcb} = await pcbFixtures(load);

const steady = {now: () => 0};
const quick = {effort: "fast"};
const errors = project => checkBoard(project).filter(problem => problem.level === "error");

test("Auto-place puts all eleven parts of the blinker on a PCB, with no overlap and no errors, for either number of sides", () => {
  for (const layers of [1, 2]) {
    const fresh = forWholeLayout(blinkerPcb({layers}));
    assert.deepEqual([fresh.placedIcs, fresh.placedStandardComponents, fresh.placedAdvancedComponents], [[], [], []]);
    const result = autoplace(fresh, quick, steady);
    assert.equal(result.parts.length, 11);
    assert.deepEqual(result.unplaced, []);
    const placed = withPlacement(fresh, result);
    assert.equal(partPins(placed).length, 11);
    assert.ok(!checkBoard(placed).some(problem => problem.kind === "parts-overlap"));
    assert.deepEqual(errors(placed), []);
    // And the autorouter wires what it placed.
    const route = autoroute(placed, quick, steady);
    assert.deepEqual(route.nets.map(net => net.status), Array(8).fill("routed"));
    const wired = withAdditions(placed, route.wires, route.cuts, route.vias);
    assert.deepEqual(errors(wired), []);
    assert.equal(validateRequirements(wired).status, "match");
  }
});

test("Auto-place judges its layouts by the PCB's router, with the same answer for the same seed", () => {
  const fresh = forWholeLayout(blinkerPcb({layers: 2}));
  const options = {...quick, spacing: "auto"};
  const first = autoplace(fresh, options, {...steady, seed: 3, route: {effort: "fast"}});
  const second = autoplace(fresh, options, {...steady, seed: 3, route: {effort: "fast"}});
  assert.equal(first.parts.length, 11);
  assert.deepEqual(first.stats.routed, {connections: first.stats.routed.connections, made: first.stats.routed.connections});
  assert.deepEqual(second.parts, first.parts);
  assert.deepEqual(second.cuts, first.cuts);
  assert.deepEqual(errors(withPlacement(fresh, first)), []);
});

test("Auto-place never moves a part already on a PCB, and places the one that was waiting beside it", () => {
  const project = blinkerPcb({layers: 2});
  const waiting = project.placedStandardComponents.shift();
  const before = JSON.stringify(project);
  const placed = withPlacement(project, autoplace(project, quick, steady));
  assert.equal(JSON.stringify(project), before);
  assert.deepEqual(placed.placedIcs, project.placedIcs);
  assert.deepEqual(placed.placedAdvancedComponents, project.placedAdvancedComponents);
  assert.deepEqual(placed.placedStandardComponents.slice(0, project.placedStandardComponents.length), project.placedStandardComponents);
  assert.ok(placed.placedStandardComponents.some(part => part.instanceId === waiting.instanceId));
  assert.deepEqual(errors(placed), []);
});
