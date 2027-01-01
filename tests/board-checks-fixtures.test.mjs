import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {after, test} from "node:test";
import {createServer} from "vite";

// demo/fixtures/board-checks-*.json: boards of deliberate mistakes, one of each kind of check, each labelled by a note on its hole
// and listed in the board's description. Their counts are what docs/testing-with-agents.md says the Nets panel shows.
const vite = await createServer({configFile: false, server: {middlewareMode: true, hmr: false, watch: {ignored: "**/*"}}, optimizeDeps: {disabled: true}});
after(() => vite.close());
const load = name => vite.ssrLoadModule(`/src/project-file/${name}.ts`);
const {readProjectFile} = await load("read-project-file");
const {checkBoard, problemPlaces} = await load("board-checks");

// A fixture the reader leaves something out of would show fewer mistakes than it's meant to.
function fixture(name) {
  const read = readProjectFile(JSON.parse(readFileSync(new URL(`../demo/fixtures/${name}`, import.meta.url), "utf8")));
  assert.equal(read.skipped ?? 0, 0, `${name} has entries that can't be read`);
  return read.project;
}
// As the Nets panel counts them (BoardProblems.tsx): what isn't a note and has no fold of its own, and the errors among them.
const OWN_FOLD = new Set(["backwards", "loose-pins", "stray-wires"]);
const counts = problems => {
  const shown = problems.filter(problem => problem.level !== "note" && !OWN_FOLD.has(problem.kind));
  return {problems: shown.length, errors: shown.filter(problem => problem.level === "error").length, notes: problems.filter(problem => problem.level === "note").length};
};

// Q1's old TO-92 footprint is a warning (a footprint only wrong in its body's depth), so 5 of the 39 are errors.
test("The perfboard fixture has 39 problems (5 of them errors) and 10 notes, as the testing guide says", () => {
  assert.deepEqual(counts(checkBoard(fixture("board-checks-perfboard.json"))), {problems: 39, errors: 5, notes: 10});
});

test("The stripboard fixture has 4 problems and 1 note, as the testing guide says", () => {
  assert.deepEqual(counts(checkBoard(fixture("board-checks-stripboard.json"))), {problems: 4, errors: 0, notes: 1});
});

test("The PCB fixture has the three checks only an etched PCB has, each at a hole with a note and a line in the description", () => {
  const project = fixture("board-checks-pcb.json");
  assert.equal(project.board.type, "pcb");
  // Bare holes, so a top trace can't reach a pin its part sits on.
  assert.equal(project.board.plated, false);
  assert.equal(project.board.layers, 2);
  const problems = checkBoard(project);
  assert.deepEqual(problems.map(problem => [problem.level, problem.kind]), [
    ["error", "trace-clearance"], ["warning", "top-trace-unsolderable"], ["note", "trace-under-part"],
  ]);
  // Each mistake's note is on a hole the problem is at: a pad of the copper too close, the pin the top trace can't reach, an end of the
  // trace under the part. (A trace under a part is also "at" that part's pins, one of which is another mistake's hole.)
  const labelled = [["trace-clearance", [5, 3], "Copper too close"], ["top-trace-unsolderable", [11, 6], "Top trace can't be soldered"], ["trace-under-part", [9, 5], "Note: trace under a part"]];
  assert.deepEqual(project.pads.map(pad => [pad.at, pad.note]).sort(), labelled.map(([, at, note]) => [at, note]).sort());
  for (const [kind, at, note] of labelled) {
    const problem = problems.find(entry => entry.kind === kind);
    const {holes, wires} = problemPlaces(problem, project);
    const where = [...holes, ...wires.flatMap(wire => [project.wires[wire].from, project.wires[wire].to])].map(hole => `${hole}`);
    assert.ok(where.includes(`${at}`), `${kind} is at ${at}`);
    // And a line of the description says what it is, in bold as the other fixtures' do.
    assert.ok(project.description.toLowerCase().includes(`**${note.replace(/^Note: /, "").toLowerCase()}:**`), `${kind}: "${note}" is a line of the description`);
  }
});
