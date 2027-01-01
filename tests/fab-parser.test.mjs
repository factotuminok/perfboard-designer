import assert from "node:assert/strict";
import {readdirSync, readFileSync} from "node:fs";
import {after, test} from "node:test";
import {createServer} from "vite";
import {pcbFixtures} from "./pcb-router-fixtures.mjs";

// The fabrication reader (src/board-render/fab/read-fab.ts): what the native writer wrote, read back as the copper the
// board has, and what a foreign program's files may hold, read or reported as not read.
const vite = await createServer({configFile: false, server: {middlewareMode: true, hmr: false, watch: {ignored: "**/*"}}, optimizeDeps: {disabled: true}});
after(() => vite.close());
const src = name => vite.ssrLoadModule(`/src/${name}.ts`);
const project = name => src(`project-file/${name}`);
const {readFabrication} = await src("board-render/fab/read-fab");
const {fabricationFiles, fabFrame} = await src("board-render/fab/index");
const {autoroute, withAdditions} = await project("autoroute/autoroute");
const {computeNets} = await project("nets");
const {partPins} = await project("pin-positions");
const {pcbCopper} = await project("pcb/pcb-copper");
const {copperDistance, mmOf} = await project("pcb/copper");
const {pcbBoard} = await project("pcb/pcb-board");
const {PCB_APPEARANCE} = await project("board-appearance");
const {blinkerPcb, smallPcb} = await pcbFixtures(project);

const WHEN = new Date(2024, 4, 17, 9, 30, 20);
const steady = {now: () => 0};
const routed = (board, options = {effort: "fast"}) => {
  const result = autoroute(board, options, steady);
  return withAdditions(board, result.wires, result.cuts, result.vias);
};
const read = (text, name = "layer.gbr") => readFabrication([{name, text}]);
const only = preview => {
  assert.equal(preview.layers.length, 1);
  return preview.layers[0];
};

// ---- The native writer's files, read back ----

// The same copper as the board's shapes (mm, Y down, the board's top-left hole the origin).
function copperOf(layer, frame) {
  const at = ([x, y]) => [x + frame.left, frame.bottom - y];
  return layer.marks.map(mark => {
    if (mark.kind === "flash") {
      const [x, y] = at(mark.at);
      const {shape, width, height} = mark.aperture;
      if (shape === "C") return {kind: "round", x, y, radius: width / 2};
      return {kind: "rect", left: x - width / 2, top: y - height / 2, right: x + width / 2, bottom: y + height / 2};
    }
    assert.equal(mark.kind, "stroke");
    assert.equal(mark.aperture.shape, "C");
    return {kind: "stroke", points: mark.points.map(at), width: mark.aperture.width};
  });
}

const canonical = shape => {
  const r = n => Math.round(n * 1e4) / 1e4;
  switch (shape.kind) {
    case "round": return `round ${r(shape.x)} ${r(shape.y)} ${r(shape.radius)}`;
    case "rect": return `rect ${r(shape.left)} ${r(shape.top)} ${r(shape.right)} ${r(shape.bottom)}`;
    default: return `stroke ${r(shape.width)} ${shape.points.map(([x, y]) => `${r(x)},${r(y)}`).join(" ")}`;
  }
};

// Drills as they're read: a flash per hole, the tool's diameter its aperture's.
const drillsOf = (layer, frame) => layer.marks.map(mark => {
  assert.equal(mark.kind, "flash");
  return {x: mark.at[0] + frame.left, y: frame.bottom - mark.at[1], diameter: mark.aperture.width};
});

