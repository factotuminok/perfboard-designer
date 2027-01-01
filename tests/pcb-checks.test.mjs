import assert from "node:assert/strict";
import {after, test} from "node:test";
import {createServer} from "vite";

const vite = await createServer({configFile: false, server: {middlewareMode: true, hmr: false, watch: {ignored: "**/*"}}, optimizeDeps: {disabled: true}});
after(() => vite.close());
const load = name => vite.ssrLoadModule(`/${name}.ts`);
const {checkBoard, PROBLEM_KINDS, problemPlaces} = await load("src/project-file/board-checks");
const {problemText} = await load("src/project-file/problem-text");
const {problemMessage} = await load("mcp/src/problem-messages");
const {pcbBoard} = await load("src/project-file/pcb/pcb-board");
const {wireList} = await load("src/project-file/wire-list");
const {wireLengths} = await load("src/project-file/wire-lengths");
const {layoutProjectWires} = await load("src/project-file/wire-crossings");
const {buildSteps} = await load("src/project-file/build-order");
const {BoardFrame} = await load("src/viewer-3d/scene-kit");
const {stackWires} = await load("src/viewer-3d/wire-stack");
const {getAdvancedComponentDefinition} = await load("src/parts/advanced-component-definitions");
const {partPins} = await load("src/project-file/pin-positions");

const pcb = (wires = [], extra = {}, board = {}) => ({
  version: 22, board: pcbBoard({cols: 16, rows: 10, ...board}), pads: [], wires,
  placedIcs: [], placedStandardComponents: [], placedAdvancedComponents: [], customIcs: [], ...extra,
});
const trace = (points, extra = {}) => ({
  kind: "trace", widthMm: 0.4064, from: points[0], to: points[points.length - 1], ...(points.length > 2 ? {via: points.slice(1, -1)} : {}), ...extra,
});
const bottom = (points, extra) => trace(points, {side: "bottom", ...extra});
const resistor = (ref, from, to) => ({ref, definitionId: "resistor", from, to});
const header = (ref, at, cols = 3) => ({ref, definitionId: "header-pins", at, rotation: 0, rows: 1, cols});
const chip = (ref, at) => ({ref, name: "NE555 Timer", category: "ics.timers", widthPin: 3, heightPin: 4, rotation: 0, pinDescription: {}, at});
const crystal = (ref, at) => ({ref, definitionId: "crystal-hc49", at, rotation: 0, rows: 1, cols: 2});
const found = (project, kind) => checkBoard(project).filter(problem => problem.kind === kind);

// ---- Clearance ----

test("trace-clearance: different nets' copper closer than the clearance but not touching is an error; exactly at it, it isn't", () => {
  // 10 mil clearance is 0.254 mm. Centres a half hole (1.27 mm) apart, so the gap is 1.27 minus the width.
  const close = pcb([trace([[1, 1], [6, 1]], {widthMm: 1.1}), trace([[1, 1.5], [6, 1.5]], {widthMm: 1.1})]);
  const [error] = found(close, "trace-clearance");
  assert.equal(found(close, "trace-clearance").length, 1);
  assert.deepEqual(error, {level: "error", kind: "trace-clearance", side: "top", a: {wire: 0}, b: {wire: 1}, gap: 0.17, clearance: 0.254});
  assert.deepEqual(problemPlaces(error, close), {holes: [], wires: [0, 1]});
  assert.equal(found(pcb([trace([[1, 1], [6, 1]], {widthMm: 1.016}), trace([[1, 1.5], [6, 1.5]], {widthMm: 1.016})]), "trace-clearance").length, 0, "exactly at the clearance");
  assert.equal(found(pcb([trace([[1, 1], [6, 1]], {widthMm: 1}), trace([[1, 1.5], [6, 1.5]], {widthMm: 1})]), "trace-clearance").length, 0, "a little over it");
  // The rule is the board's: 20 mil makes that second one an error.
  assert.equal(found(pcb([trace([[1, 1], [6, 1]], {widthMm: 1}), trace([[1, 1.5], [6, 1.5]], {widthMm: 1})], {}, {rules: {clearance: 0.508}}), "trace-clearance").length, 1);
});

