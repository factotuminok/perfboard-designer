import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {after, test} from "node:test";
import {createServer} from "vite";
import {pcbFixtures} from "./pcb-router-fixtures.mjs";

// The autorouter on an etched PCB (two sides, vias, the half grid), and that it left the other boards as they were.
const vite = await createServer({configFile: false, server: {middlewareMode: true, hmr: false, watch: {ignored: "**/*"}}, optimizeDeps: {disabled: true}});
after(() => vite.close());
const load = name => vite.ssrLoadModule(`/src/project-file/${name}.ts`);
const {autoroute, ROUTING_FAULTS, withAdditions} = await load("autoroute/autoroute");
const {withoutWiring} = await load("autoroute/from-scratch");
const {checkBoard} = await load("board-checks");
const {computeNets} = await load("nets");
const {partPins} = await load("pin-positions");
const {readProjectFile} = await load("read-project-file");
const {layoutProject} = await load("layouts");
const {createRequirements, validateRequirements} = await load("requirements");
const {pcbBoard} = await load("pcb/pcb-board");
const {defaultAutorouteOptions, readAutorouteOptions} = await load("autoroute/options");
const {fileVersionFor} = await load("project-file");
const {routeBatch} = await vite.ssrLoadModule("/src/features/route-change.ts");
const {blinkerPcb, readExample, smallPcb, trace} = await pcbFixtures(load);

// A clock that doesn't run, so no run is cut short by time: the answer depends on the board alone.
const steady = {now: () => 0};
const quick = {effort: "fast"};
const errors = project => checkBoard(project).filter(problem => problem.level === "error");
const problems = project => checkBoard(project).filter(problem => problem.level !== "note");
const routed = (project, options = quick) => {
  const result = autoroute(project, options, steady);
  return {result, wired: withAdditions(project, result.wires, result.cuts, result.vias)};
};
const statuses = result => result.nets.map(net => net.status);
// Every wire end and bend read back as written.
const readBack = project => readProjectFile(JSON.parse(JSON.stringify(project))).project;

test("The 555 blinker routes on a PCB of either one side or two: every net, no errors, the circuit it asked for", () => {
  for (const layers of [1, 2]) {
    const project = blinkerPcb({layers});
    const {result, wired} = routed(project);
    assert.deepEqual(statuses(result), Array(8).fill("routed"), `${layers} sides`);
    assert.deepEqual(errors(wired), []);
    assert.deepEqual(problems(wired), []);
    assert.equal(validateRequirements(wired).status, "match");
    assert.equal(wired.version, 22);
    assert.ok(result.wires.every(wire => wire.kind === "trace" && wire.widthMm > 0));
    assert.equal(result.stats.traces, result.wires.length);
    // A thorough run finds as much.
    const thorough = routed(project, {effort: "thorough"});
    assert.deepEqual(statuses(thorough.result), Array(8).fill("routed"));
    assert.deepEqual(errors(thorough.wired), []);
  }
});

test("A board of one side never gets top copper or a via, and what has to cross fails with a report", () => {
  const blinker = routed(blinkerPcb({layers: 1}));
  assert.ok(blinker.result.wires.every(wire => wire.side === "bottom"));
  assert.deepEqual(blinker.result.vias, []);
  // R1 to R2 along the board and R3 to R4 across it: the second can't pass the first on one side.
  const crossing = smallPcb({
    cols: 7, rows: 3, layers: 1, nets: [["R1.1", "R2.1"], ["R3.1", "R4.1"]],
    resistors: [["R1", [0, 1], [0, 0]], ["R2", [6, 1], [6, 0]], ["R3", [3, 0], [2, 0]], ["R4", [3, 2], [2, 2]]],
  });
  const {result, wired} = routed(crossing);
  assert.deepEqual(statuses(result), ["routed", "failed"]);
  assert.equal(result.nets[1].reason, "no-room");
  assert.equal(result.nets[1].wires, 0);
  assert.equal(result.wires.length, 1);
  assert.ok(result.wires.every(wire => wire.side === "bottom"));
  assert.deepEqual(errors(wired), []);
  // With links allowed the second goes over the first as a jumper on the component side.
  const links = routed(crossing, {...quick, links: true});
  assert.deepEqual(statuses(links.result), ["routed", "routed"]);
  assert.equal(links.result.wires.filter(wire => wire.kind !== "trace").length, 1);
  assert.deepEqual(errors(links.wired), []);
  assert.equal(validateRequirements(links.wired).status, "match");
});