// What the parsed layers say is connected: copper touching on its own side, joined through every drilled hole that has copper
// on it, then the pins on that copper. Groups of two pins or more, each "REF.pin", sorted.
function parsedPinGroups(board, preview, frame) {
  const sides = {top: "F_Cu.gtl", bottom: "B_Cu.gbl"};
  const marks = [];
  for (const [side, name] of Object.entries(sides)) {
    const layer = preview.layers.find(entry => entry.name === name);
    if (layer) for (const shape of copperOf(layer, frame)) marks.push({side, shape});
  }
  const parent = marks.map((_, i) => i);
  const find = i => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const join = (i, j) => { parent[find(i)] = find(j); };
  const SLACK = 1e-5; // Coordinates are written to a millionth of a millimetre.
  marks.forEach((a, i) => marks.forEach((b, j) => {
    if (j > i && a.side === b.side && copperDistance(a.shape, b.shape) <= SLACK) join(i, j);
  }));
  const through = at => marks.flatMap((mark, i) => copperDistance(mark.shape, {kind: "round", x: at[0], y: at[1], radius: 0}) <= SLACK ? [i] : []);
  for (const layer of preview.layers.filter(entry => entry.kind === "drill")) {
    for (const hole of drillsOf(layer, frame)) {
      const on = through([hole.x, hole.y]);
      for (const i of on) join(i, on[0]);
    }
  }
  const groups = new Map();
  for (const part of partPins(board)) {
    for (const {pin, at} of part.pins) {
      const [x, y] = mmOf(at);
      const on = through([x, y]);
      if (!on.length) continue;
      const root = find(on[0]);
      on.forEach(i => join(i, on[0]));
      const key = find(root);
      groups.set(key, [...(groups.get(key) ?? []), `${part.ref}.${pin}`]);
    }
  }
  // A group's key may have moved on a later join: merge groups that now share a root.
  const merged = new Map();
  for (const [key, pins] of groups) {
    const root = find(key);
    merged.set(root, [...(merged.get(root) ?? []), ...pins]);
  }
  return [...merged.values()].map(pins => [...new Set(pins)].sort()).filter(pins => pins.length > 1).sort((a, b) => a[0].localeCompare(b[0]));
}

const netGroups = board => computeNets(board).nets
  .map(net => net.pins.map(pin => `${pin.ref}.${pin.pin}`).sort())
  .filter(pins => pins.length > 1)
  .sort((a, b) => a[0].localeCompare(b[0]));

function roundTrips(board, label) {
  const set = fabricationFiles(board, {when: WHEN});
  const frame = fabFrame(board.board);
  const preview = readFabrication(set.files.map(({name, text}) => ({name, text})));
  assert.deepEqual(preview.issues, [], `${label}: the writer's files read without an issue`);
  assert.deepEqual(preview.layers.map(layer => layer.name), set.files.map(file => file.name), label);

  // Each layer's kind and side come from the X2 attributes (the names agree with them).
  const expected = {
    "F_Cu.gtl": ["copper", "top"], "B_Cu.gbl": ["copper", "bottom"], "F_Mask.gts": ["mask", "top"], "B_Mask.gbs": ["mask", "bottom"],
    "F_Silkscreen.gto": ["silk", "top"], "B_Silkscreen.gbo": ["silk", "bottom"], "Edge_Cuts.gm1": ["outline", "both"],
    "PTH.drl": ["drill", "both"], "NPTH.drl": ["drill", "both"],
  };
  for (const layer of preview.layers) assert.deepEqual([layer.kind, layer.side], expected[layer.name], `${label}: ${layer.name}`);

  // The copper read back is the board's copper, shape for shape.
  const items = pcbCopper(board);
  for (const side of ["top", "bottom"]) {
    const layer = preview.layers.find(entry => entry.name === (side === "top" ? "F_Cu.gtl" : "B_Cu.gbl"));
    const wanted = items.filter(item => item.side === side).map(item => canonical(item.shape)).sort();
    assert.deepEqual(layer ? copperOf(layer, frame).map(canonical).sort() : [], wanted, `${label}: ${side} copper`);
  }

  // The outline is the frame's four sides in one stroke.
  const [outline] = preview.layers.find(layer => layer.kind === "outline").marks;
  assert.equal(outline.kind, "stroke");
  const box = outline.points.map(([x, y]) => [x + frame.left, frame.bottom - y]);
  const near = (a, b) => Math.abs(a - b) < 1e-5;
  assert.ok(box.every(([x, y]) => (near(x, frame.left) || near(x, frame.right)) && (near(y, frame.top) || near(y, frame.bottom))), `${label}: outline corners`);
  assert.ok(near(box[0][0], box[box.length - 1][0]) && near(box[0][1], box[box.length - 1][1]));

  // The connections the files make are the ones the board has.
  assert.deepEqual(parsedPinGroups(board, preview, frame), netGroups(board), `${label}: nets`);
  return {preview, frame};
}

