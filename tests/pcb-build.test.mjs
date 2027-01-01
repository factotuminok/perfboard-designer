import assert from "node:assert/strict";
import {after, test} from "node:test";
import {createServer} from "vite";

const vite = await createServer({configFile: false, server: {middlewareMode: true, hmr: false, watch: {ignored: "**/*"}}, optimizeDeps: {disabled: true}});
after(() => vite.close());
const load = name => vite.ssrLoadModule(`/${name}.ts`);
const {pcbBoard} = await load("src/project-file/pcb/pcb-board");
const {pcbDrills, pcbDrillCounts, pcbDrillText, pcbViaPieces} = await load("src/project-file/pcb/pcb-drills");
const {buildSteps, buildStepView, buildTickKey, describeBuildSteps, buildPlanFrom, boardBuildItems} = await load("src/project-file/build-order");
const {wireList, wireListNote, wireListTotals, wireTotalName} = await load("src/project-file/wire-list");
const {layoutProject, withLayout, layoutBuildPlan} = await load("src/project-file/layouts");
const {readProjectFile} = await load("src/project-file/read-project-file");
const {viaLength} = await load("src/project-file/wire-lengths");

const pcb = (board = {}, extra = {}) => ({
  version: 22, board: pcbBoard({cols: 16, rows: 10, ...board}), pads: [], wires: [],
  placedIcs: [], placedStandardComponents: [], placedAdvancedComponents: [], customIcs: [], ...extra,
});
const resistor = (ref, from, to) => ({ref, definitionId: "resistor", from, to});
const trace = (from, to) => ({kind: "trace", widthMm: 0.4064, from, to});
const jumper = (from, to) => ({from, to});

const design = extra => pcb({vias: [[4, 4], [6.5, 3], [9, 4.5]]}, {
  placedStandardComponents: [resistor("R1", [2, 2], [6, 2]), resistor("R2", [2, 6], [6, 6])],
  wires: [trace([2, 2], [4, 4]), jumper([8, 2], [8, 6])],
  ...extra,
});

test("drills: each place once at its largest drill, vias and link ends included, none for a board that isn't a PCB", () => {
  const project = design();
  const drills = pcbDrills(project);
  const keys = drills.map(({at}) => at.join(","));
  assert.equal(new Set(keys).size, keys.length);
  // 4 resistor leads, 2 link ends, 3 vias: the via at [4, 4] is a trace end but not a pin.
  assert.equal(drills.filter(({kind}) => kind === "lead").length, 9);
  assert.ok(keys.includes("6.5,3"), "a via between holes is drilled there");
  const counts = pcbDrillCounts(drills);
  assert.equal(counts.reduce((sum, {count}) => sum + count, 0), drills.length);
  assert.match(pcbDrillText(counts), /^9 holes at 0\.8 mm/);
  assert.deepEqual(pcbDrills({...project, board: {...project.board, type: "perfboard"}}), []);
  // A via under a pin is one hole.
  const shared = design({placedStandardComponents: [resistor("R1", [4, 4], [6, 2])]});
  assert.equal(pcbDrills(shared).filter(({at}) => at.join() === "4,4").length, 1);
});

test("an unplated PCB has an etch step and one via item per via before anything goes on; traces are no step", () => {
  const steps = buildSteps(design());
  assert.deepEqual(steps.slice(0, 2).map(step => [step.stage, step.items.map(item => item.kind)]), [["etch", ["etch"]], ["vias", ["via", "via", "via"]]]);
  assert.equal(steps.flatMap(step => step.items).filter(item => item.kind === "wire").length, 1, "only the jumper link");
  assert.deepEqual(steps[1].items.map(item => item.at), [[4, 4], [6.5, 3], [9, 4.5]].sort((a, b) => a[1] - b[1] || a[0] - b[0]));
  assert.equal(steps[1].copperSide, false);
  const texts = describeBuildSteps(steps, design());
  assert.match(texts.get("etch").where, /9 holes at 0\.8 mm/);
  assert.equal(texts.get("via:4,4").name, "Via E5");
  assert.equal(texts.get("via:6.5,3").name, "Via between D7 and D8");
  assert.match(texts.get("via:4,4").length, /^cut 4 mm of bare wire/);
});

test("a plated PCB, a one-layer PCB and a perfboard have neither", () => {
  const plated = design({board: pcbBoard({cols: 16, rows: 10, plated: true, vias: [[4, 4]]})});
  assert.deepEqual(boardBuildItems(plated).filter(item => item.kind === "etch" || item.kind === "via"), []);
  assert.deepEqual(pcbViaPieces(plated), []);
  const oneLayer = pcb({layers: 1, vias: [[4, 4]]});
  assert.deepEqual(boardBuildItems(oneLayer).filter(item => item.kind === "via"), []);
  assert.equal(boardBuildItems(oneLayer).filter(item => item.kind === "etch").length, 1);
  const perf = {...design(), board: {type: "perfboard", cols: 16, rows: 10}};
  assert.deepEqual(boardBuildItems(perf).filter(item => item.kind === "etch" || item.kind === "via"), []);
});

