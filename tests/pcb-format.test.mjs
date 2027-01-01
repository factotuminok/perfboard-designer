import assert from "node:assert/strict";
import {after, test} from "node:test";
import {ESLint} from "eslint";
import {createServer} from "vite";

const vite = await createServer({configFile: false, server: {middlewareMode: true, hmr: false, watch: {ignored: "**/*"}}, optimizeDeps: {disabled: true}});
after(() => vite.close());
const load = name => vite.ssrLoadModule(`/src/project-file/${name}.ts`);
const {fileVersionFor, PROJECT_FILE_VERSION, projectIcEntries} = await load("project-file");
const {readProjectFile} = await load("read-project-file");
const {editorLayout, initialLayout, emptyPcb, hasLayout, keepsLayout, LAYOUT_KINDS, layoutInEditor, layoutEntries, layoutNameFor, layoutProject, layoutsOf, projectParts, withLayout} = await load("layouts");
const {isBreadboardBoard, isDrilledBoard, isPcbBoard, isSolderedBoard} = await load("board-kinds");
const {mmToMil, milToMm, MIN_CLEARANCE_MM, MIN_TRACE_MM, PCB_DEFAULTS, readPcbRules, readTraceWidth} = await load("pcb/rules");
const {isNewPcb, pcbBoard} = await load("pcb/pcb-board");
const {isTrace, solderPathHoles} = await load("wire-path");
const {mountingHoles} = await load("mounting-holes");
const {boardSizeMm} = await load("board-size");
const {holeName} = await load("hole-names");
const {asPanels} = await load("edit-panels");
const {panelCuts} = await load("panels");
const {hasHole, boardHoles} = await load("board-holes");
const {boardAppearance, readAppearance} = await load("board-appearance");
const {NEW_WIRE_WIDTH} = await load("wire-gauge");
const {resizedPlaces} = await load("off-board");
const {copperOnBoard} = await load("pcb/pcb-board");
const {pcbCopper} = await load("pcb/pcb-copper");

const blank = extra => ({
  version: 3, board: {type: "perfboard", cols: 12, rows: 8}, pads: [], wires: [], placedIcs: [], placedStandardComponents: [], placedAdvancedComponents: [],
  customIcs: [], ...extra,
});
const pcbLayout = ({board, ...rest} = {}) => ({
  board: {type: "pcb", cols: 12, rows: 8, layers: 2, plated: false, rules: {}, vias: [], ...board},
  pads: [], wires: [], placedIcs: [], placedStandardComponents: [], placedAdvancedComponents: [], ...rest,
});
const trace = (from, to, extra) => ({kind: "trace", widthMm: 0.4064, from, to, ...extra});
// Reads a project with this PCB, and gives the PCB as read.
const readPcb = layout => readProjectFile(blank({pcb: layout}));
const pcbOf = layout => readPcb(layout).project.pcb;
// Round-trips through JSON as a file is.
const again = project => readProjectFile(JSON.parse(JSON.stringify(project))).project;

// ---- Version ----

test("The file format is version 22, and a PCB as a file's own board is what makes a file 22", () => {
  assert.equal(PROJECT_FILE_VERSION, 22);
  const project = readPcb(pcbLayout({board: {layers: 1}}, {wires: []})).project;
  const file = layoutProject(project, "pcb");
  assert.equal(file.board.type, "pcb");
  assert.equal(fileVersionFor(file), 22);
  assert.equal(file.version, 22);
  assert.equal(layoutProject(again(file), "pcb").version, 22);
});

test("A project holding a pcb keeps the version its other contents need, half steps in the PCB's wires or not", () => {
  const plain = blank();
  const traces = pcbLayout({wires: [trace([1, 1], [4.5, 1], {via: [[2.5, 1.5]], side: "bottom"})], board: {vias: [[3.5, 2]]}});
  const holding = blank({pcb: traces});
  assert.equal(fileVersionFor(holding), fileVersionFor(plain));
  assert.equal(fileVersionFor(holding), 3);
  // Read, and with a feature that does raise it (a solder path: 5), the PCB changes nothing.
  const read = readProjectFile(holding).project;
  assert.equal(read.version, 3);
  assert.ok(read.pcb);
  const solder = {wires: [{from: [1, 1], to: [3, 1], kind: "solder"}]};
  assert.equal(fileVersionFor(blank({...solder, pcb: traces})), fileVersionFor(blank(solder)));
  assert.equal(fileVersionFor(blank({...solder, pcb: traces})), 5);
  // And a half step in a jumper on the board or the breadboard still makes 21, beside it.
  assert.equal(fileVersionFor(blank({wires: [{from: [1, 1], to: [3, 1], via: [[2, 1.5]]}], pcb: traces})), 21);
});

