import assert from "node:assert/strict";
import {after, test} from "node:test";
import {createServer} from "vite";

// The editor's own state, without a canvas: a file whose own board is a PCB, resizing copper, and vias that
// travel with the traces they lie on.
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
const {gridToPx} = await load("project-file/grid");
const {pcbBoard} = await load("project-file/pcb/pcb-board");
const {readProjectFile} = await load("project-file/read-project-file");
const {resizedPlaces} = await load("project-file/off-board");
const {createStoredProject} = await load("features/project/project-store");
const {openProject} = await load("features/project/current-project");
const {getSaveJson} = await load("features/project/save-project");
const {undo, redo} = await load("features/project/undo-redo");
const {resizeBoard} = await load("features/project/resize-grid");
const {pcbHasCopper, pcbProject} = await load("features/project/pcb-build");
const {beginDrag, updateDrag, endDrag} = await load("features/component-drag");
const {nudgeSelection} = await load("features/nudge-selection");
const {copySelection, pasteClipboard, duplicateSelection} = await load("features/clipboard");
const {answerQuestion, openQuestion} = await load("features/ask-dialog");
const {subscribeEditor} = await load("features/editor-events");
const {BoardState} = await load("state/BoardState");
const {BuildState} = await load("state/BuildState");
const {Canvas} = await load("state/Canvas");
const {DotState} = await load("state/DotState");
const {LayoutState} = await load("state/LayoutState");
const {LineState} = await load("state/LineState");
const {SelectionState} = await load("state/SelectionState");
const {ToolState} = await load("state/ToolState");

const resistor = (ref, from, to) => ({ref, definitionId: "resistor", from, to});
const trace = (points, extra = {}) => ({
  kind: "trace", widthMm: 0.4064, from: points[0], to: points[points.length - 1], ...(points.length > 2 ? {via: points.slice(1, -1)} : {}), ...extra,
});
const empty = {pads: [], wires: [], placedIcs: [], placedStandardComponents: [], placedAdvancedComponents: []};
const file = (pcb = {}, own = {}) => ({
  version: 22, board: {type: "perfboard", cols: 12, rows: 8}, ...empty, customIcs: [],
  pcb: {board: pcbBoard({cols: 12, rows: 8}), ...empty, ...pcb},
  ...own,
});
const reloaded = () => readProjectFile(JSON.parse(JSON.stringify(getSaveJson()))).project;
const open = (name, project) => assert.ok(openProject(createStoredProject(name, JSON.stringify(project)).id));
const dotAt = (col, row) => DotState.dots.find(dot => dot.x === gridToPx(col) && dot.y === gridToPx(row));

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

// ---- A file whose own board is a PCB ----

test("A file whose own board is a PCB opens as the project's PCB build, with etching and fabrication on offer, and saves back as project + pcb", () => {
  const plan = {steps: [{items: [{etch: true}]}]};
  const own = {
    version: 22, board: pcbBoard({cols: 12, rows: 8, vias: [[3, 3]]}), pads: [],
    wires: [trace([[1, 1], [3, 3]], {side: "bottom"})],
    placedIcs: [], placedStandardComponents: [resistor("R1", [1, 1], [4, 1])], placedAdvancedComponents: [], customIcs: [],
    build: plan,
  };
  assert.equal(readProjectFile(JSON.parse(JSON.stringify(own))).project.board.type, "pcb", "the file is valid as it is");
  open("PCB file", own);

  assert.equal(LayoutState.active, "pcb");
  assert.equal(BoardState.isPcb, true);
  assert.deepEqual(BuildState.plans.get("pcb"), plan);
  assert.equal(BuildState.plans.has("board"), false);
  assert.equal(pcbHasCopper(), true);

  const saved = getSaveJson();
  assert.deepEqual(saved.board, {type: "perfboard", cols: 12, rows: 8, appearance: saved.board.appearance}, "a blank perfboard of the same size");
  assert.equal(saved.wires.length + saved.placedStandardComponents.length, 0);
  assert.equal(saved.build, undefined);
  assert.equal(saved.pcb.board.type, "pcb");
  assert.deepEqual(saved.pcb.board.vias, [[3, 3]]);
  assert.deepEqual(saved.pcb.wires, own.wires);
  assert.equal(saved.pcb.placedStandardComponents.length, 1);
  assert.deepEqual(saved.pcb.build, plan);
  assert.equal(pcbProject(saved).board.type, "pcb");
  assert.deepEqual(reloaded().pcb.wires, own.wires);
  assert.equal(reloaded().board.type, "perfboard");
});

// ---- Resizing never changes a copper route ----

test("A trace or solder path that loses a bend is dropped on resizing, never straightened", () => {
  const {project} = readProjectFile({
    version: 21, board: {type: "perfboard", cols: 12, rows: 8},
    wires: [{kind: "solder", from: [1, 1], via: [[11, 1]], to: [3, 5]}, {from: [1, 3], via: [[11, 3]], to: [3, 6]}],
  });
  const places = resizedPlaces(project, 11, 8, 0);
  assert.equal(places.wires[0], undefined, "a solder path joins what it covers");
  assert.deepEqual(places.wires[1], [[1, 3], [3, 6]], "a jumper still loses just its bend");

  const pcb = readProjectFile(file({board: pcbBoard({cols: 14, rows: 8}), wires: [trace([[2, 2], [12.5, 2], [12.5, 5], [2, 5]])]})).project;
  assert.deepEqual(resizedPlaces(pcb.pcb, 12, 8, 0).wires, [undefined]);
});

