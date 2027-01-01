import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {after, test} from "node:test";
import {createServer} from "vite";

// examples/pcb-555-blinker.json: the 555 blinker of the perfboard example with an etched PCB beside its board and breadboard. Its
// schematic, board and breadboard are a copy of the perfboard example's, and the PCB is one-sided for a home etch, made by Auto-place
// and Autoroute. It stays out of simulation-examples.test.mjs's BUILT list, as the perfboard example it copies is: the simulator
// runs the schematic, the board and the breadboard, never a PCB, and tests/simulation-carry-on.test.mjs already runs every example.
const vite = await createServer({configFile: false, server: {middlewareMode: true, hmr: false, watch: {ignored: "**/*"}}, optimizeDeps: {disabled: true}});
after(() => vite.close());
const load = name => vite.ssrLoadModule(`/src/${name}.ts`);
const {readProjectFile} = await load("project-file/read-project-file");
const {fileVersionFor} = await load("project-file/project-file");
const {layoutProject, projectParts} = await load("project-file/layouts");
const {checkBoard} = await load("project-file/board-checks");
const {computeNets} = await load("project-file/nets");
const {validateRequirements} = await load("project-file/requirements");
const {fabricationFiles, FAB_NAMES} = await load("board-render/fab/index");
const {readFabrication} = await load("board-render/fab/read-fab");
const {exampleContents, exampleProjects} = await load("features/project/example-projects");

const NAME = "pcb-555-blinker.json";
const raw = name => JSON.parse(readFileSync(new URL(`../examples/${name}`, import.meta.url), "utf8"));
const example = name => readProjectFile(raw(name)).project;
const project = example(NAME);
const pcb = layoutProject(project, "pcb");
const netsOf = file => computeNets(file).nets.map(net => net.pins.map(pin => `${pin.ref}.${pin.pin}`).sort().join(" ")).sort();

test("The example's PCB has no error or warning, every pin joined, every required net wired and 8 nets", () => {
  assert.equal(readProjectFile(raw(NAME)).skipped ?? 0, 0);
  assert.equal(pcb.board.type, "pcb");
  assert.equal(projectParts(project).size, 11);
  assert.equal(pcb.placedIcs.length + pcb.placedStandardComponents.length + pcb.placedAdvancedComponents.length, 11);
  assert.deepEqual(checkBoard(pcb).filter(problem => problem.level !== "note"), []);
  assert.equal(validateRequirements(pcb).status, "match");
  const nets = computeNets(pcb).nets;
  assert.equal(nets.filter(net => net.pins.length > 1).length, 8);
  assert.deepEqual(nets.filter(net => net.pins.length < 2), [], "a pin nothing joins");
  // The circuit is the perfboard's own.
  assert.deepEqual(netsOf(pcb), netsOf(layoutProject(project, "board")));
});

test("It is a board to etch at home: one side, bare holes, no vias, every trace the rules' signal width", () => {
  const {board, wires} = pcb;
  assert.equal(board.layers, 1);
  assert.equal(board.plated, false);
  assert.deepEqual(board.vias, []);
  assert.equal(board.rules.trace, 0.4064, "16 mil");
  assert.ok(wires.length > 0);
  for (const wire of wires) {
    assert.equal(wire.kind, "trace");
    assert.equal(wire.side, "bottom", "the only copper there is");
    assert.equal(wire.widthMm, board.rules.trace);
  }
});

test("Its file version is the version of the same project without its PCB, and its board and breadboard are the perfboard example's", () => {
  const {pcb: _, ...without} = project;
  assert.equal(fileVersionFor(project), fileVersionFor(without));
  assert.equal(fileVersionFor(project), 9);
  assert.equal(raw(NAME).version, 9);
  assert.equal(pcb.version, 22, "a PCB's own file is the PCB's version");
  const perfboard = example("perfboard-555-blinker.json");
  // Everything but the description, which tells of the PCB, and the PCB itself.
  const others = file => ({...file, description: undefined, pcb: undefined});
  for (const kind of ["board", "breadboard"]) assert.deepEqual(others(layoutProject(project, kind)), others(layoutProject(perfboard, kind)), kind);
  assert.deepEqual(project.schematic, perfboard.schematic);
  assert.deepEqual(project.requirements, perfboard.requirements);
});

test("A part on the PCB is the part on the perfboard: one identity, the same ref, value and pin names", () => {
  const [board, layout] = [layoutProject(project, "board"), pcb];
  const parts = file => [...file.placedIcs, ...file.placedStandardComponents, ...file.placedAdvancedComponents]
    .map(({ref, instanceId, value, pinDescription}) => ({ref, instanceId, value, pinDescription})).sort((a, b) => a.ref < b.ref ? -1 : 1);
  assert.equal(parts(layout).length, 11);
  assert.ok(parts(layout).every(({instanceId}) => instanceId));
  assert.deepEqual(parts(layout), parts(board));
});

test("Its fabrication files are the ones a board of one side and bare holes has, and read back with nothing left out", () => {
  const set = fabricationFiles(pcb, {when: new Date(0)});
  assert.deepEqual(set.files.map(file => file.name), [FAB_NAMES.bottomCopper, FAB_NAMES.bottomMask, FAB_NAMES.topSilk, FAB_NAMES.bottomSilk, FAB_NAMES.outline, "NPTH.drl"]);
  assert.deepEqual(set.files.map(file => file.name), ["B_Cu.gbl", "B_Mask.gbs", "F_Silkscreen.gto", "B_Silkscreen.gbo", "Edge_Cuts.gm1", "NPTH.drl"]);
  assert.deepEqual(set.warnings, []);
  const preview = readFabrication(set.files.map(({name, text}) => ({name, text})));
  assert.deepEqual(preview.issues, []);
  const layer = name => preview.layers.find(entry => entry.name === name);
  assert.ok(layer("B_Cu.gbl").marks.length > 0 && layer("NPTH.drl").marks.length > 0 && layer("Edge_Cuts.gm1").marks.length > 0);
  assert.equal(layer("B_Cu.gbl").kind, "copper");
  assert.equal(layer("NPTH.drl").kind, "drill");
  // Every pin of the eleven parts is drilled: two holes to a two-lead part, a chip's eight, the terminal's two.
  const pins = [...pcb.placedIcs, ...pcb.placedStandardComponents, ...pcb.placedAdvancedComponents].reduce((sum, part) => sum + (part.definitionId === "screw-terminal-2" || part.from ? 2 : 8), 0);
  assert.equal(layer("NPTH.drl").marks.length, pins);
});

test("The example is on the examples page's list, under Start here, and its card says it has a PCB", () => {
  const index = raw("index.json");
  const entries = index.filter(({file}) => file === NAME);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].group, "Start here");
  const card = exampleProjects.find(({file}) => file === NAME);
  assert.ok(card);
  assert.equal(exampleContents(card), "11 parts · schematic, perfboard, breadboard, PCB");
});