test("trace-clearance: touching copper is one net, and the same net is never too close to itself", () => {
  const overlapping = pcb([trace([[1, 1], [6, 1]], {widthMm: 1.4}), trace([[1, 1.5], [6, 1.5]], {widthMm: 1.4})]);
  assert.equal(found(overlapping, "trace-clearance").length, 0);
  // Two traces leaving one pad run close together for their first stretch, joined.
  const fan = pcb([trace([[2, 1], [6, 1]]), trace([[2, 1], [6, 1.5]])], {placedStandardComponents: [resistor("R1", [2, 1], [9, 1])]});
  assert.equal(found(fan, "trace-clearance").length, 0);
  // A bend of one trace doubling back on itself is one net too.
  assert.equal(found(pcb([trace([[1, 1], [6, 1], [6, 1.5], [1, 1.5]], {widthMm: 1.1})]), "trace-clearance").length, 0);
});

test("trace-clearance: only copper of one side is compared, and a pad counts as copper on both", () => {
  const sides = pcb([trace([[1, 1], [6, 1]], {widthMm: 1.1}), bottom([[1, 1.5], [6, 1.5]], {widthMm: 1.1})]);
  assert.equal(found(sides, "trace-clearance").length, 0);
  // A trace passing a pad of another net: 1.27 to its middle, less the pad's 0.83 and half the trace's 0.41 is 0.24.
  const pad = pcb([bottom([[1, 3.5], [3, 3.5]])], {placedStandardComponents: [resistor("R1", [2, 3], [6, 3])]});
  const [error] = found(pad, "trace-clearance");
  assert.deepEqual([error.a, error.b, error.side], [{wire: 0}, {ref: "R1", pin: 1, at: [2, 3]}, "bottom"]);
  assert.equal(error.gap, 0.241);
  assert.deepEqual(problemPlaces(error, pad), {holes: [[2, 3]], wires: [0]});
  // The same trace on the other side is just as close to the pad's top.
  const top = pcb([trace([[1, 3.5], [3, 3.5]])], {placedStandardComponents: [resistor("R1", [2, 3], [6, 3])]});
  assert.equal(found(top, "trace-clearance").length, 1, "a through-hole pad is on the top too");
  // Two pads a hole apart are far enough; pads so big they nearly touch aren't.
  const pads = {placedStandardComponents: [resistor("R1", [2, 3], [3, 3])]};
  assert.equal(found(pcb([], pads), "trace-clearance").length, 0);
  assert.equal(found(pcb([], pads, {rules: {padDiameter: 2.4}}), "trace-clearance").length, 1, "two pads of 2.4 mm at 2.54 mm");
});

test("trace-clearance: a via is copper too, with a net of its own until something touches it", () => {
  const project = pcb([trace([[1, 1], [6, 1]])], {}, {vias: [[3.5, 1.5]]});
  const [error] = found(project, "trace-clearance");
  assert.deepEqual([error.a, error.b], [{wire: 0}, {via: 0, at: [3.5, 1.5]}]);
  // The trace is 1.27 from the via's middle: 1.27 - 0.83 - 0.2 = 0.24 mm.
  assert.equal(error.gap, 0.241);
  // On the trace it's joined to it, one net.
  assert.equal(found(pcb([trace([[1, 1], [6, 1]])], {}, {vias: [[3.5, 1]]}), "trace-clearance").length, 0);
});

// ---- Top traces on pins that can't be soldered from the top ----

test("top-trace-unsolderable: a top trace on a pin its part sits on is a warning, off when the holes are plated", () => {
  const parts = {placedAdvancedComponents: [header("J1", [4, 5])], placedIcs: [chip("U1", [9, 3])]};
  const project = pcb([trace([[1, 5], [4, 5]]), trace([[9, 3], [9, 0]])], parts);
  assert.deepEqual(found(project, "top-trace-unsolderable"), [
    {level: "warning", kind: "top-trace-unsolderable", wire: 0, ref: "J1", pin: 1, at: [4, 5], reason: "part"},
    {level: "warning", kind: "top-trace-unsolderable", wire: 1, ref: "U1", pin: 1, at: [9, 3], reason: "chip"},
  ]);
  assert.deepEqual(problemPlaces(found(project, "top-trace-unsolderable")[0], project), {holes: [[4, 5]], wires: [0]});
  assert.equal(found(pcb(project.wires, parts, {plated: true}), "top-trace-unsolderable").length, 0, "plated");
  // On the solder side, or on a pin that's free on top (a resistor's lead), or a board with no top copper.
  assert.equal(found(pcb([bottom([[1, 5], [4, 5]])], parts), "top-trace-unsolderable").length, 0);
  assert.equal(found(pcb([trace([[1, 3], [2, 3]])], {placedStandardComponents: [resistor("R1", [2, 3], [6, 3])]}), "top-trace-unsolderable").length, 0);
  assert.equal(found(pcb(project.wires, parts, {layers: 1}), "top-trace-unsolderable").length, 0);
  // One trace along a header's three pins is told once for each pin it meets.
  const along = pcb([trace([[3, 5], [7, 5]])], {placedAdvancedComponents: [header("J1", [4, 5])]});
  assert.deepEqual(found(along, "top-trace-unsolderable").map(problem => problem.pin), [1, 2, 3]);
});