// ---- Older readers ----

test("An older reader skips `pcb`: unknown top-level keys are tolerated, and pcb is the only one a PCB adds", () => {
  const without = blank({wires: [{from: [1, 1], to: [3, 1]}], pads: [{at: [2, 2], note: "GND"}]});
  const layout = pcbLayout({wires: [trace([1, 2], [3, 2])]});
  const withBoth = {...without, pcb: layout, somethingNewer: {at: [1, 1]}};
  const reading = readProjectFile(withBoth);
  const rest = {...reading.project};
  assert.ok(rest.pcb);
  delete rest.pcb;
  const baseline = readProjectFile(without);
  assert.deepEqual(rest, baseline.project);
  assert.equal("somethingNewer" in reading.project, false);
  assert.equal(reading.skipped, 0);
  // `pcb` is the only top-level key that the PCB adds to what reading gives.
  assert.deepEqual(Object.keys(reading.project).filter(key => !(key in baseline.project)), ["pcb"]);
});

// ---- Layout file ----

test("A layout's file with a PCB for its board and version 22 reads as a PCB; a full project's own board of that type reads as a perfboard", () => {
  const project = readPcb(pcbLayout({board: {layers: 1, plated: true}, wires: [trace([1, 1], [3, 1], {side: "bottom"})]})).project;
  const file = JSON.parse(JSON.stringify(layoutProject(project, "pcb")));
  const read = readProjectFile(file);
  assert.equal(read.project.board.type, "pcb");
  assert.equal(read.project.board.layers, 1);
  assert.equal(read.project.board.plated, true);
  assert.equal(read.project.wires.length, 1);
  assert.equal(read.project.wires[0].kind, "trace");
  assert.equal(read.project.version, 22);
  assert.equal(read.skipped, 0);
  // A project's own board is a perfboard or a stripboard: one that says "pcb" in a file before version 22 isn't a PCB, and none of its PCB fields are kept.
  const own = readProjectFile({...file, version: 21, wires: [trace([1, 1], [3, 1]), {from: [2, 2], to: [4, 2]}]});
  assert.equal(own.project.board.type, "perfboard");
  for (const field of ["layers", "rules", "plated", "vias"]) assert.equal(field in own.project.board, false, field);
  assert.deepEqual(own.project.wires.map(wire => wire.kind), [undefined], "and a trace on it is no wire it has");
  assert.equal(own.skipped, 1);
  assert.equal(own.project.version, 3);
  // A layout's file read is the same as reading the project's and taking its layout.
  assert.deepEqual(read.project.board, layoutEntries(project, "pcb").board);
  assert.deepEqual(read.project.wires, layoutEntries(project, "pcb").wires);
});

test("A PCB layout is a build like the others: its name, its empty layout and when it is kept", () => {
  assert.deepEqual([...LAYOUT_KINDS], ["board", "breadboard", "pcb"]);
  assert.equal(layoutNameFor("pcb", {type: "perfboard"}), "PCB");
  // The editor has no way to it yet, so it offers it nowhere; the others it does.
  assert.deepEqual(LAYOUT_KINDS.map(layoutInEditor), [true, true, false]);
  const project = blank();
  assert.equal(hasLayout(project, "pcb"), false);
  assert.deepEqual(layoutEntries(project, "pcb"), emptyPcb());
  assert.equal(isNewPcb(emptyPcb().board), true);
  assert.equal(keepsLayout("pcb", emptyPcb()), false);
  assert.equal(keepsLayout("pcb", emptyPcb({layers: 1})), true);
  assert.equal(keepsLayout("pcb", emptyPcb({plated: true})), true);
  assert.equal(keepsLayout("pcb", emptyPcb({rules: {clearance: 0.3}})), true);
  assert.equal(keepsLayout("pcb", emptyPcb({cols: 10})), true);
  assert.equal(keepsLayout("pcb", emptyPcb({vias: [[1, 1]]})), true);
  assert.equal(keepsLayout("pcb", {...emptyPcb(), wires: [trace([1, 1], [3, 1])]}), true);
  // A board of another type is never a PCB's layout.
  assert.throws(() => withLayout(project, "pcb", {...emptyPcb(), board: project.board}), /must be on a pcb/);
  const held = withLayout(project, "pcb", {...emptyPcb(), wires: [trace([1, 1], [3, 1])]});
  assert.equal(layoutsOf(held).length, 2);
  assert.equal(held.version, fileVersionFor(project));
});

