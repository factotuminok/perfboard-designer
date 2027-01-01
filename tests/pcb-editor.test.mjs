import assert from "node:assert/strict";
import {after, test} from "node:test";
import {createServer} from "vite";

// The editor's own state, without a canvas: what a PCB build does in it, and the pure rules behind it.
const storage = new Map();
Object.defineProperty(globalThis, "localStorage", {configurable: true, value: {
  getItem: key => storage.get(key) ?? null,
  setItem: (key, value) => storage.set(key, value),
  removeItem: key => storage.delete(key),
}});
globalThis.matchMedia = () => ({matches: false});
globalThis.window = {clearTimeout, setTimeout};
globalThis.document = new EventTarget();

const vite = await createServer({configFile: false, server: {middlewareMode: true, hmr: false, watch: {ignored: "**/*"}}, optimizeDeps: {disabled: true}});
after(() => vite.close());
const load = name => vite.ssrLoadModule(`/src/${name}.ts`);
const {gridToPx, wireGridPos} = await load("project-file/grid");
const {snapBend, snapsToHalfGrid, wireDotAt} = await load("features/wire-grid");
const {boardLookFor} = await load("board-render/board-looks/index");
const {renderBoardSvg} = await load("board-render/render-svg");
const {SvgPainter} = await load("board-render/painter/svg-painter");
const {PCB_BOTTOM_COPPER, PCB_TOP_COPPER, PX_PER_MM} = await load("board-render/palette");
const {layoutProject} = await load("project-file/layouts");
const {computeNets} = await load("project-file/nets");
const {checkBoard} = await load("project-file/board-checks");
const {pcbBoard} = await load("project-file/pcb/pcb-board");
const {refusedRule, toggledVia, topCopperLost, withPcbSetup} = await load("project-file/pcb/pcb-setup");
const {canFilm} = await load("build-video/storyboard");
const {readProjectFile} = await load("project-file/read-project-file");
const {canSimulateHere, setSimulating} = await load("features/simulation/simulate-mode");
const {SimulationState} = await load("features/simulation/simulation-state");
const {createStoredProject} = await load("features/project/project-store");
const {openProject} = await load("features/project/current-project");
const {getSaveJson} = await load("features/project/save-project");
const {undo, redo} = await load("features/project/undo-redo");
const {changePcbSetup} = await load("features/pcb-change");
const {setPcbLayers, setPcbRule} = await load("features/pcb");
const {solderTool} = await load("features/tools/wire-tool");
const {viaTool} = await load("features/tools/via-tool");
const {setActiveTool} = await load("features/active-tool");
const {startReshape, reshapeTo, finishReshape} = await load("features/wire-reshape");
const {copySelection, pasteClipboard} = await load("features/clipboard");
const {switchLayout} = await load("features/layouts");
const {setBoard3d} = await load("features/board-3d/board-3d");
const {setBuildMode} = await load("features/build-mode");
const {setSolderSide} = await load("features/solder-view");
const {filmedLayouts} = await load("features/build-video");
const {answerQuestion, openQuestion} = await load("features/ask-dialog");
const {subscribeEditor} = await load("features/editor-events");
const {BoardState} = await load("state/BoardState");
const {BuildState} = await load("state/BuildState");
const {Canvas} = await load("state/Canvas");
const {DotState} = await load("state/DotState");
const {LayoutState} = await load("state/LayoutState");
const {LineState} = await load("state/LineState");
const {PartState} = await load("state/PartState");
const {SelectionState} = await load("state/SelectionState");
const {ToolState} = await load("state/ToolState");
const {ViewState} = await load("state/ViewState");

const resistor = (ref, from, to) => ({ref, definitionId: "resistor", from, to});
const file = (pcb = {}, own = {}) => ({
  version: 22, board: {type: "perfboard", cols: 12, rows: 8}, pads: [], wires: [], placedIcs: [], placedStandardComponents: [], placedAdvancedComponents: [], customIcs: [],
  pcb: {board: pcbBoard({cols: 12, rows: 8}), pads: [], wires: [], placedIcs: [], placedStandardComponents: [], placedAdvancedComponents: [], ...pcb},
  ...own,
});
const trace = (points, extra = {}) => ({
  kind: "trace", widthMm: 0.4064, from: points[0], to: points[points.length - 1], ...(points.length > 2 ? {via: points.slice(1, -1)} : {}), ...extra,
});