test("top-trace-unsolderable: a fixed-pin part is taken to sit on its pads unless it says it stands on its leads", () => {
  const sits = ["tactile-6x6", "relay-dpdt", "buzzer", "dc-barrel-jack", "seven-segment-cc"];
  const top = (id, extra = {}, board = {}) => {
    const part = {ref: "P1", definitionId: id, at: [6, 5], rotation: 0, rows: 1, cols: 1};
    const pin = partPins({placedIcs: [], placedStandardComponents: [], placedAdvancedComponents: [part]})[0].pins[0].at;
    const project = pcb([trace([pin, [pin[0], pin[1] - 0.5]], extra)], {placedAdvancedComponents: [part]}, board);
    return found(project, "top-trace-unsolderable").filter(problem => problem.pin === 1);
  };
  for (const id of sits) {
    assert.equal(getAdvancedComponentDefinition(id).topSolder, undefined, id);
    assert.deepEqual(top(id).map(problem => [problem.ref, problem.reason]), [["P1", "part"]], id);
    assert.equal(top(id, {}, {plated: true}).length, 0, `${id}, plated`);
    assert.equal(top(id, {side: "bottom"}).length, 0, `${id}, on the solder side`);
  }
  // A TO-92 stands on its leads, so an iron reaches the top of each.
  assert.equal(getAdvancedComponentDefinition("transistor").topSolder, true);
  assert.equal(top("transistor").length, 0);
  assert.equal(top("transistor", {}, {plated: true}).length, 0);
});

test("top-trace-unsolderable: a lead under another part's body can't be reached either", () => {
  // U1's body covers the middle column of its holes, 5 to 8, and R1's lead stands in one.
  const project = pcb([trace([[5, 3], [5, 3.5]])], {placedIcs: [chip("U1", [4, 2])], placedStandardComponents: [resistor("R1", [5, 3], [5, 9])]});
  assert.deepEqual(found(project, "top-trace-unsolderable"), [
    {level: "warning", kind: "top-trace-unsolderable", wire: 0, ref: "R1", pin: 1, at: [5, 3], reason: "covered", by: "U1"},
  ]);
  assert.equal(found(pcb(project.wires, {placedIcs: project.placedIcs, placedStandardComponents: project.placedStandardComponents}, {plated: true}), "top-trace-unsolderable").length, 0);
});

// ---- Traces under parts ----

test("trace-under-part: a trace under a part's body is a note, a warning under a metal one, and none for what feeds the part", () => {
  const chipped = pcb([trace([[5, 1], [5, 6]])], {placedIcs: [chip("U1", [4, 2])]});
  assert.deepEqual(found(chipped, "trace-under-part"), [{level: "note", kind: "trace-under-part", wire: 0, ref: "U1", metal: false}]);
  assert.deepEqual(problemPlaces(found(chipped, "trace-under-part")[0], chipped).wires, [0]);
  // On the solder side the chip isn't over it.
  assert.equal(found(pcb([bottom([[5, 1], [5, 6]])], {placedIcs: [chip("U1", [4, 2])]}), "trace-under-part").length, 0);
  // A trace to one of its pins, though it runs into the body, is feeding it.
  assert.equal(found(pcb([trace([[4, 0], [4, 2]])], {placedIcs: [chip("U1", [4, 2])]}), "trace-under-part").length, 0);
  // A crystal's can is metal.
  assert.equal(getAdvancedComponentDefinition("crystal-hc49").metalBody, true);
  const metal = pcb([trace([[5, 5], [5, 7]])], {placedAdvancedComponents: [crystal("Y1", [4, 6])]});
  assert.deepEqual(found(metal, "trace-under-part"), [{level: "warning", kind: "trace-under-part", wire: 0, ref: "Y1", metal: true}]);
  assert.equal(found(pcb([trace([[4, 6], [4, 8]])], {placedAdvancedComponents: [crystal("Y1", [4, 6])]}), "trace-under-part").length, 0);
  // A two-lead part has no body of its own to lie under.
  assert.equal(found(pcb([trace([[4, 2], [4, 4]])], {placedStandardComponents: [resistor("R1", [2, 3], [6, 3])]}), "trace-under-part").length, 0);
});