// ---- Rules ----

test("Rules under 8 mil read as 8 mil; out of range or not a number read as the defaults; valid ones round-trip in mm", () => {
  const seven = milToMm(7);
  assert.equal(seven, 0.1778);
  const clamped = readPcbRules({trace: seven, narrowTrace: seven, clearance: seven, padDiameter: 1.7, drill: 0.9});
  assert.equal(clamped.trace, 0.2032);
  assert.equal(clamped.narrowTrace, 0.2032);
  assert.equal(clamped.clearance, 0.2032);
  assert.equal(clamped.trace, MIN_TRACE_MM);
  assert.equal(clamped.clearance, MIN_CLEARANCE_MM);
  assert.equal(mmToMil(clamped.clearance), 8);
  assert.equal(pcbOf(pcbLayout({board: {rules: {trace: seven, clearance: seven}}})).board.rules.trace, 0.2032);
  assert.equal(pcbOf(pcbLayout({board: {rules: {trace: seven, clearance: seven}}})).board.rules.clearance, 0.2032);

  for (const bad of ["0.4", null, NaN, Infinity, -1, 0, 1e9, {}, [], true]) {
    const rules = readPcbRules({trace: bad, narrowTrace: bad, clearance: bad, padDiameter: bad, drill: bad});
    assert.deepEqual(rules, PCB_DEFAULTS, `${JSON.stringify(bad)} is no rule`);
  }
  assert.deepEqual(readPcbRules(undefined), PCB_DEFAULTS);
  assert.deepEqual(readPcbRules("rules"), PCB_DEFAULTS);
  // One bad rule costs only itself.
  assert.deepEqual(readPcbRules({trace: 0.5, clearance: "x"}), {...PCB_DEFAULTS, trace: 0.5});
  // A drill that leaves no copper round it is the default.
  assert.equal(readPcbRules({padDiameter: 1, drill: 1.2}).drill, PCB_DEFAULTS.drill);

  const valid = {trace: 0.3, narrowTrace: 0.25, clearance: 0.3, padDiameter: 1.8, drill: 0.9};
  assert.deepEqual(readPcbRules(valid), valid);
  assert.deepEqual(pcbOf(pcbLayout({board: {rules: valid}})).board.rules, valid);
  assert.deepEqual(again(again(readPcb(pcbLayout({board: {rules: valid}})).project)).pcb.board.rules, valid);
  // A trace's own width is held to the same least.
  assert.equal(readTraceWidth(0.1), MIN_TRACE_MM);
  assert.equal(readTraceWidth(0.5), 0.5);
  for (const bad of [undefined, "0.5", 0, -1, 1e9, NaN]) assert.equal(readTraceWidth(bad), undefined);
});

test("The default rules are 65 mil pads, 16 mil traces, 10 mil narrow traces and clearance, a 0.8 mm drill, and fit the 0.1 inch pitch", () => {
  assert.deepEqual(
    [mmToMil(PCB_DEFAULTS.padDiameter), mmToMil(PCB_DEFAULTS.trace), mmToMil(PCB_DEFAULTS.narrowTrace), mmToMil(PCB_DEFAULTS.clearance), PCB_DEFAULTS.drill],
    [65, 16, 10, 10, 0.8],
  );
  // A narrow trace runs between two pads a pitch apart: half a pad, a clearance and half the trace take at most half a pitch.
  assert.ok(mmToMil(PCB_DEFAULTS.padDiameter) / 2 + mmToMil(PCB_DEFAULTS.clearance) + mmToMil(PCB_DEFAULTS.narrowTrace) / 2 <= 50);
  assert.ok(PCB_DEFAULTS.trace >= MIN_TRACE_MM && PCB_DEFAULTS.narrowTrace >= MIN_TRACE_MM && PCB_DEFAULTS.clearance >= MIN_CLEARANCE_MM);
  // A board with none given has them.
  assert.deepEqual(pcbOf(pcbLayout()).board.rules, PCB_DEFAULTS);
  assert.deepEqual(pcbBoard().rules, PCB_DEFAULTS);
  assert.equal(milToMm(65), 1.651);
});