test("the 555 blinker's fabrication files read back as its copper, drills and nets, on one side and on two", () => {
  for (const layers of [1, 2]) {
    const board = routed(blinkerPcb({layers}));
    assert.ok(board.wires.length >= 8);
    const {preview, frame} = roundTrips(board, `555 on ${layers} sides`);
    const pins = partPins(board).flatMap(part => part.pins.map(({at}) => mmOf(at)));
    const holes = preview.layers.filter(layer => layer.kind === "drill").flatMap(layer => drillsOf(layer, frame));
    // Every pin is drilled, at the board's drill.
    for (const [x, y] of pins) {
      assert.ok(holes.some(hole => Math.hypot(hole.x - x, hole.y - y) < 1e-3 && Math.abs(hole.diameter - board.board.rules.drill) < 1e-3), `${x},${y} is drilled`);
    }
    assert.equal(preview.layers.some(layer => layer.name === "F_Cu.gtl"), layers === 2);
  }
});

test("a two-sided board with vias: the layers are joined only through its drilled holes", () => {
  const crossing = smallPcb({
    cols: 7, rows: 3, layers: 2, nets: [["J1.1", "J2.1"], ["J3.1", "J4.1"]],
    headers: [["J1", [0, 1]], ["J2", [6, 1]], ["J3", [3, 0]], ["J4", [3, 2]]],
  });
  for (const plated of [false, true]) {
    const board = routed({...crossing, board: pcbBoard({...crossing.board, plated})});
    assert.ok(board.wires.some(wire => wire.side === undefined) && board.wires.some(wire => wire.side === "bottom"), "traces on both sides");
    const label = plated ? "plated" : "unplated";
    const {preview, frame} = roundTrips(board, label);
    if (!plated) assert.ok(board.board.vias.length >= 1);
    const groups = parsedPinGroups(board, preview, frame);
    assert.deepEqual(groups, [["J1.1", "J2.1"], ["J3.1", "J4.1"]], label);

    // Take the drills away and each via and pin stops joining the two sides: the parsed nets fall apart.
    const noDrills = {...preview, layers: preview.layers.filter(layer => layer.kind !== "drill")};
    if (board.board.vias.length) assert.notDeepEqual(parsedPinGroups(board, noDrills, frame), groups, `${label}: the via's drill joins the sides`);
  }
});

test("a known board: holes, silkscreen and masks are read with their positions and sizes", () => {
  const board = {
    version: 22, board: pcbBoard({cols: 4, rows: 4, appearance: {...PCB_APPEARANCE, mounting: true}, vias: [[1, 2]], plated: true}), pads: [],
    wires: [{kind: "trace", widthMm: 0.4064, from: [3, 0], to: [1, 2], via: [[3, 2]], side: "bottom"}],
    placedIcs: [], placedAdvancedComponents: [], customIcs: [],
    placedStandardComponents: [{ref: "R1", definitionId: "resistor", from: [0, 0], to: [3, 0]}],
  };
  const {preview, frame} = roundTrips(board, "known");
  const drills = Object.fromEntries(preview.layers.filter(layer => layer.kind === "drill").map(layer => [layer.name, drillsOf(layer, frame)]));
  assert.equal(drills["PTH.drl"].length, 3, "two leads and a via");
  assert.ok(drills["NPTH.drl"].length >= 1, "mounting holes");
  const silk = preview.layers.find(layer => layer.name === "F_Silkscreen.gto");
  assert.ok(silk.marks.length > 0 && silk.marks.every(mark => mark.kind !== "region"));
  // A mask's openings are its pads, 0.05 mm bigger each way.
  const mask = preview.layers.find(layer => layer.name === "B_Mask.gbs");
  assert.ok(mask.marks.every(mark => mark.kind === "flash" && mark.dark));
  assert.equal(mask.marks.length, 2);
});