test("The definition facts: parts on their leads opt in to top soldering; TO-220 tabs and crystal cans are metal", () => {
  for (const id of ["transistor", "lm35", "mosfet", "regulator-7805", "transistor-to126", "crystal-hc49", "rgb-led-cathode", "ws2812d-f5", "film-capacitor"]) {
    assert.equal(getAdvancedComponentDefinition(id).topSolder, true, id);
  }
  for (const id of ["header-pins", "female-header", "screw-terminal-2", "jst-xh-2", "push-button", "potentiometer", "buzzer", "relay-dpdt", "oled-ssd1306-i2c"]) {
    assert.notEqual(getAdvancedComponentDefinition(id).topSolder, true, id);
  }
  for (const id of ["mosfet", "regulator-7805", "regulator-lm317", "power-transistor", "regulator-7812", "regulator-7905", "crystal-hc49"]) {
    assert.equal(getAdvancedComponentDefinition(id).metalBody, true, id);
  }
  for (const id of ["transistor", "potentiometer", "push-button", "buzzer"]) assert.equal(getAdvancedComponentDefinition(id).metalBody, undefined, id);
});

// ---- The checks that assume a jumper between holes ----

test("Traces are not jumpers: no duplicate, loose end, end on a pin or run under a chip is reported for one", () => {
  const twice = [trace([[1, 1], [6, 1]]), trace([[1, 1], [6, 1]])];
  const project = pcb([...twice, trace([[1, 5], [4, 5]]), trace([[5, 1], [5, 6]])], {placedIcs: [chip("U1", [4, 2])], placedStandardComponents: [resistor("R1", [2, 7], [6, 7])]});
  const kinds = new Set(checkBoard(project).map(problem => problem.kind));
  for (const kind of ["duplicate-wire", "wire-end-loose", "wire-end-on-pin", "wire-under-ic", "wires-cross", "wire-over-pin", "wire-over-wire-end"]) {
    assert.ok(!kinds.has(kind), kind);
  }
  // A trace of no length is a mistake as a wire of none is.
  assert.deepEqual(found(pcb([trace([[3, 3], [3, 3]])]), "zero-length-wire").map(problem => problem.wire), [0]);
  assert.equal(found(pcb([trace([[3, 3], [3, 4], [3, 3]])]), "zero-length-wire").length, 0);
});

test("A jumper link on a PCB is loose where nothing is in its hole, and joined where a pin, another link or a trace is", () => {
  const parts = {placedStandardComponents: [resistor("R1", [2, 2], [6, 2])]};
  // [2,2] has R1's pin; [9,2] only this link.
  const loose = found(pcb([{from: [2, 2], to: [9, 2]}], parts), "wire-end-loose");
  assert.deepEqual(loose.map(problem => [problem.wire, problem.at]), [[0, [9, 2]]]);
  assert.equal(found(pcb([{from: [2, 2], to: [9, 2]}, bottom([[9, 2], [9, 5]])], parts), "wire-end-loose").length, 0, "a trace on its pad");
  assert.equal(found(pcb([{from: [2, 2], to: [9, 2]}, {from: [9, 2], to: [9, 6]}, {from: [9, 6], to: [6, 2]}], parts), "wire-end-loose").length, 0);
});

test("Nets of traces alone are the stray wires they are on a perfboard", () => {
  const project = pcb([trace([[1, 1], [6, 1]])]);
  assert.equal(found(project, "stray-wires").length, 1);
  const wired = pcb([trace([[2, 1], [6, 1]])], {placedStandardComponents: [resistor("R1", [2, 1], [6, 1])]});
  assert.equal(found(wired, "stray-wires").length, 0);
  assert.equal(found(wired, "part-shorted").length, 1, "the trace shorts the resistor out");
});

// ---- Wording ----

test("Every kind of problem has words for people and for agents", () => {
  const project = pcb([trace([[1, 1], [6, 1]], {widthMm: 1.1}), trace([[1, 1.5], [6, 1.5]], {widthMm: 1.1})]);
  for (const kind of PROBLEM_KINDS) {
    // An empty problem of that kind: the wording may trip over its missing fields, but a kind with no case
    // at all gives nothing back.
    for (const word of [() => problemText({kind, level: "note"}, project), () => problemMessage({kind, level: "note"}, project, i => i)]) {
      let said;
      try {
        said = word();
      } catch {
        said = "a case, whose fields are missing";
      }
      assert.ok(said !== undefined, `${kind} has no wording`);
    }
  }
  for (const kind of ["trace-clearance", "top-trace-unsolderable", "trace-under-part"]) assert.ok(PROBLEM_KINDS.includes(kind), kind);
});