test("A board's plating is false unless it's true; its sides are 1 or else 2", () => {
  const plated = value => readProjectFile(blank({pcb: pcbLayout({board: {plated: value}})})).project.pcb.board.plated;
  assert.equal(pcbOf({board: {type: "pcb", cols: 4, rows: 4}}).board.plated, false);
  assert.equal(plated(undefined), false);
  assert.equal(plated(true), true);
  for (const value of ["true", 1, null, {}, [true], "yes", 0]) assert.equal(plated(value), false, JSON.stringify(value));
  assert.equal(again(readPcb(pcbLayout({board: {plated: true}})).project).pcb.board.plated, true);
  assert.equal(pcbOf(pcbLayout({board: {layers: 1}})).board.layers, 1);
  for (const value of [2, 3, "1", undefined, null]) assert.equal(pcbOf(pcbLayout({board: {layers: value}})).board.layers, 2, JSON.stringify(value));
});

// ---- Mounting holes ----

test("A PCB's mounting holes are a perfboard's of the same size, and plating never changes them", () => {
  for (const [cols, rows] of [[20, 12], [14, 20], [26, 31], [3, 3]]) {
    const perfboard = readProjectFile(blank({board: {type: "perfboard", cols, rows, appearance: {color: "#126346", autoMargins: true, mounting: true}}})).project.board;
    assert.equal(perfboard.appearance.mounting, true);
    for (const plated of [false, true]) {
      // Without even a colour: the appearance that says `mounting` is the PCB's, as the file gives it.
      const {board} = pcbOf(pcbLayout({board: {cols, rows, plated, appearance: {mounting: true}}}));
      assert.equal(board.appearance.mounting, true);
      assert.deepEqual(mountingHoles(board), mountingHoles(perfboard), `${cols}×${rows}`);
      assert.ok(mountingHoles(board).every(hole => !("plated" in hole)), "a mounting hole is never plated, whatever the board is");
      assert.deepEqual(boardSizeMm(board), boardSizeMm(perfboard));
    }
  }
  // Mounting off, or nothing said: none, as a board with no mounting says.
  assert.deepEqual(mountingHoles(pcbOf(pcbLayout({board: {cols: 20, rows: 12}})).board), []);
  assert.equal(pcbOf(pcbLayout()).board.appearance.mounting, false);
  // The look of a PCB: no edge pads, sides or square pads, which belong to a perfboard.
  const look = readAppearance("pcb", {color: "#112233", sides: "single", pads: "square", edgePads: true, mounting: true});
  assert.deepEqual([look.sides, look.pads, look.edgePads, look.mounting, look.color], ["double", "round", undefined, true, "#112233"]);
  assert.equal(boardSizeMm({type: "pcb", cols: 20, rows: 12, appearance: {mounting: false, edgePads: true}}).expanded, false);
});

// ---- Sides and the half grid ----