// ---- RS-274X, as other programs write it ----

const gerber = (...lines) => lines.join("\n") + "\n";

test("apertures: circle, rectangle and obround (with and without a hole), inch units and every digit format", () => {
  const mm = only(read(gerber(
    "%FSLAX33Y33*%", "%MOMM*%", "%ADD10C,1.5*%", "%ADD11R,2.0X1.0*%", "%ADD12O,3.0X1.2*%", "%ADD13C,2.0X0.8*%", "%ADD14R,2.0X1.0X0.4*%",
    "D10*", "X1000Y2000D03*", "D11*", "X-3500Y0D03*", "D12*", "Y1500D03*", "D13*", "X0Y0D03*", "D14*", "X100Y100D03*", "M02*",
  )));
  assert.deepEqual(mm.marks.map(mark => [mark.at, mark.aperture]), [
    [[1, 2], {shape: "C", width: 1.5, height: 1.5}],
    [[-3.5, 0], {shape: "R", width: 2, height: 1}],
    [[-3.5, 1.5], {shape: "O", width: 3, height: 1.2}],
    [[0, 0], {shape: "C", width: 2, height: 2, hole: 0.8}],
    [[0.1, 0.1], {shape: "R", width: 2, height: 1, hole: 0.4}],
  ]);
  assert.ok(mm.marks.every(mark => mark.dark));

  const leading = read(gerber("%FSLAX24Y24*%", "%MOIN*%", "%ADD10C,0.05*%", "D10*", "X10000Y5000D02*", "X20000D01*", "M02*"));
  assert.deepEqual(leading.issues, []);
  const [stroke] = only(leading).marks;
  assert.deepEqual(stroke.points.map(point => point.map(n => Math.round(n * 1e6) / 1e6)), [[25.4, 12.7], [50.8, 12.7]]);
  assert.ok(Math.abs(stroke.aperture.width - 1.27) < 1e-9);

  const trailing = read(gerber("%FSTAX24Y24*%", "%MOIN*%", "%ADD10C,0.01*%", "D10*", "X01Y02D03*", "M02*"));
  assert.deepEqual(trailing.issues, []);
  assert.deepEqual(only(trailing).marks[0].at.map(n => Math.round(n * 1e6) / 1e6), [25.4, 50.8]);

  // No zeros omitted at all: every coordinate is written in full.
  const full = read(gerber("%FSAX25Y25*%", "%MOMM*%", "%ADD10C,1*%", "D10*", "X0150000Y0025000D03*", "M02*"));
  assert.deepEqual(full.issues, []);
  assert.deepEqual(only(full).marks[0].at.map(n => Math.round(n * 1e6) / 1e6), [1.5, 0.25]);

  // Y stays where it was when a word leaves it out; a modal D-code repeats.
  const modal = only(read(gerber("%FSLAX33Y33*%", "%MOMM*%", "%ADD10C,0.2*%", "D10*", "X1000Y1000D02*", "X2000D01*", "Y2000*", "M02*")));
  assert.deepEqual(modal.marks[0].points, [[1, 1], [2, 1], [2, 2]]);
});

