import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readdirSync, readFileSync} from "node:fs";
import {after, test} from "node:test";
import {createServer} from "vite";

const vite = await createServer({configFile: false, server: {middlewareMode: true, hmr: false, watch: {ignored: "**/*"}}, optimizeDeps: {disabled: true}});
after(() => vite.close());
const load = name => vite.ssrLoadModule(`/src/project-file/${name}.ts`);
const {fileVersionFor} = await load("project-file");
const {readProjectFile} = await load("read-project-file");
const {BoardRefs} = await load("part-refs");
const {projectIcEntries} = await load("project-file");
const {
  circuitSources, emptyBreadboard, hasLayout, initialLayout, keepsLayout, LAYOUT_KINDS, layoutEntries, layoutLabel, layoutNameFor, layoutProject, layoutsOf, projectParts, registerLayoutKindForTests,
  unregisterLayoutKindForTests, withLayout, withTwinsInStep,
} = await load("layouts");

const read = name => readProjectFile(JSON.parse(readFileSync(new URL(`../examples/${name}`, import.meta.url), "utf8"))).project;
const golden = JSON.parse(readFileSync(new URL("./fixtures/layouts-golden.json", import.meta.url), "utf8"));

// ---- The golden fixture: what the two builds did before the builds became a list. ----

// Sorted keys, so the fixture doesn't depend on the order code happened to build an object in.
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().filter(key => value[key] !== undefined).map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
const digest = value => createHash("sha256").update(canonical(value)).digest("hex");

// Changes the facts the twins share (ref, value, colour, pin names) of every part in one layout.
function withChangedFacts(project, kind) {
  const next = structuredClone(project);
  const entries = kind === "breadboard" ? next.breadboard : next;
  if (!entries) return next;
  for (const entry of [...entries.placedIcs, ...entries.placedStandardComponents, ...entries.placedAdvancedComponents]) entry.ref = `${entry.ref}x`;
  for (const entry of entries.placedStandardComponents) {
    entry.value = entry.value ? `${entry.value}x` : "7";
    entry.color = "#123456";
  }
  for (const entry of entries.placedAdvancedComponents) entry.pinDescription = {0: "N0"};
  return next;
}

function summarize(file) {
  return {
    version: file.version, boardType: file.board.type, parts: file.placedIcs.length + file.placedStandardComponents.length + file.placedAdvancedComponents.length,
    wires: file.wires.length, digest: digest(file),
  };
}

function goldenFor(project) {
  const result = {fileVersion: fileVersionFor(project), hasBreadboard: !!project.breadboard};
  result.initial = [initialLayout(project), initialLayout(project, "breadboard")];
  result.projectParts = digest([...projectParts(project)].map(([id, entry]) => [id, entry.kind, entry.entry.ref]));
  result.board = summarize(layoutProject(project, "board"));
  result.breadboard = summarize(layoutProject(project, "breadboard"));
  result.twins = {};
  for (const kind of ["board", "breadboard"]) {
    result.twins[kind] = {
      unchanged: summarize(withTwinsInStep(project, kind)),
      changed: summarize(withTwinsInStep(withChangedFacts(project, kind), kind)),
    };
  }
  return result;
}

const examples = readdirSync(new URL("../examples/", import.meta.url)).filter(name => name.endsWith(".json") && name !== "index.json").sort();

test("Every example behaves as it did with two builds: file version, each build's file, the twins kept in step", () => {
  assert.deepEqual(examples, Object.keys(golden));
  for (const name of examples) assert.deepEqual(goldenFor(read(name)), golden[name], name);
});

test("Without a registered build the list is the board, the breadboard and the PCB", () => {
  assert.deepEqual([...LAYOUT_KINDS], ["board", "breadboard", "pcb"]);
});

// ---- A third build, registered for the test only. ----

const KIND = "testbuild", FIELD = "testBuild";
const definition = {
  kind: KIND, name: () => "test build", label: "Test build", field: FIELD, boardType: "perfboard",
  empty: () => ({board: {type: "perfboard", cols: 4, rows: 4}, pads: [], wires: [], placedIcs: [], placedStandardComponents: [], placedAdvancedComponents: []}),
};

// Runs `run` with the third build in the list, and takes it out again.
function withThirdBuild(run) {
  registerLayoutKindForTests(definition);
  try {
    return run();
  } finally {
    unregisterLayoutKindForTests(KIND);
  }
}