// ---- The half grid ----

test("On a PCB every point of a trace snaps to the half grid, a jumper's bends only when asked", () => {
  const snapping = (options) => snapsToHalfGrid({trace: false, halfGridBends: false, breadboard: false, routing: true, ...options});
  // A jumper on a perfboard: as before, the wire tool's switch and a wire under way decide.
  assert.equal(snapping({}), false);
  assert.equal(snapping({halfGridBends: true}), true);
  assert.equal(snapping({halfGridBends: true, routing: false}), false);
  assert.equal(snapping({halfGridBends: true, breadboard: true}), false);
  // A trace: always, with nothing under way yet (its start may lie between holes) and whatever the switch says.
  assert.equal(snapping({trace: true, routing: false}), true);
  assert.equal(snapping({trace: true, halfGridBends: false, breadboard: false}), true);

  // Where it lands: a hole the pointer is near, else the place halfway between two.
  const pad = {x: gridToPx(0), y: gridToPx(0)};
  const lookup = ([c, r]) => c < 0 || r < 0 ? undefined : c || r ? {x: gridToPx(c), y: gridToPx(r)} : pad;
  assert.equal(snapBend(gridToPx(0) + 9, gridToPx(0) - 7, lookup), pad);
  const between = snapBend(gridToPx(0) + 27, gridToPx(1) + 2, lookup);
  assert.equal(between.noHole, true);
  assert.deepEqual(wireGridPos(between), [0.5, 1]);
  // A second click on the same place is the same point, so a trace can end there by clicking it again.
  assert.equal(snapBend(gridToPx(0) + 24, gridToPx(1) - 1, lookup, [between]), between);
});

// ---- The PCB's look ----

test("A PCB is not drawn as a perfboard: pads only at pins, link ends and vias, in the side's own copper", () => {
  const project = layoutProject(readProjectFile(file({
    placedStandardComponents: [resistor("R1", [1, 1], [4, 1])],
    wires: [trace([[1, 1], [1, 3], [2.5, 3]], {side: "bottom"}), trace([[4, 1], [4, 5]])],
  }, {})).project, "pcb");
  const {board} = project;
  board.vias.push([2.5, 5]);
  assert.notEqual(boardLookFor(board).hole.id, boardLookFor({...board, type: "perfboard", cols: 5, rows: 5}).hole.id);
  assert.match(boardLookFor(board).hole.id, /^pcb-drill/);

  const svg = renderBoardSvg(project, {});
  const padRadius = Math.round(board.rules.padDiameter / 2 * PX_PER_MM * 100) / 100;
  const pads = new Set([...svg.matchAll(/<circle cx="([\d.]+)" cy="([\d.]+)" r="([\d.]+)"[^>]*fill="#(?:f0c070|d08c4c)"/gi)]
    .filter(([, , , r]) => Math.abs(Number(r) - padRadius) < 0.01).map(([, x, y]) => `${x},${y}`));
  assert.deepEqual([...pads].sort(), [[1, 1], [4, 1], [2.5, 5]].map(([c, r]) => `${gridToPx(c)},${gridToPx(r)}`).sort(), "a pad at each of the two pins and the via, and nowhere else");

  // The bottom trace is there in the bottom copper's colour and its real width, the top trace in the top's.
  const width = Math.round(0.4064 * PX_PER_MM * 100) / 100;
  const stroke = paint => new RegExp(`stroke="${paint}"[^>]*stroke-width="${width}"|stroke-width="${width}"[^>]*stroke="${paint}"`, "i");
  assert.match(svg, stroke(PCB_BOTTOM_COPPER));
  assert.match(svg, stroke(PCB_TOP_COPPER));
  assert.notEqual(PCB_BOTTOM_COPPER, PCB_TOP_COPPER);
  // A trace ending halfway between two holes reaches that place (2.5, 3).
  assert.ok(svg.includes(`${gridToPx(2.5)} ${gridToPx(3)}`) || svg.includes(`${gridToPx(2.5)},${gridToPx(3)}`), "the bend between holes is drawn");
});