test("Shrinking a PCB asks about the traces and vias it would lose, and Undo brings them back", async () => {
  const long = trace([[2, 2], [12.5, 2], [12.5, 5], [2, 5]]);
  const kept = trace([[1, 7], [4, 7]]);
  open("Shrinking PCB", file({board: pcbBoard({cols: 14, rows: 8, vias: [[13, 1], [3, 3]]}), wires: [long, kept]}));
  assert.equal(LayoutState.active, "pcb");
  const saved = () => getSaveJson().pcb;

  let asked = nextQuestion();
  let done = resizeBoard(12, 8);
  let question = await asked;
  assert.match(question.message, /1 wire and 1 via that no longer fit/);
  answerQuestion(null);
  assert.equal(await done, false);
  assert.deepEqual(saved().wires, [long, kept]);
  assert.equal(saved().board.cols, 14);

  asked = nextQuestion();
  done = resizeBoard(12, 8);
  await asked;
  answerQuestion("");
  assert.equal(await done, true);
  assert.equal(saved().board.cols, 12);
  assert.deepEqual(saved().wires, [kept], "the long route is gone, not straightened to [2,2] → [2,5]");
  assert.deepEqual(saved().board.vias, [[3, 3]]);

  undo();
  assert.equal(saved().board.cols, 14);
  assert.deepEqual(saved().wires, [long, kept]);
  assert.deepEqual(saved().board.vias, [[13, 1], [3, 3]]);

  // Nothing to lose, nothing asked.
  done = resizeBoard(14, 9);
  assert.equal(openQuestion(), undefined);
  assert.equal(await done, true);
  assert.equal(saved().board.rows, 9);
});

// ---- Vias travel with their traces ----

const A = trace([[2, 2], [3.5, 3], [5, 2]], {side: "bottom"});
const B = trace([[5, 2], [5, 5]]);
const viaSet = () => getSaveJson().pcb.board.vias;
const routes = () => getSaveJson().pcb.wires;

function openTwoSidedRoute() {
  open("Vias", file({board: pcbBoard({cols: 12, rows: 8, vias: [[3.5, 3], [5, 2], [9, 6]]}), wires: [A, B]}));
  assert.equal(LayoutState.active, "pcb");
  ToolState.active = {kind: "select"};
  SelectionState.select([], [...LineState.lines]);
}

test("Dragging and nudging traces takes the vias on them along, in one undoable step; others stay", () => {
  openTwoSidedRoute();
  const vias = [[3.5, 3], [5, 2], [9, 6]];
  const wires = [A, B];
  Canvas.c = {style: {}};
  try {
    beginDrag([], [...LineState.lines], gridToPx(2), gridToPx(2));
    assert.equal(updateDrag(gridToPx(3), gridToPx(2)), true);
    assert.equal(updateDrag(gridToPx(4), gridToPx(3)), true);
    endDrag();
  } finally {
    Canvas.c = undefined;
  }
  const dragged = [[5.5, 4], [7, 3], [9, 6]];
  assert.deepEqual(viaSet(), dragged);
  assert.equal(routes()[0].from[0], 4);
  // Every via that moved is still on its trace: the two sides stay joined.
  undo();
  assert.deepEqual(viaSet(), vias, "one Undo puts the copper and its vias back");
  assert.deepEqual(routes(), wires);
  redo();
  assert.deepEqual(viaSet(), dragged);

  // An arrow key is the same step; a step that would take copper off the board is refused whole.
  SelectionState.select([], [...LineState.lines]);
  nudgeSelection(-1, 0);
  assert.deepEqual(viaSet(), [[4.5, 4], [6, 3], [9, 6]]);
  const before = JSON.stringify(getSaveJson());
  nudgeSelection(20, 0);
  assert.equal(JSON.stringify(getSaveJson()), before);
  undo();
  assert.deepEqual(viaSet(), dragged);
  undo();
  assert.deepEqual(viaSet(), vias);
});

test("Copying, pasting and duplicating traces bring the vias on them, in the same step as the traces", () => {
  openTwoSidedRoute();
  const vias = [[3.5, 3], [5, 2], [9, 6]];
  copySelection();
  DotState.hoverTarget = dotAt(6, 3);
  pasteClipboard();
  assert.equal(routes().length, 4);
  assert.deepEqual(viaSet(), [...vias, [7.5, 4], [9, 3]]);
  undo();
  assert.equal(routes().length, 2);
  assert.deepEqual(viaSet(), vias, "one Undo takes the traces and their vias");
  redo();
  assert.deepEqual(viaSet(), [...vias, [7.5, 4], [9, 3]]);
  undo();

  SelectionState.select([], [...LineState.lines]);
  duplicateSelection();
  assert.equal(routes().length, 4);
  assert.equal(viaSet().length, 5);
  const onCopper = new Set(routes().flatMap(wire => [wire.from, ...(wire.via ?? []), wire.to].map(at => at.join())));
  assert.ok(viaSet().filter(via => via.join() !== "9,6").every(via => onCopper.has(via.join())), "every via but the stray one, the copy's too, lies on a trace");
  undo();
  assert.deepEqual(viaSet(), vias);
  assert.equal(routes().length, 2);
});
