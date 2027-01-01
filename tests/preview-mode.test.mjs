import assert from "node:assert/strict";
import {after, test} from "node:test";
import {createServer} from "vite";

// Preview (src/features/project/project-mode.ts): that no way of changing a project does in it, that
// the save behind those gates refuses what gets past them, that changes from outside still come in,
// and that the mode is each project's own. The editor's real features run over a fake localStorage,
// with no board on a page.

const storage = new Map();
Object.defineProperty(globalThis, "localStorage", {configurable: true, value: {
  get length() {
    return storage.size;
  },
  key: index => [...storage.keys()][index] ?? null,
  getItem: key => storage.get(key) ?? null,
  setItem: (key, value) => storage.set(key, String(value)),
  removeItem: key => storage.delete(key),
}});
const listeners = new Map();
const listen = (type, listener) => listeners.set(type, listener);
globalThis.matchMedia = () => ({matches: false});
globalThis.window = {clearTimeout, setTimeout, addEventListener: listen};
globalThis.document = {addEventListener: listen, querySelector: () => null};
globalThis.requestAnimationFrame = () => 0;
globalThis.cancelAnimationFrame = () => undefined;
console.log = () => undefined;
// The autorouter says it has no worker here, and runs in the test instead.
console.error = () => undefined;

const vite = await createServer({
  configFile: false,
  define: {
    __PERFBOARD_SERVER_URL__: "\"\"", __PERFBOARD_PROJECTS_URL__: "\"\"", __PERFBOARD_AI_URL__: "\"\"", __PERFBOARD_BUILDS_URL__: "\"\"",
    __PERFBOARD_GOOGLE_CLIENT_ID__: "\"\"", __DEV_SERVER__: "false",
  },
  server: {middlewareMode: true, hmr: false, watch: {ignored: "**/*"}}, optimizeDeps: {disabled: true},
});
after(() => vite.close());
const load = name => vite.ssrLoadModule(`/src/${name}.ts`);
const current = await load("features/project/current-project");
const {setProjectMode} = await load("features/project/project-mode");
const store = await load("features/project/project-store");
const {getSaveJson} = await load("features/project/save-project");
const {isReadOnly} = await load("features/read-only");
const {SelectionState} = await load("state/SelectionState");
const {PartState} = await load("state/PartState");
const {LineState} = await load("state/LineState");
const {DotState} = await load("state/DotState");
const {DescriptionState} = await load("state/DescriptionState");
const {ProjectState} = await load("state/ProjectState");
const {ToolState} = await load("state/ToolState");
const {emptySchematic} = await load("project-file/schematic/schematic-file");

// --- The project every case starts from

const resistor = (ref, col, extra = {}) => ({ref, instanceId: `id-${ref}`, definitionId: "resistor", from: [col, 1], to: [col, 4], ...extra});
const empty = {pads: [], wires: [], placedIcs: [], placedStandardComponents: [], placedAdvancedComponents: [], customIcs: []};
const fixture = (extra = {}) => ({
  version: 4,
  ...empty,
  board: {type: "perfboard", cols: 30, rows: 24},
  pads: [{at: [20, 20], note: "5V"}],
  // One with a bend, and one passing over R2's first lead without joining it.
  wires: [{from: [12, 8], to: [16, 10], via: [[16, 8]]}, {from: [2, 1], to: [6, 1]}],
  placedIcs: [{ref: "U1", instanceId: "nano-1", name: "Arduino Nano", widthPin: 7, heightPin: 15, rotation: 0, pinDescription: {}, at: [18, 2]}],
  placedStandardComponents: [resistor("R1", 1), resistor("R2", 4), {ref: "D1", instanceId: "id-D1", definitionId: "led", from: [8, 1], to: [8, 3]}],
  placedAdvancedComponents: [{ref: "J1", instanceId: "id-J1", definitionId: "header-pins", at: [10, 14], rotation: 0, rows: 1, cols: 4}],
  description: "A blinker",
  requirements: {validate: true, components: ["R1", "R2"].map(ref => ({id: `id-${ref}`, ref, name: "Resistor", pins: [{pin: 1}, {pin: 2}]})), nets: [{id: "n1", name: "A", pins: [{componentId: "id-R1", pin: 1}, {componentId: "id-R2", pin: 1}]}], unused: []},
  ...extra,
});