// ---- What a change to the setup does ----

test("Setting plated changes only the PCB's entry, and only its plated field", () => {
  const project = file({placedStandardComponents: [resistor("R1", [1, 1], [4, 1])], wires: [trace([[1, 1], [4, 1]])]});
  const {board} = project.pcb;
  const changed = {...project, pcb: {...project.pcb, board: {...board, ...withPcbSetup(board, {plated: true})}}};
  assert.equal(changed.pcb.board.plated, true);
  assert.deepEqual({...changed, pcb: {...changed.pcb, board: {...changed.pcb.board, plated: false}}}, project);
});

test("A setup change is read as a file is: rules clamp, one side has no vias, a via stays on the board", () => {
  const board = pcbBoard({cols: 12, rows: 8, vias: [[2, 2], [3.5, 2]]});
  assert.equal(withPcbSetup(board, {rules: {trace: 0.1}}).rules.trace, 0.2032, "8 mil at least");
  assert.deepEqual(withPcbSetup(board, {layers: 1}).vias, []);
  assert.deepEqual(withPcbSetup(board, {layers: 1}).layers, 1);
  assert.equal(refusedRule(board.rules, {trace: 0.1}), "trace");
  assert.equal(refusedRule(board.rules, {clearance: 0.2}), "clearance");
  assert.equal(refusedRule(board.rules, {drill: board.rules.padDiameter}), "drill", "a drill as wide as its pad");
  assert.equal(refusedRule(board.rules, {trace: 0.5, clearance: 0.3}), undefined);
  assert.deepEqual(toggledVia(board, board.vias, [3.5, 2]), [[2, 2]], "a via there comes out");
  assert.deepEqual(toggledVia(board, board.vias, [5, 5]), [[2, 2], [3.5, 2], [5, 5]]);
  assert.equal(toggledVia(board, board.vias, [-0.5, 2]), undefined);
  assert.equal(toggledVia(board, board.vias, [12, 2]), undefined);
  assert.deepEqual(topCopperLost([trace([[1, 1], [2, 1]]), trace([[1, 2], [2, 2]], {side: "bottom"}), {from: [1, 1], to: [2, 2]}], board.vias), {traces: [0], vias: 2});
});

// ---- Off until the simulator knows the PCB ----

test("A PCB with parts can be filmed, but not simulated", () => {
  const pcb = layoutProject(readProjectFile(file({placedStandardComponents: [resistor("R1", [1, 1], [4, 1])]})).project, "pcb");
  assert.equal(canFilm(pcb), true);
  assert.equal(canFilm(layoutProject(readProjectFile(file({})).project, "pcb")), false, "nothing on it, nothing to film");
  assert.equal(canFilm(layoutProject(readProjectFile(file({}, {placedStandardComponents: [resistor("R1", [1, 1], [4, 1])]})).project, "board")), true);
  assert.equal(canSimulateHere("board", "pcb"), false);
  assert.equal(canSimulateHere("schematic", "pcb"), true, "the schematic still runs beside it");
  assert.equal(canSimulateHere("board", "board"), true);
  assert.equal(canSimulateHere("board", "breadboard"), true);
});

// ---- In the editor ----

const dotAt = (col, row) => DotState.dots.find(dot => dot.x === gridToPx(col) && dot.y === gridToPx(row));
const halfAt = (col, row) => wireDotAt([col, row], ([c, r]) => dotAt(c, r));

function click(tool, behavior, hoverDot) {
  behavior.onPointerDown(tool, {x: hoverDot.x, y: hoverDot.y, hoverDot});
}

function armTrace(side = "bottom", width = "trace") {
  ToolState.traceSide = side;
  ToolState.traceWidth = width;
  const tool = {kind: "solder"};
  setActiveTool(tool);
  return tool;
}