test("Two sides and vias let a net cross another whose pins only the solder side reaches", () => {
  // Header pins are soldered from below only: each crossing has to change side at a via, in a hole nothing's in.
  const crossing = smallPcb({
    cols: 7, rows: 3, layers: 2, nets: [["J1.1", "J2.1"], ["J3.1", "J4.1"]],
    headers: [["J1", [0, 1]], ["J2", [6, 1]], ["J3", [3, 0]], ["J4", [3, 2]]],
  });
  const {result, wired} = routed(crossing);
  assert.deepEqual(statuses(result), ["routed", "routed"]);
  assert.ok(result.vias.length >= 1);
  assert.ok(result.wires.some(wire => wire.side === undefined), "a trace on the component side");
  assert.deepEqual(errors(wired), []);
  assert.deepEqual(problems(wired), []);
  assert.equal(validateRequirements(wired).status, "match");
  assert.equal(wired.board.vias.length, result.vias.length);
  // Without vias the component side can't be reached: the second net fails, leaving the first routed.
  const without = routed(crossing, {...quick, vias: false});
  assert.deepEqual(statuses(without.result), ["routed", "failed"]);
  assert.deepEqual(without.result.vias, []);
  // Plated holes take a top trace at any pin: no via needed.
  const plated = routed({...crossing, board: pcbBoard({...crossing.board, plated: true})});
  assert.deepEqual(statuses(plated.result), ["routed", "routed"]);
  assert.deepEqual(plated.result.vias, []);
  assert.deepEqual(errors(plated.wired), []);
});

test("A bottom-only SMD pad needs a bottom trace even across a wall on plated and unplated boards", () => {
  for (const plated of [false, true]) {
    const board = smallPcb({
      cols: 7, rows: 3, layers: 2, plated, nets: [["J1.1", "R1.1"]],
      headers: [["J1", [0, 1]]], resistors: [["R1", [6, 1], [6, 0], "resistor-1206"]],
      traces: [trace([3, 0], [3, 2])],
    });
    const {result, wired} = routed(board);
    assert.deepEqual(statuses(result), ["routed"], `${plated ? "plated" : "unplated"} PCB`);
    assert.equal(result.vias.length, plated ? 1 : 2);
    assert.ok(result.wires.some(wire => wire.side === undefined), "crosses the wall on top");
    const atPad = result.wires.filter(wire => [wire.from, wire.to].some(([x, y]) => x === 6 && y === 1));
    assert.deepEqual(atPad.map(wire => wire.side), ["bottom"]);
    assert.equal(validateRequirements(wired).status, "match");
    assert.deepEqual(errors(wired), []);
  }
});

// A net that only passes between the two pads of a chip's column, across an eight-hole board the chip's two
// columns of pins cross from edge to edge.
const wall = (setup = {}) => smallPcb({
  cols: 8, rows: 4, layers: 1, nets: [["R1.1", "R2.1"]], ics: [["U1", [2, 0]]],
  resistors: [["R1", [0, 1], [0, 0]], ["R2", [7, 2], [7, 3]]], ...setup,
});