test("region fill and polarity: G36/G37 contours, %LPC% and %LPD%", () => {
  const preview = read(gerber(
    "%FSLAX33Y33*%", "%MOMM*%", "%ADD10C,0.5*%", "%LPD*%", "G36*", "X0Y0D02*", "G01*", "X10000Y0D01*", "X10000Y10000D01*", "X0Y10000D01*", "X0Y0D01*", "G37*",
    "%LPC*%", "G36*", "X2000Y2000D02*", "X4000Y2000D01*", "X4000Y4000D01*", "X2000Y4000D01*", "X2000Y2000D01*", "G37*",
    "%LPD*%", "D10*", "X5000Y5000D03*", "M02*",
  ));
  assert.deepEqual(preview.issues, []);
  const [dark, clear, flash] = only(preview).marks;
  assert.equal(dark.kind, "region");
  assert.equal(dark.dark, true);
  assert.deepEqual(dark.contours, [[[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]]]);
  assert.equal(clear.kind, "region");
  assert.equal(clear.dark, false);
  assert.deepEqual(clear.contours, [[[2, 2], [4, 2], [4, 4], [2, 4], [2, 2]]]);
  assert.deepEqual([flash.kind, flash.dark], ["flash", true]);

  // A clear stroke and a clear flash carry their polarity too.
  const marks = only(read(gerber("%FSLAX33Y33*%", "%MOMM*%", "%ADD10C,1*%", "%LPC*%", "D10*", "X1000Y1000D02*", "X3000D01*", "X5000Y5000D03*", "M02*"))).marks;
  assert.deepEqual(marks.map(mark => [mark.kind, mark.dark]), [["stroke", false], ["flash", false]]);

  // An unclosed contour is reported and not drawn.
  const open = read(gerber("%FSLAX33Y33*%", "%MOMM*%", "G36*", "X0Y0D02*", "X1000Y0D01*", "X1000Y1000D01*", "G37*", "M02*"));
  assert.equal(only(open).marks.length, 0);
  assert.ok(open.issues.some(issue => /open or empty contour/.test(issue.message) && issue.line === 7));
});

test("arcs: G02 and G03 in multi-quadrant (G75) and single-quadrant (G74) modes, in strokes and region contours", () => {
  const onCircle = (points, radius, [cx, cy] = [0, 0]) => points.every(([x, y]) => Math.abs(Math.hypot(x - cx, y - cy) - radius) < 0.02);
  const head = ["%FSLAX33Y33*%", "%MOMM*%", "%ADD10C,0.2*%", "D10*", "G75*"];
  const counter = only(read(gerber(...head, "X10000Y0D02*", "G03*", "X0Y10000I-10000J0D01*", "M02*"))).marks[0];
  assert.deepEqual(counter.points[0], [10, 0]);
  assert.deepEqual(counter.points[counter.points.length - 1], [0, 10]);
  assert.ok(counter.points.length > 4 && onCircle(counter.points, 10));
  assert.ok(counter.points.every(([x, y]) => x >= -1e-9 && y >= -1e-9), "anticlockwise through the first quadrant");
  const turns = counter.points.map(([x, y]) => Math.atan2(y, x));
  assert.ok(turns.every((angle, i) => i === 0 || angle > turns[i - 1]), "each leg turns further round");

  const clockwise = only(read(gerber(...head, "X10000Y0D02*", "G02*", "X0Y-10000I-10000J0D01*", "M02*"))).marks[0];
  assert.ok(onCircle(clockwise.points, 10) && clockwise.points.every(([, y]) => y <= 1e-9), "clockwise goes below");

  // More than a half circle in multi-quadrant mode, and a full circle whose ends are the same point.
  const long = only(read(gerber(...head, "X10000Y0D02*", "G03*", "X-10000Y0I-10000J0D01*", "X10000Y0I10000J0D01*", "M02*"))).marks[0];
  assert.ok(onCircle(long.points, 10) && long.points.some(([, y]) => y < -9), "the second half goes round the far side");
  const circle = only(read(gerber(...head, "X10000Y0D02*", "G03*", "X10000Y0I-10000J0D01*", "M02*"))).marks[0];
  assert.ok(circle.points.length >= 5 && onCircle(circle.points, 10));

  // Single quadrant: I and J are lengths, and the centre is the corner that fits.
  const single = only(read(gerber("%FSLAX33Y33*%", "%MOMM*%", "%ADD10C,0.2*%", "D10*", "G74*", "X10000Y0D02*", "G03*", "X0Y10000I10000J0D01*", "M02*"))).marks[0];
  assert.ok(onCircle(single.points, 10) && single.points.every(([x, y]) => x >= -1e-9 && y >= -1e-9));

  // A region's contour may hold arcs: a half disc.
  const [region] = only(read(gerber(
    "%FSLAX33Y33*%", "%MOMM*%", "G75*", "G36*", "X-10000Y0D02*", "G01*", "X10000Y0D01*", "G03*", "X-10000Y0I-10000J0D01*", "G37*", "M02*",
  ))).marks;
  assert.equal(region.kind, "region");
  const [contour] = region.contours;
  assert.deepEqual([contour[0], contour[contour.length - 1]], [[-10, 0], [-10, 0]]);
  assert.ok(contour.length > 6 && contour.slice(1, -1).some(([x, y]) => y > 9.9 && Math.abs(x) < 1));

  // Endpoints that aren't on one circle about the centre aren't drawn, and are said so.
  const wrong = read(gerber(...head, "X10000Y0D02*", "G03*", "X0Y5000I-10000J0D01*", "M02*"));
  assert.equal(only(wrong).marks.length, 0);
  assert.ok(wrong.issues.some(issue => /arc/i.test(issue.message) && issue.line === 8));
});