function nextQuestion() {
  return new Promise(resolve => {
    const unsubscribe = subscribeEditor(() => {
      const question = openQuestion();
      if (!question) return;
      unsubscribe();
      resolve(question);
    });
  });
}

const reloaded = () => readProjectFile(JSON.parse(JSON.stringify(getSaveJson()))).project;

test("A PCB opens, draws traces, vias and settings as undoable steps, and keeps the views it can't show off", () => {
  const project = file({placedStandardComponents: [resistor("R1", [1, 1], [4, 1]), resistor("R2", [1, 5], [4, 5])]});
  const {id} = createStoredProject("PCB", JSON.stringify(project));
  assert.ok(openProject(id));
  assert.equal(LayoutState.active, "pcb", "the only build with parts opens");
  assert.equal(BoardState.isPcb, true);
  const saved = () => getSaveJson().pcb;
  const nets = () => computeNets(layoutProject(getSaveJson(), "pcb"));

  // A bottom trace with a bend between two holes, from R1's pin to R2's: the pins are one net.
  const bottom = armTrace();
  click(bottom, solderTool, dotAt(4, 1));
  click(bottom, solderTool, halfAt(4.5, 3));
  click(bottom, solderTool, dotAt(4, 5));
  const [wire] = saved().wires;
  assert.deepEqual(wire, {from: [4, 1], to: [4, 5], via: [[4.5, 3]], kind: "trace", widthMm: 0.4064, side: "bottom"});
  assert.deepEqual(nets().nets.find(net => net.pins.length === 2)?.pins.map(pin => `${pin.ref}.${pin.pin}`), ["R1.2", "R2.2"]);
  undo();
  assert.equal(saved().wires.length, 0);
  assert.equal(nets().nets.some(net => net.pins.length > 1), false);
  redo();
  assert.equal(saved().wires.length, 1);

  // A trace may end between holes, and the top trace goes on the top copper; a narrow one is the board's narrow width.
  const top = armTrace("top", "narrow");
  const preview = new SvgPainter();
  // The marker's label is sized by how big the board is shown, which takes a mapper without a canvas.
  Canvas.pointerMapper = {drawingPerCssPx: () => 1};
  try {
    solderTool.drawPreview(top, halfAt(7.5, 2), preview);
  } finally {
    Canvas.pointerMapper = undefined;
  }
  assert.match(preview.toSvg(600, 400), /Start Trace/);
  click(top, solderTool, halfAt(7.5, 2));
  click(top, solderTool, halfAt(9.5, 2));
  assert.equal(solderTool.finish(top), true);
  assert.deepEqual(saved().wires[1], {from: [7.5, 2], to: [9.5, 2], kind: "trace", widthMm: 0.254});
  // Clicking the same point twice ends a trace there, or cancels if there's no route yet.
  click(top, solderTool, halfAt(7.5, 6));
  click(top, solderTool, halfAt(7.5, 6));
  assert.equal(saved().wires.length, 2);
  click(top, solderTool, halfAt(7.5, 6));
  click(top, solderTool, halfAt(9.5, 6));
  click(top, solderTool, halfAt(9.5, 6));
  assert.deepEqual(saved().wires[2], trace([[7.5, 6], [9.5, 6]], {widthMm: 0.254}));
  assert.deepEqual(reloaded().pcb.wires, saved().wires);

  // A via at a place between holes, and again to take it out; one step each.
  viaTool.onPointerDown({kind: "via"}, {x: 0, y: 0, hoverDot: halfAt(6.5, 3)});
  assert.deepEqual(saved().board.vias, [[6.5, 3]]);
  viaTool.onPointerDown({kind: "via"}, {x: 0, y: 0, hoverDot: halfAt(6.5, 3)});
  assert.deepEqual(saved().board.vias, []);
  viaTool.onPointerDown({kind: "via"}, {x: 0, y: 0, hoverDot: dotAt(1, 1)});
  assert.deepEqual(saved().board.vias, [], "a pin's pad joins both sides already");
  viaTool.onPointerDown({kind: "via"}, {x: 0, y: 0, hoverDot: dotAt(6, 3)});
  assert.deepEqual(saved().board.vias, [[6, 3]]);
  undo();
  assert.deepEqual(saved().board.vias, []);

  // Plating, and the rules: one undoable step each, and a rule under 8 mil is refused.
  assert.equal(saved().board.plated, false);
  assert.equal(changePcbSetup({plated: true}), true);
  assert.equal(saved().board.plated, true);
  undo();
  assert.equal(saved().board.plated, false);
  assert.equal(setPcbRule("trace", 0.1), false);
  assert.equal(setPcbRule("trace", 0.5), true);
  assert.equal(saved().board.rules.trace, 0.5);
  undo();
  assert.equal(saved().board.rules.trace, 0.4064);

  // A PCB is turned over, shown in 3D (which takes the solder side's place), built step by step and filmed, but not simulated.
  setSolderSide(true);
  assert.equal(ViewState.solderSide, true);
  setBoard3d(true);
  setBuildMode(true);
  setSimulating(true);
  assert.deepEqual([ViewState.solderSide, ViewState.board3d, BuildState.on, SimulationState.on], [false, true, true, false]);
  assert.deepEqual(filmedLayouts(), ["pcb"]);
});