test("The PCB problems read in full, for people and for agents", () => {
  const project = pcb(
    [trace([[1, 1], [6, 1]], {widthMm: 1.1}), trace([[1, 1.5], [6, 1.5]], {widthMm: 1.1}), trace([[1, 5], [4, 5]]), trace([[5, 7], [5, 9]])],
    {placedAdvancedComponents: [header("J1", [4, 5]), crystal("Y1", [4, 8])]},
  );
  const problems = checkBoard(project);
  const [clearance] = problems.filter(problem => problem.kind === "trace-clearance");
  const people = problemText(clearance, project);
  assert.match(people.title, /too close/);
  assert.match(people.detail, /^The trace from B2 to B7 is 0\.17 mm from the trace from near B2 to near B7, and the board's clearance is 0\.254 mm/);
  assert.match(problemMessage(clearance, project, i => i), /wires\[0\] and wires\[1\] are 0\.17 mm apart on the top side, closer than the board's 0\.254 mm clearance/);
  const [unsolderable] = problems.filter(problem => problem.kind === "top-trace-unsolderable");
  assert.match(problemText(unsolderable, project).title, /J1 pin 1, which can't be soldered from the top/);
  assert.deepEqual(problemText(unsolderable, project).refs, ["J1"]);
  assert.match(problemMessage(unsolderable, project, i => i), /wires\[2\] \(top side\) meets J1 pin 1 at \[4, 5\].*put the trace on side "bottom", or set plated/);
  const under = problems.find(problem => problem.kind === "trace-under-part");
  assert.equal(under.level, "warning");
  assert.match(problemText(under, project).detail, /metal body/);
  assert.match(problemMessage(under, project, i => i), /wires\[3\] runs under Y1, whose body is metal/);
});

// ---- Kept out of the wire lists, crossings, build steps and the 3D board ----

const mixed = () => pcb(
  [
    {from: [2, 2], to: [8, 2]},
    trace([[5, 0], [5, 5]]),
    trace([[3, 2], [6, 2]]),
    bottom([[2, 2], [2, 6]]),
    trace([[9, 3], [9, 6]], {widthMm: 1.2}),
  ],
  {placedStandardComponents: [resistor("R1", [2, 2], [2, 7]), resistor("R2", [8, 2], [8, 7])]},
  {vias: [[5, 2]]},
);

test("Kept out: a trace has no entry in the wire list or lengths", () => {
  const project = mixed();
  // Its one via is an unplated board's wire piece, beside the link's.
  assert.deepEqual(wireList(project).filter(row => !row.via).map(row => row.index), [0]);
  assert.deepEqual(wireList(project).filter(row => row.via).map(row => row.via), [[5, 2]]);
  const lengths = wireLengths(project);
  assert.equal(lengths.length, 5);
  assert.ok(lengths[0]);
  assert.deepEqual(lengths.slice(1), [undefined, undefined, undefined, undefined]);
  assert.deepEqual(wireList(pcb([trace([[1, 1], [6, 1]])])), []);
});

test("Kept out: a link makes no hop over or under a trace, lies along none and meets none at a hole", () => {
  const layout = layoutProjectWires(mixed());
  assert.deepEqual(layout, {runs: [], hops: [], junctions: []});
  // The same link over a second link does hop, so the test isn't empty by accident.
  const crossing = pcb([{from: [2, 2], to: [8, 2]}, {from: [5, 0], to: [5, 5]}]);
  assert.equal(layoutProjectWires(crossing).hops.length, 1);
});

test("Kept out: no build step is a trace", () => {
  const wires = buildSteps(mixed()).flatMap(step => step.items.filter(item => item.kind === "wire").map(item => item.index));
  assert.deepEqual(wires, [0]);
  // A board of traces alone has only the etching (an unplated board's) to build.
  assert.deepEqual(buildSteps(pcb([trace([[1, 1], [6, 1]])])).flatMap(step => step.items.map(item => item.kind)), ["etch"]);
});

test("Kept out: the 3D board lays no tube for a trace", () => {
  const project = mixed();
  const stacked = stackWires(project, new BoardFrame(project.board));
  assert.deepEqual(stacked.map(wire => wire.index), [0]);
});