test("a Gerber layer's own attributes set its kind and side over the file's name", () => {
  const layer = only(read(gerber("%TF.FileFunction,Soldermask,Bot*%", "%FSLAX33Y33*%", "%MOMM*%", "M02*"), "whatever.gbr"));
  assert.deepEqual([layer.kind, layer.side], ["mask", "bottom"]);
  const silk = only(read(gerber("%FSLAX33Y33*%", "%MOMM*%", "M02*"), "board-F_Silkscreen.gto"));
  assert.deepEqual([silk.kind, silk.side], ["silk", "top"]);
  const kicad = only(read(gerber("%FSLAX33Y33*%", "%MOMM*%", "M02*"), "proj-B_Cu.gbr"));
  assert.deepEqual([kicad.kind, kicad.side], ["copper", "bottom"]);
  const inner = read(gerber("%TF.FileFunction,Copper,L2,Inr*%", "%FSLAX33Y33*%", "%MOMM*%", "M02*"), "inner.gbr");
  assert.ok(inner.issues.some(issue => /inner/i.test(issue.message)));
});

// ---- Excellon ----

const excellon = (...lines) => lines.join("\n") + "\n";

test("Excellon: metric and inch, suppressed zeros, tool changes and routed slots", () => {
  const metric = only(read(excellon("M48", "METRIC,TZ", "T01C0.8", "T02C1.0", "%", "G90", "G05", "T01", "X1.5Y2.5", "T02", "X-3.0Y4.0", "T00", "M30"), "a.drl"));
  assert.equal(metric.kind, "drill");
  assert.deepEqual(metric.marks.map(mark => [mark.at, mark.aperture.width]), [[[1.5, 2.5], 0.8], [[-3, 4], 1]]);

  // Inch with leading zeros kept (so trailing ones left out) and, the other way, trailing kept.
  const lz = read(excellon("M48", "INCH,LZ", "T01C0.0394", "%", "T01", "X010000Y02", "M30"), "a.drl");
  assert.deepEqual(lz.issues, []);
  const [at] = only(lz).marks.map(mark => mark.at.map(n => Math.round(n * 1e4) / 1e4));
  assert.deepEqual(at, [25.4, 50.8]);
  assert.ok(Math.abs(only(lz).marks[0].aperture.width - 0.0394 * 25.4) < 1e-9);
  const tz = read(excellon("M48", "INCH,TZ", "T01C0.04", "%", "T01", "X10000Y20000", "M30"), "a.drl");
  assert.deepEqual(only(tz).marks[0].at.map(n => Math.round(n * 1e4) / 1e4), [25.4, 50.8]);

  // A slot written both ways: G85 and a routed line with the tool down, and an arc.
  const slots = only(read(excellon(
    "M48", "METRIC,TZ", "T01C0.8", "%", "G90", "T01", "X10.0Y10.0G85X20.0Y10.0",
    "G00X30.0Y0.0", "M15", "G01X30.0Y10.0", "G03X20.0Y20.0I-10.0J0.0", "M16", "M30",
  ), "slots.drl"));
  const [g85, line, arc] = slots.marks;
  assert.deepEqual(g85.points, [[10, 10], [20, 10]]);
  assert.equal(g85.aperture.width, 0.8);
  assert.equal(line.kind, "stroke");
  // The line and the arc are one routed path, as the tool never came up between them.
  assert.deepEqual(line.points[0], [30, 0]);
  assert.deepEqual(line.points[line.points.length - 1], [20, 20]);
  assert.ok(line.points.length > 4);
  assert.equal(slots.marks.length, 2);
  assert.equal(arc, undefined);
});