// The 555 blinker on three builds: its board, its breadboard and a third, soldered one, which has a part of its
// own (R9) that neither of the others has.
function threeBuilds() {
  const project = read("perfboard-555-blinker.json");
  const {board, pads, wires, placedIcs, placedStandardComponents, placedAdvancedComponents} = structuredClone(project);
  const third = {board, pads, wires, placedIcs, placedStandardComponents, placedAdvancedComponents};
  third.placedStandardComponents.push({ref: "R9", instanceId: "solo", definitionId: "resistor", from: [1, 1], to: [3, 1], value: "1k"});
  return {...project, [FIELD]: third};
}

const partsOf = entries => [...entries.placedIcs, ...entries.placedStandardComponents, ...entries.placedAdvancedComponents];
const twin = (entries, id) => partsOf(entries).find(part => part.instanceId === id);

test("A registered build has its entries, is put back by withLayout() and has parts in projectParts()", () => withThirdBuild(() => {
  assert.deepEqual([...LAYOUT_KINDS], ["board", "breadboard", "pcb", KIND]);
  const project = threeBuilds();
  assert.ok(hasLayout(project, KIND));
  assert.ok(!hasLayout(read("perfboard-555-blinker.json"), KIND));
  assert.equal(layoutEntries(project, KIND), project[FIELD]);
  assert.deepEqual(layoutEntries(read("perfboard-555-blinker.json"), KIND), definition.empty());
  assert.equal(layoutsOf(project).length, 3);

  // Its layout as a file of its own holds no other build, nor the board's build order.
  const view = layoutProject({...project, build: []}, KIND);
  assert.equal(view.placedStandardComponents.length, project[FIELD].placedStandardComponents.length);
  for (const field of ["breadboard", FIELD, "build"]) assert.ok(!(field in view), field);
  assert.equal(view.customIcs, project.customIcs);

  // Changed as a file, put back in its own place and nothing else's.
  const changed = {...view, wires: view.wires.slice(1)};
  const back = withLayout(project, KIND, changed);
  assert.equal(back[FIELD].wires.length, project[FIELD].wires.length - 1);
  assert.equal(back.wires, project.wires);
  assert.equal(back.breadboard, project.breadboard);
  assert.throws(() => withLayout(project, KIND, {...changed, board: project.breadboard.board}), /must be on a perfboard/);

  // Every part by identity on any build: the board's and the breadboard's are one part each, R9 is the third's alone.
  const parts = projectParts(project);
  assert.equal(parts.size, 12);
  assert.equal(partsOf(project).length, 11);
  assert.equal(parts.get("solo").entry.ref, "R9");
  assert.equal(parts.get("r1").entry, twin(project, "r1"), "the board's is the one kept for a part on several builds");
}));

test("A part on all three builds is one part: what one build's twin takes reaches the other two", () => withThirdBuild(() => {
  const project = threeBuilds();
  for (const id of ["r1", "u1", "j1"]) {
    for (const entries of [project, project.breadboard, project[FIELD]]) assert.ok(twin(entries, id), `${id} is on every build`);
  }
  // The builds this project has: the PCB is in the list, but not in this project.
  const builds = LAYOUT_KINDS.filter(kind => hasLayout(project, kind));
  assert.deepEqual(builds, ["board", "breadboard", KIND]);
  for (const from of builds) {
    const edited = structuredClone(project);
    const source = layoutEntries(edited, from);
    twin(source, "r1").ref = "R1b";
    twin(source, "r1").value = "22k";
    twin(source, "r1").color = "#ff0000";
    twin(source, "u1").ref = "U1b";
    twin(source, "j1").pinDescription = {1: "VIN", 2: "GND"};
    const synced = withTwinsInStep(edited, from);
    for (const kind of builds) {
      const entries = layoutEntries(synced, kind);
      assert.equal(twin(entries, "r1").ref, "R1b", `${from} to ${kind}`);
      assert.equal(twin(entries, "r1").value, "22k", `${from} to ${kind}`);
      assert.equal(twin(entries, "r1").color, "#ff0000", `${from} to ${kind}`);
      assert.equal(twin(entries, "u1").ref, "U1b", `${from} to ${kind}`);
      assert.deepEqual(twin(entries, "j1").pinDescription, {1: "VIN", 2: "GND"}, `${from} to ${kind}`);
    }
    // What isn't a shared fact stays where it is, and the part only one build has is left alone.
    assert.equal(twin(layoutEntries(synced, KIND), "solo").ref, "R9");
    assert.deepEqual(twin(synced, "r1").from, twin(project, "r1").from);
    assert.deepEqual(twin(synced.breadboard, "r1").from, twin(project.breadboard, "r1").from);
  }
  // Nothing to bring: the same project, not a copy.
  assert.equal(withTwinsInStep(project, "board"), project);
  assert.equal(withTwinsInStep(project, KIND), project);
}));