test("A half-grid via chains traces across sides, and trace handles stay on the board", () => {
  const project = file({
    board: pcbBoard({cols: 12, rows: 8, offBoardSpace: 2}),
    placedStandardComponents: [resistor("R1", [1, 1], [4, 1]), resistor("R2", [1, 5], [4, 5])],
  });
  assert.ok(openProject(createStoredProject("Trace handles", JSON.stringify(project)).id));
  switchLayout("pcb");
  const saved = () => getSaveJson().pcb;
  const via = {kind: "via"};
  click(via, viaTool, halfAt(4.5, 3));
  const tool = armTrace();
  click(tool, solderTool, halfAt(-0.5, 2)); // Cannot start off the board.
  click(tool, solderTool, dotAt(4, 1));
  click(tool, solderTool, halfAt(11.5, 3)); // Cannot bend off the board.
  click(tool, solderTool, halfAt(4.5, 3));
  ToolState.traceSide = "top";
  click(tool, solderTool, dotAt(4, 5));
  const original = [trace([[4, 1], [4.5, 3]], {side: "bottom"}), trace([[4.5, 3], [4, 5]])];
  assert.deepEqual(saved().wires, original);
  const nets = computeNets(layoutProject(getSaveJson(), "pcb"));
  assert.deepEqual(nets.nets.find(net => net.vias?.length)?.pins.map(pin => `${pin.ref}.${pin.pin}`), ["R1.2", "R2.2"]);

  setActiveTool({kind: "select"});
  startReshape({kind: "end", at: "end"}, dotAt(4, 5));
  assert.equal(reshapeTo(halfAt(3.5, 5.5)), true);
  assert.equal(reshapeTo(halfAt(11.5, 5)), false);
  finishReshape();
  const moved = [original[0], trace([[4.5, 3], [3.5, 5.5]])];
  assert.deepEqual(saved().wires, moved);
  startReshape({kind: "leg", index: 0}, halfAt(4.5, 4));
  assert.equal(reshapeTo(halfAt(11.5, 4)), false);
  assert.equal(reshapeTo(halfAt(5.5, 4)), true);
  finishReshape();
  const bent = [original[0], trace([[4.5, 3], [5.5, 4], [3.5, 5.5]])];
  assert.deepEqual(saved().wires, bent);
  assert.deepEqual(reloaded().pcb.wires, bent);
  undo();
  assert.deepEqual(saved().wires, moved);
  undo();
  assert.deepEqual(saved().wires, original);
  redo();
  redo();
  assert.deepEqual(saved().wires, bent);
});