test("the wire list has a bare piece of wire for each via of an unplated PCB, in build order, and none for a plated one", () => {
  const rows = wireList(design());
  const vias = rows.filter(row => row.via);
  assert.equal(vias.length, 3);
  assert.equal(rows.filter(row => !row.via).length, 1);
  assert.deepEqual(vias.map(row => row.via), buildSteps(design())[1].items.map(item => item.at));
  assert.ok(vias.every(row => row.index === undefined && row.length.via && row.length.kind === "bare" && row.length.cut === viaLength().cut));
  assert.ok(vias.every(row => /^Via /.test(row.name) && row.what === "Via wire" && /bare wire/.test(row.cutText)));
  assert.deepEqual(wireListTotals(vias).map(wireTotalName), ["3 pieces of bare wire"]);
  assert.match(wireListNote(rows, design().board), /via's wire piece/);
  assert.doesNotMatch(wireListNote(rows, design().board), /Bare wire runs/);
  assert.deepEqual(wireList(design({board: pcbBoard({cols: 16, rows: 10, plated: true, vias: [[4, 4]]})})).filter(row => row.via), []);
  // A board with nothing but vias still has the list.
  assert.equal(wireList(pcb({vias: [[3, 3]]})).length, 1);
});

test("a via's tick is by its place, the etch's by the copper and holes, and both are the PCB's own", () => {
  const project = design();
  const items = boardBuildItems(project);
  const etch = items.find(item => item.kind === "etch");
  const via = items.find(item => item.kind === "via" && item.at[0] === 4);
  const part = items.find(item => item.kind === "part");
  assert.equal(buildTickKey(via, project), "pcb:via:4,4");
  assert.match(buildTickKey(part, project), /^pcb:part:/);
  const before = buildTickKey(etch, project);
  assert.equal(buildTickKey(etch, design()), before);
  assert.notEqual(buildTickKey(etch, design({wires: [trace([2, 2], [4, 5]), jumper([8, 2], [8, 6])]})), before, "a moved trace is etched again");
  assert.notEqual(buildTickKey(etch, design({placedStandardComponents: [resistor("R1", [2, 3], [6, 3]), resistor("R2", [2, 6], [6, 6])]})), before, "a moved part is drilled again");
  const perf = {...project, board: {type: "perfboard", cols: 16, rows: 10}};
  assert.ok(!buildTickKey(items.find(item => item.kind === "part"), perf).startsWith("pcb:"));
});

test("the board at a step keeps all the design, with the vias' holes to do and the fitted ones", () => {
  const project = design();
  const steps = buildSteps(project);
  const vias = steps[1];
  const first = buildStepView(project, steps, 1);
  assert.equal(first.design, project);
  assert.deepEqual(first.fittedVias, []);
  assert.deepEqual(first.todo, vias.items.map(item => ({kind: "hole", at: item.at})));
  assert.equal(first.project.wires.length, 1, "the trace is on the board, the link isn't");
  assert.equal(first.project.placedStandardComponents.length, 0);
  const done = buildStepView(project, steps, 1, item => item.kind === "via" && item.at[0] === 4);
  assert.deepEqual(done.fittedVias, [[4, 4]]);
  assert.equal(done.todo.length, 2);
  const later = buildStepView(project, steps, 2);
  assert.equal(later.fittedVias.length, 3);
  assert.equal(later.todo.length, 0 + steps[2].items.length);
  const perf = {...project, board: {type: "perfboard", cols: 16, rows: 10}, wires: []};
  assert.equal(buildStepView(perf, buildSteps(perf), 0).design, undefined);
});

test("a PCB's own order names the etch and vias, is read back whole, and a board's doesn't", () => {
  const project = design();
  const steps = buildSteps(project);
  const swapped = [steps[1], steps[0], ...steps.slice(2)];
  const plan = buildPlanFrom(swapped, project);
  assert.deepEqual(plan.steps[0].items, [{via: [4, 4]}, {via: [9, 4.5]}, {via: [6.5, 3]}].sort((a, b) => a.via[1] - b.via[1] || a.via[0] - b.via[0]));
  assert.deepEqual(plan.steps[1].items, [{etch: true}]);
  const ordered = {...project, build: plan};
  assert.deepEqual(buildSteps(ordered).slice(0, 2).map(step => step.stage), ["vias", "etch"]);

  const file = {...project, pcb: {...project, build: plan}};
  delete file.pcb.version;
  delete file.pcb.customIcs;
  const base = {version: 22, board: {type: "perfboard", cols: 16, rows: 10}, pads: [], wires: [], placedIcs: [], placedStandardComponents: [], placedAdvancedComponents: [], customIcs: []};
  const text = JSON.parse(JSON.stringify({...base, build: {steps: [{items: [{etch: true}, {via: [4, 4]}, {test: true}]}]}, pcb: file.pcb}));
  const read = readProjectFile(text).project;
  assert.deepEqual(read.pcb.build, plan);
  assert.deepEqual(read.build.steps[0].items, [{test: true}], "a perfboard's order has no etching or vias");
  // A via off the board or not on the half grid is left out, an etch entry on its own stays.
  text.pcb.build = {steps: [{items: [{via: [99, 1]}, {via: [1.3, 1]}, {etch: true}]}]};
  assert.deepEqual(readProjectFile(text).project.pcb.build, {steps: [{items: [{etch: true}]}]});
  // The layout as a file of its own carries the PCB's order, and the board's isn't the PCB's.
  const asFile = layoutProject(read, "pcb");
  assert.deepEqual(asFile.build, plan);
  assert.equal(layoutProject(read, "pcb").board.type, "pcb");
  assert.deepEqual(layoutBuildPlan(read, "pcb"), plan);
  assert.deepEqual(layoutBuildPlan(read, "board"), read.build);
  assert.equal(layoutBuildPlan(read, "breadboard"), undefined);
  // Putting a changed layout back keeps its order, and dropping it drops it.
  assert.deepEqual(withLayout(read, "pcb", asFile).pcb.build, plan);
  const {build, ...bare} = asFile;
  assert.equal(withLayout(read, "pcb", bare).pcb.build, undefined);
  assert.deepEqual(withLayout(read, "pcb", asFile).build, read.build, "the board's own is untouched");
});