test("A new ref is free on all three builds, and the custom chips belong to the project", () => withThirdBuild(() => {
  const project = {...threeBuilds(), customIcs: [{id: "custom-chip", name: "MYCHIP", isCustom: true}]};
  const refs = new BoardRefs([...projectParts(project).values()].map(({entry}) => entry.ref));
  // R9 is only on the third build: a resistor made on the board must not take it, nor R1...R3.
  assert.equal(refs.claim("R9"), false);
  assert.equal(refs.claimNext("R"), "R4");
  assert.equal(refs.claimNext("R"), "R5");
  for (const kind of LAYOUT_KINDS) {
    assert.equal(layoutProject(project, kind).customIcs, project.customIcs, kind);
    assert.equal(withLayout(project, kind, layoutEntries(project, kind)).customIcs, project.customIcs, kind);
  }
}));

test("A build a project doesn't have yet is empty, and the first populated one is the one opened", () => withThirdBuild(() => {
  const board = read("perfboard-555-blinker.json");
  assert.equal(initialLayout(board), "board");
  const third = threeBuilds();
  assert.equal(initialLayout(third), "board", "the board, with every build populated and none preferred");
  assert.equal(initialLayout(third, KIND), KIND);
  assert.equal(initialLayout(third, "breadboard"), "breadboard");
  const onlyThird = {...third, pads: [], wires: [], placedIcs: [], placedStandardComponents: [], placedAdvancedComponents: []};
  delete onlyThird.breadboard;
  assert.equal(initialLayout(onlyThird), KIND, "the only one with anything on it");
  assert.equal(keepsLayout(KIND, third[FIELD]), true);
  assert.equal(keepsLayout(KIND, definition.empty()), false);
}));

test("Holding a registered build never changes the file's version, as a later build's own entry is skipped by older readers", () => withThirdBuild(() => {
  const project = read("perfboard-555-blinker.json");
  const before = fileVersionFor(project);
  // A wire bending at a half hole makes a file version 21, whichever build it's on, but a build left out of the loops.
  const third = structuredClone(threeBuilds()[FIELD]);
  third.wires = [{from: [1, 1], to: [4, 4], via: [[2.5, 1]]}];
  assert.equal(fileVersionFor({...project, [FIELD]: third}), before);
  assert.equal(fileVersionFor({...project, breadboard: {...project.breadboard, wires: third.wires}}), 21, "the same wire on the breadboard does");
  assert.equal(fileVersionFor(withLayout(project, KIND, third)), before);
  assert.equal(fileVersionFor(withTwinsInStep({...project, [FIELD]: third}, "board")), before);
  assert.equal(layoutProject({...project, [FIELD]: third}, KIND).version, 21, "but the build as a file of its own holds the wire like any other");
}));

test("Taking the registered build out leaves the list as it was, and the shipped ones stay", () => {
  registerLayoutKindForTests(definition);
  try {
    assert.throws(() => registerLayoutKindForTests(definition), /already/);
  } finally {
    unregisterLayoutKindForTests(KIND);
  }
  assert.deepEqual([...LAYOUT_KINDS], ["board", "breadboard", "pcb"]);
  assert.throws(() => unregisterLayoutKindForTests(KIND), /not a build a test added/);
  assert.throws(() => unregisterLayoutKindForTests("breadboard"), /not a build a test added/);
  assert.throws(() => unregisterLayoutKindForTests("pcb"), /not a build a test added/);
  assert.throws(() => layoutEntries(read("perfboard-555-blinker.json"), KIND), /no "testbuild" build/);
});

// ---- Build from another circuit: which build to take it from. ----