const part = ref => PartState.parts.find(p => p.ref === ref);
const dotAt = (col, row) => DotState.dots.find(dot => dot.x === col * 50 + 25 && dot.y === row * 50 + 25);
const pick = (...refs) => () => SelectionState.select(refs.map(part), []);
const pickWire = index => () => SelectionState.select([], [LineState.lines[index]]);
const pickHole = (col, row) => () => {
  SelectionState.current = {kind: "dot", dot: dotAt(col, row)};
};

// Opens a new project of `file` in Edit.
function open(file = fixture()) {
  SelectionState.clear();
  const {id} = store.createStoredProject(`Case ${storage.size}`, JSON.stringify(file));
  assert.equal(current.openProject(id), true);
  return id;
}

const state = () => JSON.stringify(getSaveJson());

// --- Every way in

// `run` must change the project in Edit (or the case proves nothing) and not in Preview. `before`
// happens while it's still in Edit.
const cases = [
  ["delete a part", "delete-selection", (m) => m.deleteSelection(), {select: pick("R1")}],
  ["delete several", "delete-selection", (m) => m.deleteItems([part("R1"), part("R2")], []), {}],
  ["delete a hole's note", "delete-selection", (m) => m.deleteSelection(), {select: pickHole(20, 20)}],
  ["nudge", "nudge-selection", (m) => m.nudgeSelection(0, 1), {select: pick("R1")}],
  ["rotate", "rotate-part", (m) => m.rotateSelectedPart(), {select: pick("R1")}],
  ["turn round", "part-polarity", (m) => m.turnSelectedPartRound(), {select: pick("D1")}],
  ["cut", "clipboard", (m) => m.cutSelection(), {select: pick("R1")}],
  ["duplicate", "clipboard", (m) => m.duplicateSelection(), {select: pick("R1")}],
  ["paste", "clipboard", (m) => m.pasteClipboard(), {load: "clipboard", before: (m) => {
    pick("R1")();
    m.copySelection();
  }}],
  ["place a part", "placed-parts", async (m) => {
    const {partFromEntry} = await load("features/project/board-entries");
    const {ref, instanceId, ...entry} = resistor("R9", 14);
    m.placePart(partFromEntry({kind: "standard-component", entry: {...entry, ref: ""}}, ([c, r]) => dotAt(c, r)));
  }, {}],
  ["remove a part", "placed-parts", (m) => m.removePart(part("R1")), {}],
  ["draw a wire", "tools/wire-tool", (m) => m.placeWire(dotAt(2, 20), dotAt(6, 20)), {}],
  ["straighten a wire", "wire-reshape", (m) => m.straightenWire(LineState.lines[0]), {}],
  ["connect to a wire", "connect-wire", (m) => m.connectWiresAt(dotAt(4, 1)), {}],
  ["thicker wire", "wire", (m) => m.setWireWidth(9), {select: pickWire(0)}],
  ["move a wire to the solder side", "wire", (m) => m.moveSelectedWireToSide("bottom"), {select: pickWire(0)}],
  ["remove a note", "dot-notes", (m) => m.removeNoteFromSelectedHole(), {select: pickHole(20, 20)}],
  ["move a note", "dot-notes", (m) => {
    DotState.hoverTarget = dotAt(22, 20);
    m.moveNoteToHoveredHole();
  }, {select: pickHole(20, 20)}],
  ["change the length", "lead-length", (m) => m.finishLeadLength(part("R1"), false, dotAt(1, 6)), {}],
  ["description", "project-description", (m) => m.setDescription("Changed"), {}],
  ["hole names", "hole-names", (m) => m.setHoleNames({letters: "columns"}), {}],
  ["board type", "board-type", (m) => m.switchBoard({type: "stripboard"}), {}],
  ["board size", "project/resize-grid", (m) => m.resizeBoard(40, 30), {}],
  ["breadboard size", "breadboard", async (m) => {
    // Switching builds is looking; giving one a size is editing.
    (await load("features/layouts")).switchLayout("breadboard");
    await m.setBreadboardSize("full");
  }, {}],
  ["PCB rule", "pcb", async (m) => {
    (await load("features/layouts")).switchLayout("pcb");
    m.setPcbRule("trace", 0.6);
  }, {}],
  ["build order", "build-plan", (m) => m.setBuildPlan({steps: [{title: "Mine", items: []}]}), {}],
  ["delete a required net", "required-nets", (m) => m.deleteRequiredNet("n1"), {}],
  ["stop checking requirements", "required-nets", (m) => m.setRequirementsChecking(false), {}],
  ["replace requirements", "required-nets", (m) => m.requireCurrentWiring(), {}],
  ["program", "programs", (m) => m.setProgram("nano-1", {code: "void setup() {}\n"}), {}],
  ["LED colour", "standard-components/standard-component-actions", (m) => m.setSelectedLedColor("green"), {select: pick("D1")}],
  ["pin names", "part-pin-names", (m) => m.setPartPinNames(part("J1"), ["VCC", "GND", "SDA", "SCL"]), {}],
  ["schematic", "schematic/schematic-document", (m) => m.changeSchematic(emptySchematic(), []), {}],
  ["autoroute", "autoroute", (m) => m.routeRequiredNets(), {}],
  ["undo", "project/undo-redo", (m) => m.undo(), {load: "project-description", before: (m) => m.setDescription("Before")}],
  ["redo", "project/undo-redo", (m) => m.redo(), {load: "project-description", before: async (m) => {
    m.setDescription("Before");
    (await load("features/project/undo-redo")).undo();
  }}],
];