test("Only the bottom trace tool connects to a bottom-only SMD pad until there's a via", () => {
  const project = file({placedStandardComponents: [
    resistor("R1", [1, 1], [4, 1]),
    {...resistor("R2", [4, 4], [5, 4]), definitionId: "resistor-1206"},
  ]});
  assert.ok(openProject(createStoredProject("Sided pads", JSON.stringify(project)).id));
  switchLayout("pcb");
  const pad = dotAt(4, 4);
  const saved = () => getSaveJson().pcb;
  const joinsPins = () => computeNets(layoutProject(getSaveJson(), "pcb")).nets.some(net => net.pins.length === 2);
  const top = armTrace("top");
  click(top, solderTool, dotAt(4, 1));
  const topPreview = new SvgPainter();
  solderTool.drawPreview(top, pad, topPreview);
  assert.doesNotMatch(topPreview.toSvg(600, 400), /<circle/);
  click(top, solderTool, pad);
  assert.deepEqual(saved().wires, [], "top click bends instead of chaining at the bottom pad");
  assert.equal(solderTool.finish(top), true);
  assert.equal(joinsPins(), false, "the top trace stops over the pad but does not connect to it");

  const via = {kind: "via"};
  click(via, viaTool, dotAt(4, 1));
  assert.deepEqual(saved().board.vias, [], "a through-hole pin already has both sides");
  click(via, viaTool, pad);
  assert.deepEqual(saved().board.vias, [[4, 4]], "the SMD pad alone did not join both sides");
  assert.equal(joinsPins(), true);
  undo();
  assert.equal(joinsPins(), false);

  const bottom = armTrace();
  click(bottom, solderTool, dotAt(4, 1));
  const bottomPreview = new SvgPainter();
  solderTool.drawPreview(bottom, pad, bottomPreview);
  assert.match(bottomPreview.toSvg(600, 400), /<circle/);
  click(bottom, solderTool, pad);
  assert.equal(saved().wires[1].side, "bottom");
  assert.equal(joinsPins(), true);
});

test("Clipboard refuses incompatible copper atomically across layouts and preserves a legal half-grid paste", async () => {
  const top = trace([[0.5, 2], [1.5, 3], [2.5, 2]]);
  const bottom = trace([[0.5, 4], [1.5, 5], [2.5, 4]], {side: "bottom"});
  const project = file({wires: [top, bottom], placedStandardComponents: [resistor("R1", [1, 1], [4, 1])]}, {
    wires: [{kind: "solder", from: [1, 1], to: [3, 1]}],
  });
  assert.ok(openProject(createStoredProject("Clipboard source", JSON.stringify(project)).id));
  switchLayout("pcb");
  SelectionState.select(PartState.parts, [LineState.lines[0]]);
  copySelection();
  switchLayout("board");
  async function refuses(message) {
    const before = getSaveJson();
    const asked = nextQuestion();
    pasteClipboard();
    assert.deepEqual(getSaveJson(), before);
    assert.match((await asked).message, message);
    answerQuestion("");
  }
  await refuses(/traces only go on a PCB/);
  SelectionState.select([], LineState.lines);
  copySelection();
  switchLayout("pcb");
  await refuses(/uses traces, not solder paths/);

  // A bottom trace still pastes on one layer, but a top trace from another build does not.
  SelectionState.select([], [LineState.lines[0]]);
  copySelection();
  const single = file({
    board: pcbBoard({cols: 12, rows: 8, layers: 1, offBoardSpace: 2}),
    wires: [],
  });
  assert.ok(openProject(createStoredProject("Clipboard destination", JSON.stringify(single)).id));
  switchLayout("pcb");
  await refuses(/no top copper/);
  assert.ok(openProject(createStoredProject("Bottom copper source", JSON.stringify(project)).id));
  switchLayout("pcb");
  SelectionState.select([], [LineState.lines[1]]);
  copySelection();
  assert.ok(openProject(createStoredProject("Single-sided destination", JSON.stringify(single)).id));
  switchLayout("pcb");
  DotState.hoverTarget = dotAt(-1, 1);
  await refuses(/fits on the board/); // The start would be at column -0.5.
  DotState.hoverTarget = dotAt(9, 2);
  await refuses(/fits on the board/); // The last point would be past the last pad, at column 11.5.

  DotState.hoverTarget = dotAt(4, 2);
  pasteClipboard();
  const pasted = trace([[4.5, 2], [5.5, 3], [6.5, 2]], {side: "bottom"});
  assert.deepEqual(getSaveJson().pcb.wires, [pasted]);
  assert.deepEqual(reloaded().pcb.wires, [pasted]);
  undo();
  assert.deepEqual(getSaveJson().pcb.wires, []);
  redo();
  assert.deepEqual(getSaveJson().pcb.wires, [pasted]);
});