test("A trace with no side is on the top; a bottom trace always writes it; widths are in mm and never px", () => {
  const layout = pcbLayout({wires: [
    trace([1, 1], [3, 1]),
    trace([1, 2], [3, 2], {side: "bottom", widthMm: 0.254}),
    trace([1, 3], [3, 3], {side: "top"}),
    trace([1, 4], [3, 4], {side: "under"}),
    trace([1, 5], [3, 5], {widthMm: 5}),
  ]});
  const read = pcbOf(layout).wires;
  assert.equal(read.length, 5);
  assert.deepEqual(read.map(wire => wire.side), [undefined, "bottom", undefined, undefined, undefined]);
  assert.deepEqual(read.map(wire => "side" in wire), [false, true, false, false, false], "no side written for the top");
  assert.deepEqual(read.map(wire => wire.widthMm), [0.4064, 0.254, 0.4064, 0.4064, 5]);
  assert.ok(read.every(wire => wire.kind === "trace" && !("width" in wire) && !("color" in wire)), "a trace's copper has no jumper width or colour");
  assert.ok(read.every(isTrace));
  // Round trip: a bottom trace says so again.
  const back = again(readPcb(layout).project).pcb.wires;
  assert.deepEqual(back, read);
  assert.equal(JSON.stringify(back[1]).includes('"side":"bottom"'), true);
  // A width in px (`width`) is not a width in mm; one less than 8 mil is raised to it; none at all is no trace.
  const widths = pcbOf(pcbLayout({wires: [
    {...trace([1, 1], [3, 1]), widthMm: undefined, width: 4},
    trace([1, 2], [3, 2], {widthMm: 0.05}),
    trace([1, 3], [3, 3], {widthMm: "0.4"}),
  ]}));
  assert.deepEqual(widths.wires.map(wire => wire.widthMm), [0.2032]);
  assert.equal(readPcb(pcbLayout({wires: [{...trace([1, 1], [3, 1]), widthMm: undefined, width: 4}]})).skipped, 1);
});

test("A trace may end and bend on the half grid, a via too; a solder path still needs whole holes, and a PCB has none", () => {
  const layout = pcbLayout({
    board: {vias: [[2.5, 2], [3, 3], [2.5, 2], [11, 7]]},
    wires: [trace([1.5, 1], [6.5, 1.5], {via: [[3, 1.5], [4.5, 1.5], [4.5, 1.5]], side: "bottom"})],
  });
  const read = readPcb(layout);
  const {wires, board} = read.project.pcb;
  assert.equal(read.skipped, 0);
  assert.deepEqual(wires[0].from, [1.5, 1]);
  assert.deepEqual(wires[0].to, [6.5, 1.5]);
  assert.deepEqual(wires[0].via, [[3, 1.5], [4.5, 1.5]], "a corner repeating the hole before it says nothing");
  assert.deepEqual(board.vias, [[2.5, 2], [3, 3], [11, 7]], "each place once; a via needn't be on a whole hole");
  assert.deepEqual(again(read.project).pcb, read.project.pcb);
  // Not on the half grid, or off the board: skipped and counted.
  for (const bad of [[1.3, 1], [1, 1.25], [-0.5, 1], [11.5, 1], [1, 7.5], [12, 1], ["1", 1], [1]]) {
    const reading = readPcb(pcbLayout({wires: [trace(bad, [3, 1]), trace([1, 1], [3, 1], {via: [bad]})], board: {vias: [bad]}}));
    assert.deepEqual(reading.project.pcb.wires, [], JSON.stringify(bad));
    assert.deepEqual(reading.project.pcb.board.vias, [], JSON.stringify(bad));
    assert.equal(reading.skipped, 3, JSON.stringify(bad));
  }
  // Half steps in whole-hole jumpers on the PCB: as on any board since version 21. A solder path with a half point is refused, and whole ones are no
  // wire a PCB has: its copper is its traces.
  const mixed = readPcb(pcbLayout({wires: [
    {from: [1, 1], to: [3, 1], via: [[2, 1.5]]},
    {from: [1, 2], to: [3, 2], kind: "solder", via: [[2, 2.5]]},
    {from: [1, 3], to: [3, 3], kind: "solder"},
  ]}));
  assert.deepEqual(mixed.project.pcb.wires.map(wire => wire.kind), [undefined]);
  assert.equal(mixed.skipped, 2);
  const perfboard = blank({version: 21, wires: [{from: [1, 2], to: [3, 2], kind: "solder", via: [[2, 2.5]]}, {from: [1, 3], to: [3, 3], kind: "solder"}]});
  assert.equal(readProjectFile(perfboard).project.wires.length, 1, "on the board too, a solder path with a half point is refused");
  assert.equal(readProjectFile(perfboard).skipped, 1);
  // A trace is no wire for a board that isn't a PCB.
  const none = readProjectFile(blank({wires: [trace([1, 1], [3, 1]), {from: [1, 2], to: [3, 2]}], breadboard: {board: {type: "breadboard", size: "half"}, wires: [trace([1, 1], [3, 1])]}}));
  assert.equal(none.project.wires.length, 1);
  assert.equal(none.project.breadboard.wires.length, 0);
  assert.equal(none.skipped, 2);
  assert.equal(isTrace({kind: "solder"}), false);
  // The holes a trace's route covers are its whole ones, like a solder path's: a half point covers none.
  assert.deepEqual(solderPathHoles(wires[0]), [], "this one's ends, corners and legs are all between holes");
  assert.deepEqual(solderPathHoles({from: [1, 1], to: [4, 3], via: [[4, 1]]}).map(at => at.join()), ["1,1", "2,1", "3,1", "4,1", "4,2", "4,3"]);
});