test("The builds a circuit can be taken from: every other build, the most populated first, ties in the list's order", () => {
  const counts = {board: 11, breadboard: 0, pcb: 0, [KIND]: 0};
  const parts = kind => counts[kind];
  // Three builds: the other two, the more populated first, a tie going to the one earlier in the list.
  assert.deepEqual(circuitSources("board", parts), [{kind: "breadboard", parts: 0}, {kind: "pcb", parts: 0}]);
  assert.deepEqual(circuitSources("breadboard", parts), [{kind: "board", parts: 11}, {kind: "pcb", parts: 0}]);
  counts.pcb = 4;
  assert.deepEqual(circuitSources("breadboard", parts), [{kind: "board", parts: 11}, {kind: "pcb", parts: 4}]);
  assert.deepEqual(circuitSources("board", parts), [{kind: "pcb", parts: 4}, {kind: "breadboard", parts: 0}]);
  counts.pcb = 0;
  withThirdBuild(() => {
    // Four: the other three.
    assert.deepEqual(circuitSources("breadboard", parts), [{kind: "board", parts: 11}, {kind: "pcb", parts: 0}, {kind: KIND, parts: 0}]);
    counts[KIND] = 5;
    assert.deepEqual(circuitSources("breadboard", parts), [{kind: "board", parts: 11}, {kind: KIND, parts: 5}, {kind: "pcb", parts: 0}]);
    counts.breadboard = 7;
    assert.deepEqual(circuitSources("board", parts), [{kind: "breadboard", parts: 7}, {kind: KIND, parts: 5}, {kind: "pcb", parts: 0}]);
    assert.deepEqual(circuitSources(KIND, parts), [{kind: "board", parts: 11}, {kind: "breadboard", parts: 7}, {kind: "pcb", parts: 0}]);
    counts.breadboard = 5;
    assert.deepEqual(circuitSources("board", parts).map(source => source.kind), ["breadboard", KIND, "pcb"], "a tie goes to the one earlier in the list");
    counts.breadboard = counts[KIND] = counts.board = 0;
    assert.deepEqual(circuitSources("board", parts).map(source => source.kind), ["breadboard", "pcb", KIND]);
  });
});

// ---- What each build is called, and what's worth keeping. ----

test("A build is called what its entry in the list says, for the board by its own board", () => {
  assert.equal(layoutNameFor("board", {type: "perfboard"}), "perfboard");
  assert.equal(layoutNameFor("board", {type: "stripboard"}), "stripboard");
  assert.equal(layoutNameFor("breadboard", {type: "perfboard"}), "breadboard");
  assert.equal(layoutNameFor("pcb", {type: "perfboard"}), "PCB");
  assert.deepEqual(LAYOUT_KINDS.map(layoutLabel), ["Board", "Breadboard", "PCB"]);
  withThirdBuild(() => {
    assert.equal(layoutNameFor(KIND, {type: "perfboard"}), "test build");
    assert.equal(layoutLabel(KIND), "Test build");
  });
});

test("A breadboard is kept for what's on it or for a size, arrangement or space other than a new one's", () => {
  const empty = emptyBreadboard();
  assert.equal(keepsLayout("breadboard", empty), false);
  assert.equal(keepsLayout("breadboard", emptyBreadboard("full")), true);
  assert.equal(keepsLayout("breadboard", emptyBreadboard({size: "half", arrangement: ["A", "B"], gap: 2})), true);
  assert.equal(keepsLayout("breadboard", {...empty, board: {...empty.board, offBoardSpace: 2}}), true);
  assert.equal(keepsLayout("breadboard", {...empty, wires: [{from: [1, 1], to: [1, 3]}]}), true);
  // A board that isn't a breadboard never is one, whatever is on it.
  const perfboard = {...empty, board: {type: "perfboard", cols: 4, rows: 4}, wires: [{from: [1, 1], to: [1, 3]}]};
  assert.equal(keepsLayout("breadboard", perfboard), false);
});

test("A custom chip only a third build has keeps its datasheet link in the project's chips", () => withThirdBuild(() => {
  const LINK = "https://example.com/mychip.pdf";
  const project = threeBuilds();
  const chip = {...project[FIELD].placedIcs[0], name: "MYCHIP", datasheet: LINK, instanceId: "mychip", ref: "U9"};
  const catalog = [{id: 1, name: "MYCHIP", isCustom: true, datasheet: LINK}];
  assert.equal(projectIcEntries(catalog, project)[0].datasheet, undefined, "on no build: the link stays private");
  const third = {...project, [FIELD]: {...project[FIELD], placedIcs: [...project[FIELD].placedIcs, chip]}};
  assert.equal(projectIcEntries(catalog, third)[0].datasheet, LINK);
}));