// ---- What isn't read ----

test("constructs that aren't read are named with their file and line, and what follows is still read", () => {
  const text = gerber(
    "G04 a foreign file*",
    "%FSLAX33Y33*%",
    "%MOMM*%",
    "%AMTHERMAL*",
    "1,1,$1,0,0*",
    "1,0,$2,0,0*%",
    "%ADD10THERMAL,2X1*%",
    "%ADD11C,1.0*%",
    "%ABD12*%",
    "%ADD13C,0.3*%",
    "D13*",
    "X9000Y9000D03*",
    "%AB*%",
    "%SRX2Y1I5.0J0*%",
    "D11*",
    "X1000Y1000D03*",
    "%SR*%",
    "X2000Y2000D03*",
    "M02*",
  );
  const preview = readFabrication([{name: "foreign.gbr", text}]);
  const says = pattern => preview.issues.filter(issue => pattern.test(issue.message));
  assert.ok(preview.issues.every(issue => issue.file === "foreign.gbr" && Number.isInteger(issue.line) && issue.line > 0));
  assert.deepEqual(says(/macro/i).map(issue => issue.line), [4]);
  assert.deepEqual(says(/aperture block/i).map(issue => issue.line), [9]);
  assert.deepEqual(says(/step and repeat/i).map(issue => issue.line), [14]);
  // The aperture made of the macro is reported where it's used, and what's inside the block and the repeat isn't drawn...
  assert.ok(says(/aperture D10|AD\)/i).some(issue => issue.line === 7));
  // ...but the flash after them all is.
  const flashes = only(preview).marks;
  assert.deepEqual(flashes.map(mark => [mark.kind, mark.at, mark.aperture.width]), [["flash", [2, 2], 1]]);
});

test("a command it can't read stops that layer and says where; the other files are still read", () => {
  const preview = readFabrication([
    {name: "a.gbr", text: gerber("%FSLAX33Y33*%", "%MOMM*%", "%ADD10C,1*%", "D10*", "X1000Y1000D03*", "G99*", "X2000Y2000D03*", "M02*")},
    {name: "b.gbr", text: gerber("%FSLAX33Y33*%", "%MOMM*%", "%ADD10C,1*%", "D10*", "X3000Y3000D03*", "M02*")},
    {name: "readme.txt", text: "not a fabrication file\n"},
  ]);
  assert.deepEqual(preview.layers.map(layer => [layer.name, layer.marks.length]), [["a.gbr", 1], ["b.gbr", 1]]);
  assert.ok(preview.issues.some(issue => issue.file === "a.gbr" && issue.line === 6 && /G99/.test(issue.message)));
  assert.ok(preview.issues.some(issue => issue.file === "readme.txt"));
});