// ---- The parts of a PCB ----

test("A PCB's parts are the project's parts: a twin takes the board's facts, one of its own gets a ref no build has", () => {
  const r = (ref, instanceId, extra) => ({ref, instanceId, definitionId: "resistor", from: [1, 1], to: [3, 1], ...extra});
  const project = readProjectFile(blank({
    placedStandardComponents: [r("R1", "a", {value: "10k"}), r("R2", "b")],
    breadboard: {board: {type: "breadboard", size: "half"}, placedStandardComponents: [r("R1", "a"), r("R3", "c")]},
    pcb: pcbLayout({placedStandardComponents: [r("R9", "a", {value: "1k"}), r("R3", "d"), r("R4", "c")]}),
  })).project;
  const byId = Object.fromEntries(project.pcb.placedStandardComponents.map(part => [part.instanceId, part]));
  assert.equal(byId.a.ref, "R1");
  assert.equal(byId.a.value, "10k");
  // "c" is the breadboard's R3: the same part, so on the PCB it's that one (its ref R3), and "d" may not take R3 beside it.
  assert.equal(byId.c.ref, "R3");
  assert.notEqual(byId.d.ref, "R3");
  assert.notEqual(byId.d.ref, "R1");
  assert.equal(new Set([...projectParts(project).values()].map(part => part.entry.ref)).size, projectParts(project).size);
  // Custom chips belong to the project.
  const chip = {id: 1, name: "MYCHIP", widthPin: 3, heightPin: 2, pinDescription: {}, datasheet: "https://example.com/x.pdf"};
  const placed = {ref: "U1", name: "MYCHIP", widthPin: 3, heightPin: 2, rotation: 0, pinDescription: {}, at: [1, 1]};
  const onlyOnPcb = readProjectFile(blank({pcb: pcbLayout({placedIcs: [{...placed, datasheet: chip.datasheet}]}), customIcs: [chip]})).project;
  assert.equal(projectIcEntries(onlyOnPcb.customIcs, onlyOnPcb)[0].datasheet, chip.datasheet, "a chip on the PCB alone keeps its datasheet link");
  const unlinked = readProjectFile(blank({pcb: pcbLayout({placedIcs: [placed]}), customIcs: [chip]})).project;
  assert.equal(projectIcEntries(unlinked.customIcs, unlinked)[0].datasheet, undefined, "and a link no placed chip has isn't repeated");
});

// ---- Audited soldered-board branches: a PCB takes none of the perfboard's or stripboard's ----

test("A PCB is asked what it is by name: not soldered, not a breadboard, drilled", () => {
  const {board} = pcbOf(pcbLayout());
  assert.deepEqual([isPcbBoard(board), isSolderedBoard(board), isBreadboardBoard(board), isDrilledBoard(board)], [true, false, false, true]);
  const perfboard = {type: "perfboard", cols: 4, rows: 4};
  assert.deepEqual([isPcbBoard(perfboard), isSolderedBoard(perfboard), isBreadboardBoard(perfboard), isDrilledBoard(perfboard)], [false, true, false, true]);
  const breadboard = {type: "breadboard", size: "half"};
  assert.deepEqual([isPcbBoard(breadboard), isSolderedBoard(breadboard), isBreadboardBoard(breadboard), isDrilledBoard(breadboard)], [false, false, true, false]);
  assert.deepEqual([isSolderedBoard({type: "stripboard"}), isDrilledBoard({type: "stripboard"})], [true, true]);
});