for (const [name, module, run, {select, before, load: uses}] of cases) {
  test(`in Preview nothing changes: ${name}`, async () => {
    const feature = await load(`features/${module}`);
    const attempt = async preview => {
      const id = open();
      await before?.(uses ? await load(`features/${uses}`) : feature);
      current.saveNow();
      if (preview) setProjectMode("preview");
      assert.equal(isReadOnly(), preview);
      select?.();
      const was = state(), stored = store.readStoredProjectFile(id);
      await run(feature);
      current.saveNow();
      return {id, was, stored, now: state()};
    };
    const edited = await attempt(false);
    assert.notEqual(edited.now, edited.was, "the case changes nothing even in Edit");
    const previewed = await attempt(true);
    assert.equal(previewed.now, previewed.was);
    assert.equal(ToolState.active.kind, "select");
    assert.equal(store.readStoredProjectFile(previewed.id), previewed.stored);
  });
}

// The writes nobody asks for: the schematic's and the other builds' parts kept in step.
test("in Preview an out-of-step file stays as it is", async () => {
  const {syncWithBoard} = await load("features/schematic/schematic-document");
  const {syncHeldParts} = await load("features/layouts");
  const {boardSnapshot} = await load("features/project/save-project");
  const schematic = {...emptySchematic(), symbols: [{id: "id-R1", ref: "R7", part: {kind: "standard-component", definitionId: "resistor"}, at: [4, 4], rotation: 0}]};
  const breadboard = {...empty, board: {type: "breadboard", size: "half", cols: 30, rows: 18}, placedStandardComponents: [
    {ref: "R1", instanceId: "id-R1", definitionId: "resistor", from: [2, 4], to: [6, 4]},
  ]};
  delete breadboard.customIcs;
  for (const preview of [false, true]) {
    open(fixture({schematic, breadboard}));
    if (preview) setProjectMode("preview");
    // Loading in Edit has synced nothing yet: no board is on a page to redraw it.
    const was = state();
    syncWithBoard(boardSnapshot());
    const synced = state() !== was;
    // A value this build has that the other one's twin doesn't yet.
    part("R1").value = "1kΩ";
    const held = state();
    syncHeldParts();
    assert.deepEqual([synced, state() !== held], preview ? [false, false] : [true, true]);
  }
});

test("the project can't be renamed in Preview", () => {
  const id = open();
  const {name} = store.getStoredProject(id);
  setProjectMode("preview");
  current.renameProject(id, "Other");
  assert.equal(store.getStoredProject(id).name, name);
});