test("malformed input is reported and never throws: truncation, undefined apertures, coordinates without a format", () => {
  const complete = gerber("%FSLAX33Y33*%", "%MOMM*%", "%ADD10C,1*%", "D10*", "X1000Y1000D02*", "X2000Y2000D01*", "M02*");
  // Truncated at every point of the file: no throw, and an issue whenever something was lost.
  for (let end = 0; end < complete.length; end++) {
    const preview = read(complete.slice(0, end));
    if (end < complete.indexOf("M02*") + 4) assert.ok(preview.issues.length > 0, `cut at ${end} is reported`);
  }
  const truncated = read(complete.slice(0, complete.indexOf("X2000")));
  assert.ok(truncated.issues.some(issue => /M02|truncated/i.test(issue.message)));
  assert.equal(only(truncated).marks.length, 0, "the stroke's first move is a move, not a mark");

  const undefinedAperture = read(gerber("%FSLAX33Y33*%", "%MOMM*%", "D15*", "X1000Y1000D03*", "%ADD10C,1*%", "D10*", "X2000Y2000D03*", "M02*"));
  assert.ok(undefinedAperture.issues.some(issue => /D15/.test(issue.message) && issue.line === 3));
  assert.ok(undefinedAperture.issues.some(issue => /undefined/i.test(issue.message) && issue.line === 4));
  assert.deepEqual(only(undefinedAperture).marks.map(mark => mark.at), [[2, 2]]);

  const noFormat = read(gerber("%ADD10C,1*%", "D10*", "X1000Y1000D03*", "M02*"));
  assert.ok(noFormat.issues.length > 0);
  assert.equal(only(noFormat).marks.length, 0);

  const bad = read(gerber("%FSLAX33Y33*%", "%MOMM*%", "%ADD10C,-1*%", "%ADD11Q,1*%", "D10*", "X1000Y1000D03*", "M02*"));
  assert.ok(bad.issues.length >= 2);
  const badDrill = read(excellon("M48", "METRIC,TZ", "T01C0.8", "%", "T02", "X1Y1", "T01", "X1Y"), "x.drl");
  assert.ok(badDrill.issues.length > 0);
  assert.deepEqual(readFabrication([]), {layers: [], issues: []});
  assert.doesNotThrow(() => readFabrication([{name: "x.gbr", text: "%%%***\u0000G36*G37*%ADD*%"}, {name: "y.drl", text: "M48\nT1C\n%\nX\nG85\n"}]));
});

test("geometry and files beyond the reader's bounds are refused, saying so", () => {
  const huge = read(gerber("%FSLAX33Y33*%", "%MOMM*%", "%ADD10C,1*%", "D10*", "X99999999999Y0D03*", "M02*"));
  assert.ok(huge.issues.length > 0);
  assert.equal(only(huge).marks.length, 0);
  const many = readFabrication(Array.from({length: 70}, (_, i) => ({name: `f${i}.gbr`, text: gerber("%FSLAX33Y33*%", "%MOMM*%", "M02*")})));
  assert.equal(many.layers.length, 64);
  assert.ok(many.issues.some(issue => /limit/i.test(issue.message)));
});

test("the reader's modules import nothing of the DOM or the editor", () => {
  const dir = new URL("../src/board-render/fab/", import.meta.url);
  const names = readdirSync(dir).filter(name => name.startsWith("read-"));
  assert.ok(names.includes("read-fab.ts"));
  for (const name of names) {
    const text = readFileSync(new URL(name, dir), "utf8");
    assert.ok(!/\b(document|window|Path2D|localStorage|navigator|HTMLElement)\b/.test(text), `${name} uses a browser global`);
    for (const [, path] of text.matchAll(/from\s+"([^"]+)"/g)) assert.ok(path.startsWith("./"), `${name} imports ${path}`);
  }
});