test("Strip direction and cuts: a PCB has none, whatever its entry says (panelCuts, the reader)", () => {
  const entry = {type: "pcb", cols: 10, rows: 6, layers: 2, strips: "vertical", cuts: [[1, 1], [2, 2]], panels: [{id: "A", x: 0, y: 0, type: "stripboard", cols: 5, rows: 6, strips: "vertical", cuts: [[1, 1]]}]};
  const {board} = pcbOf(pcbLayout({board: entry}));
  for (const field of ["strips", "cuts", "panels"]) assert.equal(field in board, false, field);
  assert.deepEqual(panelCuts({...board, cuts: [[1, 1]]}), []);
  assert.deepEqual(panelCuts({...entry, panels: undefined}), []);
  // A layout's file has none either, and one that says it has boards arranged is no PCB file at all.
  const {panels, ...single} = entry;
  const file = readProjectFile({...blank(), version: 22, board: single}).project.board;
  assert.equal(file.type, "pcb");
  for (const field of ["strips", "cuts", "panels"]) assert.equal(field in file, false, field);
  assert.ok(panels);
  assert.throws(() => readProjectFile({...blank(), version: 22, board: entry}), /Invalid board assembly/);
});

test("Boards arranged as panels are for a perfboard or a stripboard: a PCB throws, as a breadboard does", () => {
  assert.throws(() => asPanels({board: pcbOf(pcbLayout()).board}), /Switch to the soldered layout/);
  assert.throws(() => asPanels({board: {type: "breadboard", size: "half"}}), /Switch to the soldered layout/);
  assert.equal(asPanels({board: {type: "perfboard", cols: 4, rows: 4}}).length, 1);
});

test("Hole names and holes are a perfboard's: every place is a hole, named by the board's own names", () => {
  const {board} = pcbOf(pcbLayout({board: {cols: 30, rows: 10, holeNames: {letters: "columns", rowsFrom: "bottom", firstRow: 5}}}));
  assert.deepEqual(board.holeNames, {letters: "columns", rowsFrom: "bottom", firstRow: 5});
  const perfboard = {type: "perfboard", cols: 30, rows: 10, holeNames: board.holeNames, appearance: board.appearance};
  for (const at of [[0, 0], [1, 2], [29, 9]]) assert.equal(holeName(board, at), holeName(perfboard, at));
  assert.equal(holeName(pcbOf(pcbLayout()).board, [0, 0]), "A1");
  assert.equal(hasHole(board, [3, 3]), true);
  assert.equal(boardHoles(board).length, 300);
  assert.deepEqual(boardHoles(board), boardHoles(perfboard));
  assert.deepEqual(boardSizeMm(board), boardSizeMm(perfboard));
});

test("A PCB resizes like a perfboard: the new grid keeps what it held, and the off-board space is kept", () => {
  const layout = pcbLayout({board: {cols: 14, rows: 20, layers: 1, plated: true, vias: [[2.5, 2]], offBoardSpace: 2, appearance: {mounting: true}}});
  const {board} = pcbOf(layout);
  assert.equal(board.offBoardSpace, 2);
  assert.deepEqual([board.cols, board.rows], [14, 20]);
  assert.deepEqual(boardSizeMm(board), boardSizeMm({...board, type: "perfboard", edgePads: undefined}));
  const project = readPcb(layout).project;
  // Resized as a layout is (withLayout with a bigger board of its own type): still a PCB with its sides, rules and plating.
  const file = layoutProject(project, "pcb");
  const bigger = withLayout(project, "pcb", {...file, board: {...file.board, cols: 20, rows: 12}});
  assert.deepEqual([bigger.pcb.board.type, bigger.pcb.board.layers, bigger.pcb.board.plated, bigger.pcb.board.cols], ["pcb", 1, true, 20]);
  assert.deepEqual(again(bigger).pcb.board, bigger.pcb.board);
  assert.equal(NEW_WIRE_WIDTH.pcb, NEW_WIRE_WIDTH.perfboard);
});

test("A board of one layer has no top copper: the reader skips and counts a trace with no side or a top one", () => {
  const wires = [trace([1, 1], [3, 1]), trace([1, 2], [3, 2], {side: "top"}), trace([1, 3], [3, 3], {side: "bottom"})];
  const one = readPcb(pcbLayout({board: {layers: 1}, wires}));
  assert.deepEqual(one.project.pcb.wires.map(wire => wire.side), ["bottom"]);
  assert.equal(one.skipped, 2);
  const two = readPcb(pcbLayout({board: {layers: 2}, wires}));
  assert.equal(two.project.pcb.wires.length, 3);
  assert.equal(two.skipped, 0);
});