test("Going single-sided drops only top traces from a mixed selection and restores exact wire order on Undo", async () => {
  const wires = [
    trace([[1, 2], [2, 2]]),
    trace([[1, 3], [2, 3]], {side: "bottom"}),
    trace([[1, 4], [2, 4]]),
    trace([[1, 5], [2, 5]], {side: "bottom"}),
  ];
  const project = file({
    board: pcbBoard({cols: 12, rows: 8, vias: [[5.5, 3]]}),
    wires,
    placedStandardComponents: [resistor("R1", [1, 1], [4, 1])],
  });
  assert.ok(openProject(createStoredProject("Layer ordering", JSON.stringify(project)).id));
  switchLayout("pcb");
  const [part] = PartState.parts;
  const [top, bottom, secondTop, secondBottom] = LineState.lines;
  SelectionState.select([part], [top, bottom, secondTop, secondBottom]);
  const asked = nextQuestion();
  const done = setPcbLayers(1);
  assert.match((await asked).message, /2 top traces and 1 via/);
  answerQuestion("");
  assert.equal(await done, true);
  const saved = () => getSaveJson().pcb;
  assert.equal(saved().board.layers, 1);
  assert.deepEqual(saved().board.vias, []);
  assert.deepEqual(saved().wires, [wires[1], wires[3]]);
  assert.deepEqual(SelectionState.parts, [part]);
  assert.deepEqual(SelectionState.lines, [bottom, secondBottom]);
  assert.deepEqual(reloaded().pcb.wires, [wires[1], wires[3]]);

  switchLayout("board");
  undo();
  assert.equal(LayoutState.active, "pcb");
  assert.equal(saved().board.layers, 2);
  assert.deepEqual(saved().board.vias, [[5.5, 3]]);
  assert.deepEqual(saved().wires, wires);
  SelectionState.select([part], LineState.lines);
  redo();
  assert.equal(saved().board.layers, 1);
  assert.deepEqual(saved().wires, [wires[1], wires[3]]);
  assert.deepEqual(SelectionState.parts, [part]);
  assert.deepEqual(SelectionState.lines, [bottom, secondBottom]);
});

test("A check the PCB has shows on the board as it's edited: a trace too close to another net's", () => {
  const project = file({placedStandardComponents: [resistor("R1", [1, 1], [4, 1]), resistor("R2", [1, 3], [4, 3])]});
  const {id} = createStoredProject("PCB checks", JSON.stringify(project));
  assert.ok(openProject(id));
  const errors = () => checkBoard(layoutProject(getSaveJson(), "pcb")).filter(problem => problem.kind === "trace-clearance");
  const tool = armTrace();
  function draw(from, to) {
    click(tool, solderTool, halfAt(...from));
    click(tool, solderTool, halfAt(...to));
    assert.equal(solderTool.finish(tool), true);
  }
  // 0.41 mm traces half a hole (1.27 mm) apart are clear: a gap of 0.86 mm.
  draw([4, 1], [9, 1]);
  draw([5, 1.5], [9, 1.5]);
  assert.equal(errors().length, 0);
  // A wider signal trace (the rule) puts two 1.1 mm traces the same half hole apart too close, and Undo takes them away.
  assert.equal(setPcbRule("trace", 1.1), true);
  draw([5, 5], [9, 5]);
  draw([5, 5.5], [9, 5.5]);
  assert.equal(errors().length, 1);
  assert.equal(errors()[0].side, "bottom");
  undo();
  undo();
  assert.equal(errors().length, 0);
});