test("switching to Preview saves what's pending first, and puts the tool down", () => {
  const id = open();
  ToolState.active = {kind: "eraser"};
  DescriptionState.current = "Just typed";
  setProjectMode("preview");
  assert.equal(JSON.parse(store.readStoredProjectFile(id)).description, "Just typed");
  assert.equal(ToolState.active.kind, "select");
});

test("undo history survives Preview and back", async () => {
  const {setDescription} = await load("features/project-description");
  const {undo} = await load("features/project/undo-redo");
  open();
  setDescription("Edited");
  setProjectMode("preview");
  setProjectMode("edit");
  undo();
  assert.equal(DescriptionState.current, "A blinker");
});

// --- The backstop

function warnings(run) {
  const said = [];
  const warn = console.warn;
  console.warn = message => said.push(message);
  try {
    run();
  } finally {
    console.warn = warn;
  }
  return said;
}

test("the save in Preview refuses a change that got past the gates and puts the project back", () => {
  const id = open();
  const stored = store.readStoredProjectFile(id);
  setProjectMode("preview");
  DescriptionState.current = "Slipped through";
  const said = warnings(() => current.saveNow());
  assert.equal(said.length, 1);
  assert.match(said[0], /description/);
  assert.equal(store.readStoredProjectFile(id), stored);
  assert.equal(DescriptionState.current, "A blinker");
});

test("a change made again as the project loads doesn't go round and round", () => {
  const id = open();
  const stored = store.readStoredProjectFile(id);
  let loads = 0;
  let stubborn = true;
  // Called each time the project is put back.
  current.onProjectChange(() => {
    if (!stubborn || ProjectState.current?.id !== id) return;
    loads++;
    queueMicrotask(() => {
      DescriptionState.current = "Again";
    });
  });
  setProjectMode("preview");
  return new Promise(done => {
    DescriptionState.current = "Once";
    warnings(() => current.saveNow());
    setTimeout(() => {
      warnings(() => {
        current.saveNow();
        current.saveNow();
      });
      stubborn = false;
      assert.equal(loads, 1);
      assert.equal(store.readStoredProjectFile(id), stored);
      // Nor is it saved once the project is in Edit again.
      setProjectMode("edit");
      current.saveNow();
      assert.equal(store.readStoredProjectFile(id), stored);
      done();
    });
  });
});

test("this browser's catalog of chips differing is not a change", () => {
  const stale = fixture({customIcs: [{name: "Gone", widthPin: 4, heightPin: 4, pinDescription: {}}]});
  const id = open(stale);
  setProjectMode("preview");
  const stored = store.readStoredProjectFile(id);
  assert.deepEqual(warnings(() => current.saveNow()), []);
  assert.equal(store.readStoredProjectFile(id), stored);
});

// --- From outside, and each project's own mode

test("another tab's save and a sync's still come in", () => {
  current.startProjects();
  const id = open();
  setProjectMode("preview");
  const write = description => {
    const json = JSON.stringify({...JSON.parse(store.readStoredProjectFile(id)), description});
    store.writeStoredProjectFile(id, json, "x");
    return json;
  };
  const newValue = write("From another tab");
  listeners.get("storage")({storageArea: localStorage, key: store.storedProjectFileKey(id), newValue});
  assert.equal(DescriptionState.current, "From another tab");
  // What the server and account syncs do after writing the project.
  write("From the server");
  current.reloadOpenProject();
  assert.equal(DescriptionState.current, "From the server");
  assert.equal(isReadOnly(), true);
});

test("the mode is each project's own, copies start in Edit, and deleting takes it along", () => {
  const first = open();
  setProjectMode("preview");
  assert.equal(store.readProjectMode(first), "preview");
  assert.equal(JSON.stringify(JSON.parse(store.readStoredProjectFile(first))).includes("preview"), false);
  current.duplicateProject(first);
  const copy = store.listStoredProjects().find(p => p.name === `${store.getStoredProject(first).name} copy`).id;
  const second = open();
  assert.equal(isReadOnly(), false);
  current.openProject(first);
  assert.equal(isReadOnly(), true);
  current.openProject(copy);
  assert.equal(isReadOnly(), false);
  current.openProject(second);
  current.deleteProject(first);
  assert.equal(storage.has(`project-mode:${first}`), false);
});