test("A net that can only pass between two pads takes the half grid with the narrow trace, and nothing less than the rules", () => {
  const {result, wired} = routed(wall());
  assert.deepEqual(statuses(result), ["routed"]);
  const narrow = wired.board.rules.narrowTrace;
  assert.ok(result.wires.some(wire => wire.widthMm === narrow), "the narrow trace between the pads");
  assert.ok(result.wires.some(wire => wire.widthMm > narrow), "the signal trace where it fits");
  const ends = result.wires.flatMap(wire => [wire.from, wire.to, ...(wire.via ?? [])]);
  assert.ok(ends.some(at => at.some(x => !Number.isInteger(x))), "half-grid points");
  assert.deepEqual(errors(wired), []);
  assert.ok(!checkBoard(wired).some(problem => problem.kind === "trace-clearance"));
  assert.equal(validateRequirements(wired).status, "match");
  // Every place written is read back, none dropped for lying between holes.
  const back = readBack(wired);
  assert.equal(back.wires.length, wired.wires.length);
  assert.deepEqual(back.wires, wired.wires);
  // It goes where the rules let it, and no further: raise the clearance until the gap is too narrow even for the narrow trace.
  const tight = routed(wall({rules: {clearance: 0.4}}));
  assert.deepEqual(statuses(tight.result), ["failed"]);
  assert.equal(tight.result.nets[0].reason, "no-room");
  assert.deepEqual(tight.result.wires, []);
  // And with the half grid off there's no way through either.
  const whole = routed(wall(), {...quick, halfGrid: false});
  assert.deepEqual(statuses(whole.result), ["failed"]);
  assert.deepEqual(whole.result.wires, []);
});

test("Vias stand at empty whole holes that no part covers", () => {
  const boards = [blinkerPcb({layers: 2}), smallPcb({
    cols: 7, rows: 3, layers: 2, nets: [["J1.1", "J2.1"], ["J3.1", "J4.1"]],
    headers: [["J1", [0, 1]], ["J2", [6, 1]], ["J3", [3, 0]], ["J4", [3, 2]]],
  })];
  let seen = 0;
  for (const project of boards) {
    const {result} = routed(project, {effort: "thorough"});
    const parts = partPins(project);
    const taken = new Set(parts.flatMap(part => [...part.pins.map(pin => pin.at), ...part.coveredHoles]).map(at => at.join(",")));
    for (const via of result.vias) {
      seen++;
      assert.ok(via.every(Number.isInteger), `${via} is on a whole hole`);
      assert.ok(!taken.has(via.join(",")), `${via} has a pin or a body`);
      assert.ok(via[0] >= 0 && via[1] >= 0 && via[0] < project.board.cols && via[1] < project.board.rows);
    }
  }
  assert.ok(seen >= 1);
});

// A header's pin with a ring of another net's copper on the solder side round it: the only way out is the top.
const ring = setup => smallPcb({
  cols: 9, rows: 7, layers: 2, nets: [["J1.1", "R1.1"]], headers: [["J1", [4, 3]]], resistors: [["R1", [8, 0], [8, 1]]],
  traces: [trace([3, 2], [5, 2]), trace([5, 2], [5, 4]), trace([5, 4], [3, 4]), trace([3, 4], [3, 2])], ...setup,
});

test("A top trace reaches a pin nobody can solder from above only when the holes are plated", () => {
  const unplated = routed(ring());
  assert.deepEqual(statuses(unplated.result), ["failed"]);
  assert.deepEqual(unplated.result.wires, []);
  assert.deepEqual(unplated.result.vias, []);
  const plated = routed(ring({plated: true}));
  assert.deepEqual(statuses(plated.result), ["routed"]);
  const [pin] = partPins(plated.wired).find(part => part.ref === "J1").pins;
  assert.ok(plated.result.wires.some(wire => wire.side === undefined && [wire.from, wire.to].some(at => at[0] === pin.at[0] && at[1] === pin.at[1])));
  // Nothing wrong with it: what the ring and the resistor's free lead are is said, not errors or top traces on pins.
  assert.deepEqual(errors(plated.wired), []);
  assert.ok(!checkBoard(plated.wired).some(problem => problem.kind === "top-trace-unsolderable"));
});