test("Resizing a PCB's layout keeps its traces and parts that fit, shifts nothing on the board, and drops what falls off", () => {
  const r = (ref, from, to) => ({ref, definitionId: "resistor", from, to});
  const project = readPcb(pcbLayout({
    board: {cols: 12, rows: 8, vias: [[2.5, 2], [9.5, 6]]},
    wires: [trace([1, 1], [4.5, 1], {via: [[2.5, 1.5]]}), trace([8, 5], [10.5, 5]), trace([1, 6], [3, 6])],
    placedStandardComponents: [r("R1", [1, 3], [3, 3]), r("R2", [9, 6], [10, 6])],
  })).project;
  const file = layoutProject(project, "pcb");
  const places = resizedPlaces(file, 8, 6, 0);
  assert.deepEqual([...places.parts], [["R1", [0, 0]]], "R2 is off the smaller board and goes");
  assert.deepEqual(places.wires, [[[1, 1], [2.5, 1.5], [4.5, 1]], undefined, undefined]);
  // A via past the new edge is no copper, and the reader drops it on reading the smaller board.
  const small = {...file, board: {...file.board, cols: 8, rows: 6}};
  assert.equal(copperOnBoard(small.board, [2.5, 2]), true);
  assert.equal(copperOnBoard(small.board, [7, 5]), true);
  assert.equal(copperOnBoard(small.board, [7.5, 5]), false);
  assert.equal(copperOnBoard(small.board, [9.5, 6]), false);
  assert.deepEqual([...new Set(pcbCopper(small).filter(item => "via" in item.place).map(item => item.place.via))], [0]);
});

// ---- Lint ----

test("Lint refuses a bare comparison of a board's type with \"breadboard\" or \"pcb\" outside the predicates' own module", async () => {
  const eslint = new ESLint({cwd: new URL("..", import.meta.url).pathname});
  const lint = async (code, filePath) => (await eslint.lintText(code, {filePath: new URL(`../${filePath}`, import.meta.url).pathname}))[0].messages.filter(message => message.ruleId === "no-restricted-syntax");
  const bare = [
    'export const a = (board: {type: string}) => board.type !== "breadboard";',
    'export const b = (board: {type: string}) => "pcb" === board.type;',
    'export const c = (type: string) => type === "breadboard";',
    'export const d = (board: {type: string}) => { switch (board.type) { case "pcb": return 1; default: return 2; } };',
    'export const g = (board?: {type: string}) => board?.type === "breadboard";',
    'export const h = (board: {type: string}) => (board.type as string) === "pcb";',
    'export const i = (board: {type: string}) => ["breadboard", "pcb"].includes(board.type);',
  ];
  for (const code of bare) assert.equal((await lint(code, "src/project-file/grid.ts")).length, 1, code);
  // Other comparisons, and other kinds of "kind", are fine; so is the module that asks.
  assert.equal((await lint('export const e = (board: {type: string}) => board.type === "perfboard";', "src/project-file/grid.ts")).length, 0);
  assert.equal((await lint('export const f = (kind: string) => kind === "breadboard";', "src/project-file/grid.ts")).length, 0);
  assert.equal((await lint(bare[0], "src/project-file/board-kinds.ts")).length, 0);
});

test("The editor opens a project whose only populated build is the PCB on the board, as it can't show the PCB yet", () => {
  const r = (ref, from, to) => ({ref, definitionId: "resistor", from, to});
  const onlyPcb = readPcb(pcbLayout({placedStandardComponents: [r("R1", [1, 1], [3, 1])]})).project;
  assert.equal(initialLayout(onlyPcb), "pcb");
  assert.equal(editorLayout(onlyPcb), "board");
  assert.equal(editorLayout(onlyPcb, "pcb"), "board");
  const both = {...onlyPcb, placedStandardComponents: [r("R1", [1, 1], [3, 1])]};
  assert.equal(editorLayout(both), "board");
  assert.equal(editorLayout(blank()), "board");
  assert.equal(editorLayout(readProjectFile(blank({breadboard: {board: {type: "breadboard", size: "half"}, placedStandardComponents: [r("R1", [1, 14], [3, 14])]}})).project), "breadboard");
});