test("A route that breaks the clearance is taken back out and reported, and the rule is one of the router's faults", () => {
  assert.ok(ROUTING_FAULTS.has("trace-clearance"));
  assert.ok(ROUTING_FAULTS.has("top-trace-unsolderable"));
  // Between the chip's pads only the narrow trace keeps its distance; the signal trace there is 0.013 mm short of it on each side.
  const project = wall();
  const {rules} = project.board;
  const amend = ({wires}) => wires.forEach((wire, i) => {
    wires[i] = {...wire, widthMm: rules.trace};
  });
  const result = autoroute(project, quick, {...steady, amend});
  assert.equal(result.nets[0].status, "failed");
  assert.equal(result.nets[0].reason, "checks");
  assert.equal(result.nets[0].wires, 0);
  assert.deepEqual(result.wires, []);
  // What it laid is what the check would have found.
  const faulty = withAdditions(project, autoroute(project, quick, steady).wires.map(wire => ({...wire, widthMm: rules.trace})), [], []);
  assert.ok(checkBoard(faulty).some(problem => problem.kind === "trace-clearance" && problem.level === "error"));
});

test("Routing from scratch takes a PCB's traces and vias away, so the router starts clean", () => {
  const project = blinkerPcb({layers: 2});
  const {wired} = routed(project);
  const viaBoard = {...wired, board: {...wired.board, vias: [[9, 9]]}};
  const bare = withoutWiring(viaBoard, {cuts: true});
  assert.deepEqual(bare.wires, []);
  assert.deepEqual(bare.board.vias, []);
  const again = routed(bare);
  assert.deepEqual(statuses(again.result), Array(8).fill("routed"));
});

test("Traces already on the board stay, and the router routes round them to finish what's missing", () => {
  const project = blinkerPcb({layers: 2});
  const {wired} = routed(project);
  const partly = {...wired, wires: wired.wires.slice(0, 8)};
  const missing = computeNets(partly).nets.filter(net => net.pins.length).length;
  assert.ok(missing > 8);
  const {result, wired: done} = routed(partly);
  assert.ok(statuses(result).includes("already"));
  assert.deepEqual(errors(done), []);
  assert.equal(validateRequirements(done).status, "match");
  assert.deepEqual(done.wires.slice(0, 8), partly.wires);
});

test("Existing half-grid stubs are extended on their own copper side without duplicating them", () => {
  for (const side of ["bottom", "top"]) {
    for (const stubRef of ["J1", "J2"]) {
      const project = smallPcb({
        cols: 7, rows: 3, layers: side === "bottom" ? 1 : 2, plated: true, nets: [["J1.1", "J2.1"]],
        headers: [[stubRef, [0, 1]], [stubRef === "J1" ? "J2" : "J1", [6, 1]]],
        traces: [trace([0, 1], [3.5, 1], side)],
      });
      const {result, wired} = routed(project);
      assert.deepEqual(statuses(result), ["routed"]);
      assert.deepEqual(result.vias, []);
      assert.equal(result.wires.length, 1);
      const [extension] = result.wires;
      const [from, to] = [extension.from, extension.to].sort(([a], [b]) => a - b);
      assert.deepEqual({...extension, from, to}, trace([3.5, 1], [6, 1], side));
      assert.deepEqual(errors(wired), []);
      assert.equal(validateRequirements(wired).status, "match");
    }
  }
});

test("Two stubs touching opposite faces at a padless whole point join only with a via", () => {
  const project = smallPcb({
    cols: 7, rows: 3, layers: 2, plated: true, nets: [["J1.1", "R1.1"]],
    headers: [["J1", [0, 1]]], resistors: [["R1", [6, 1], [6, 0], "resistor-1206"]],
    traces: [trace([0, 1], [3, 1], "top"), trace([6, 1], [3, 1]), trace([2, 0], [2, 2])],
  });
  const without = routed(project, {...quick, vias: false});
  assert.deepEqual(statuses(without.result), ["failed"]);
  assert.equal(without.result.nets[0].reason, "no-room");
  assert.deepEqual(without.result.wires, []);
  assert.deepEqual(without.result.vias, []);

  const {result, wired} = routed(project);
  assert.deepEqual(statuses(result), ["routed"]);
  assert.deepEqual(result.wires, []);
  assert.deepEqual(result.vias, [[3, 1]]);
  assert.equal(validateRequirements(wired).status, "match");
  assert.deepEqual(errors(wired), []);
});

test("A row of forty pins fans out to a chip's pins on a big board, both sides, without errors", () => {
  const ic = {ref: "U1", instanceId: "u1", name: "DIP-40", category: "ics.custom", at: [10, 8], widthPin: 4, heightPin: 20, rotation: 0, pinDescription: {}};
  const header = {ref: "J1", instanceId: "j1", definitionId: "header-pins", at: [10, 36], rotation: 0, rows: 1, cols: 40};
  const base = {version: 22, board: pcbBoard({cols: 63, rows: 39}), pads: [], wires: [], placedIcs: [ic], placedStandardComponents: [], placedAdvancedComponents: [header], customIcs: []};
  const parts = partPins(base);
  const project = {...base, requirements: {
    validate: true,
    components: parts.map(part => ({id: part.ref.toLowerCase(), ref: part.ref, name: part.part, pins: part.pins.map(({pin}) => ({pin}))})),
    nets: Array.from({length: 20}, (_, i) => ({id: `n${i + 1}`, pins: [{componentId: "u1", pin: i + 1}, {componentId: "j1", pin: i + 1}]})),
    unused: [],
  }};
  const {result, wired} = routed(project);
  assert.deepEqual(statuses(result), Array(20).fill("routed"));
  assert.deepEqual(errors(wired), []);
});

test("The same seed gives the same PCB routes, and another board type routes as it always did", () => {
  const project = blinkerPcb({layers: 2});
  const first = autoroute(project, {effort: "thorough"}, {...steady, seed: 7});
  const second = autoroute(project, {effort: "thorough"}, {...steady, seed: 7});
  assert.deepEqual(second.wires, first.wires);
  assert.deepEqual(second.vias, first.vias);
});

test("Perfboard, stripboard and breadboard routes are what they were before the PCB router", () => {
  const golden = JSON.parse(readFileSync(new URL("./fixtures/autoroute-golden.json", import.meta.url), "utf8"));
  const bare = project => ({...project, wires: [], board: project.board.type === "stripboard" ? {...project.board, cuts: []} : project.board});
  const stripboard = readExample("stripboard-555-blinker.json");
  const boards = {
    perfboard: readExample("perfboard-555-blinker.json"),
    stripboard: {...stripboard, requirements: stripboard.requirements ?? createRequirements(stripboard, true)},
    breadboard: layoutProject(readExample("perfboard-555-blinker.json"), "breadboard"),
  };
  for (const [name, project] of Object.entries(boards)) {
    for (const effort of ["fast", "thorough"]) {
      const {wires, cuts, nets, stats} = autoroute(bare(project), {effort}, steady);
      assert.deepEqual(JSON.parse(JSON.stringify({wires, cuts, nets, stats})), golden[`${name}-${effort}`], `${name} ${effort}`);
    }
  }
});

// ---- Applying an answer as one undoable step (src/features/route-change.ts: what the editor records).

// What the history entries do to a project file's wires and vias, forwards and back, as the editor's undo does.
function replay(project, change, direction) {
  const wires = [...project.wires];
  let vias = project.board.vias;
  const run = item => {
    if (item.kind === "batch") return (direction === "apply" ? item.changes : [...item.changes].reverse()).forEach(run);
    if (item.kind === "line" && item.type === "replace") {
      const [from, to] = direction === "apply" ? [item.removed, item.added] : [item.added, item.removed];
      wires.splice(0, from.length, ...to.map(line => line.wire));
      return;
    }
    if (item.kind === "line") {
      const put = (item.type === "add") === (direction === "apply");
      if (put) wires.push(item.line.wire);
      else wires.splice(wires.indexOf(item.line.wire), 1);
      return;
    }
    if (item.kind === "board") vias = (direction === "apply" ? item.to : item.from).pcb.vias;
    else assert.fail(`unexpected ${item.kind}`);
  };
  run(change);
  return {...project, wires, board: {...project.board, vias}};
}

test("An answer with wires and vias is one history step that undoes to the same file, byte for byte", () => {
  const project = smallPcb({
    cols: 7, rows: 3, layers: 2, nets: [["J1.1", "J2.1"], ["J3.1", "J4.1"]],
    headers: [["J1", [0, 1]], ["J2", [6, 1]], ["J3", [3, 0]], ["J4", [3, 2]]],
  });
  const {result, wired} = routed(project);
  assert.ok(result.wires.length > 0 && result.vias.length > 0);
  const setup = {pcb: {layers: 2, rules: project.board.rules, plated: false, vias: project.board.vias}};
  const lines = result.wires.map(wire => ({wire}));
  const batch = routeBatch({added: lines, gone: [], vias: result.vias, fromScratch: false, setup});
  assert.equal(batch.type, "batch");
  assert.equal(batch.changes.filter(change => change.kind === "line" && change.type === "add").length, result.wires.length);
  const sets = batch.changes.filter(change => change.kind === "board");
  assert.equal(sets.length, 1);
  assert.deepEqual(sets[0].from.pcb.vias, []);
  assert.deepEqual(sets[0].to.pcb.vias, result.vias);
  assert.equal(batch.changes.length, result.wires.length + 1);
  const before = JSON.stringify(project);
  const after = replay(project, batch, "apply");
  assert.deepEqual(after.wires, wired.wires);
  assert.deepEqual(after.board.vias, wired.board.vias);
  assert.equal(JSON.stringify(replay(after, batch, "revert")), before);

  // From scratch the old wires go in the same step, and the vias are the answer's, not added to the old.
  const old = {...wired, board: {...wired.board, vias: [[1, 1], [5, 1]]}};
  const next = routeBatch({added: lines, gone: old.wires.map(wire => ({wire})), vias: result.vias, fromScratch: true, setup: {pcb: {...setup.pcb, vias: old.board.vias}}});
  assert.equal(next.changes.filter(change => change.type === "replace").length, 1);
  assert.deepEqual(next.changes.find(change => change.kind === "board").to.pcb.vias, result.vias);
  assert.equal(JSON.stringify(replay(replay(old, next, "apply"), next, "revert")), JSON.stringify(old));

  // Nothing to add, nothing to record; a board that isn't a PCB records no vias.
  assert.equal(routeBatch({added: [], gone: [], vias: [], fromScratch: false, setup}), undefined);
  assert.equal(routeBatch({added: lines, gone: [], vias: result.vias, fromScratch: false, setup: {}}).changes.length, lines.length);
});

test("A PCB's file version holds what the router laid", () => {
  const {wired} = routed(blinkerPcb({layers: 2}));
  assert.equal(fileVersionFor(wired), 22);
});

// A trace's corners and ends, as the points it runs through.
const tracePoints = wire => [wire.from, ...(wire.via ?? []), wire.to];
const hasDiagonal = wires => wires.some(wire => tracePoints(wire).some((at, i, all) => i > 0
  && at[0] !== all[i - 1][0] && at[1] !== all[i - 1][1]));

test("A PCB's traces run at 45 degrees unless told otherwise, and no other board's wires do", () => {
  assert.equal(defaultAutorouteOptions("pcb").diagonals, true);
  assert.equal(readAutorouteOptions({}, "pcb").diagonals, true);
  assert.equal(readAutorouteOptions({diagonals: false}, "pcb").diagonals, false);
  for (const type of ["perfboard", "stripboard", "breadboard"]) assert.equal(readAutorouteOptions({}, type).diagonals, false, type);
  // Two parts a diagonal apart, on a board with room: the default cuts the corner, and asking for square routes doesn't.
  const project = smallPcb({
    cols: 16, rows: 16, layers: 1, resistors: [["R1", [1, 1], [1, 3]], ["R2", [10, 11], [10, 13]]], nets: [["R1.2", "R2.1"]],
  });
  const byDefault = routed(project, {effort: "fast"});
  assert.deepEqual(statuses(byDefault.result), ["routed"]);
  assert.ok(hasDiagonal(byDefault.result.wires), "the default route bends at 45 degrees");
  const square = routed(project, {effort: "fast", diagonals: false});
  assert.deepEqual(statuses(square.result), ["routed"]);
  assert.ok(!hasDiagonal(square.result.wires), "square routes stay on the grid lines");
  assert.deepEqual(errors(byDefault.wired), []);
});
