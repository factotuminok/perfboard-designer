import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {after, test} from "node:test";
import {createServer} from "vite";

const vite = await createServer({configFile: false, server: {middlewareMode: true, hmr: false, watch: {ignored: "**/*"}}, optimizeDeps: {disabled: true}});
after(() => vite.close());
const load = name => vite.ssrLoadModule(`/src/${name}.ts`);
const {pcbBoard} = await load("project-file/pcb/pcb-board");
const {boardSizeMm} = await load("project-file/board-size");
const {textStrokes} = await load("project-file/pcb/stroke-font");
const {readProjectFile} = await load("project-file/read-project-file");
const {layoutProject} = await load("project-file/layouts");
const {fabricationFiles, silkGeometry, SILK_PEN_MM} = await load("board-render/fab/index");
const {placementSheet, renderPlacementSvg} = await load("board-render/etch/placement-sheet");
const {ETCH_BAR_MM, lettering} = await load("board-render/etch/etch-pattern");

// Three PCBs: one with every kind of mark (a pin 1 dot, a diode's and an LED's bar, an electrolytic's +, a jack,
// a chip resistor on the solder side, which has no legend on top), one whose chip runs off the small board (so it has
// warnings) and the example's.
const chip = (ref, at) => ({ref, name: "NE555 Timer", category: "ics.timers", widthPin: 3, heightPin: 4, rotation: 0, pinDescription: {}, at});
const pcb = (extra = {}, board = {}) => ({
  version: 22, board: pcbBoard({cols: 12, rows: 10, ...board}), pads: [], wires: [],
  placedIcs: [], placedStandardComponents: [], placedAdvancedComponents: [], customIcs: [], ...extra,
});
const mixed = pcb({
  placedIcs: [chip("U1", [1, 1])],
  placedStandardComponents: [
    {ref: "R1", definitionId: "resistor", from: [6, 1], to: [10, 1]},
    {ref: "D1", definitionId: "diode", from: [6, 3], to: [10, 3]},
    {ref: "D2", definitionId: "led", from: [6, 5], to: [10, 5]},
    {ref: "C1", definitionId: "electrolytic-capacitor", from: [6, 7], to: [10, 7]},
    {ref: "R2", definitionId: "resistor-1206", from: [1, 8], to: [3, 8]},
  ],
  placedAdvancedComponents: [{ref: "J1", definitionId: "dc-barrel-jack", at: [2, 6], rotation: 0, rows: 1, cols: 1}],
});
const edge = pcb({
  placedIcs: [chip("U1", [0, 0])],
  placedStandardComponents: [{ref: "R1", definitionId: "resistor", from: [0, 5], to: [3, 5]}, {ref: "R9", definitionId: "resistor", from: [5, 0], to: [5, 3]}],
}, {cols: 6, rows: 6});
const example = layoutProject(readProjectFile(JSON.parse(readFileSync(new URL("../examples/pcb-555-blinker.json", import.meta.url), "utf8"))).project, "pcb");

// ---- Reading the picture back ----

const numbers = text => text.split("L").map(point => point.split(" ").map(Number));
const linesOf = (svg, id) => {
  const d = new RegExp(`<path id="${id}"[^>]* d="([^"]*)"`).exec(svg)?.[1];
  assert.ok(d !== undefined, `a path ${id}`);
  return d.split("M").filter(Boolean).map(run => numbers(run.replace(/Z$/, "")));
};
const dotsOf = (svg, index = 0) => {
  const group = new RegExp(`<g id="placement-dots-${index}"[^>]*>(.*?)</g>`).exec(svg)?.[1];
  assert.ok(group !== undefined, "a dots group");
  return [...group.matchAll(/<circle cx="([-\d.]+)" cy="([-\d.]+)" r="([-\d.]+)"\/>/g)].map(m => ({x: Number(m[1]), y: Number(m[2]), r: Number(m[3])}));
};
const viewBox = svg => /viewBox="0 0 ([\d.]+) ([\d.]+)"/.exec(svg).slice(1).map(Number);
const svgSize = svg => /width="([\d.]+)mm" height="([\d.]+)mm"/.exec(svg).slice(1).map(Number);
const same = (a, b, tolerance = 0.0006) => Math.abs(a - b) <= tolerance;
const samePoint = (a, b) => same(a[0], b[0]) && same(a[1], b[1]);
const sameLine = (a, b) => a.length === b.length && a.every((point, i) => samePoint(point, b[i]));

// Whether the lines hold these strokes, all moved by one and the same offset.
function holdsStrokes(lines, strokes) {
  const [x0, y0] = strokes[0][0];
  return lines.flat().some(([x, y]) => {
    const dx = x - x0, dy = y - y0;
    return strokes.every(stroke => lines.some(line => sameLine(line, stroke.map(([px, py]) => [px + dx, py + dy]))));
  });
}

// ---- The Gerber silkscreen is what it was before the placement print shared its code ----

const WHEN = new Date(Date.UTC(2024, 4, 17, 9, 30, 20));
const silkHash = text => `${createHash("sha256").update(text).digest("hex").slice(0, 16)}:${text.length}`;

test("The Gerber silkscreen files are unchanged by sharing their geometry with the placement print", () => {
  const expected = {
    mixed: {"F_Silkscreen.gto": "e1b89333457b8117:2640", "B_Silkscreen.gbo": "9737ef6ec38c9740:764"},
    edge: {"F_Silkscreen.gto": "b41c462412f596fb:1457", "B_Silkscreen.gbo": "d61c4e0d2d292de0:297"},
    example: {"F_Silkscreen.gto": "d564b47c34231bea:5003", "B_Silkscreen.gbo": "d61c4e0d2d292de0:297"},
  };
  for (const [name, project] of Object.entries({mixed, edge, example})) {
    const {files} = fabricationFiles(project, {when: WHEN});
    const silk = Object.fromEntries(files.filter(file => /Silkscreen/.test(file.name)).map(file => [file.name, silkHash(file.text)]));
    assert.deepEqual(silk, expected[name], name);
  }
});

// ---- The sheet ----

const SIZE = boardSizeMm(mixed.board);

test("The sheet holds the top legend as the Gerber export draws it, the outline, three marks and a label", () => {
  const sheet = placementSheet(mixed);
  const {svg} = sheet;
  const at = sheet.boards[0];
  assert.deepEqual([sheet.boards.length, sheet.placed, sheet.fits, at.side, at.mirrored], [1, 1, true, "top", false]);
  closeTo(at.width, SIZE.width);
  closeTo(at.height, SIZE.height);

  const silk = silkGeometry(mixed);
  const legend = linesOf(svg, "placement-legend-0");
  const inSheet = ([x, y]) => [at.x + x - silk.frame.left, at.y + y - silk.frame.top];
  const drawn = silk.top.filter(mark => mark.kind === "line" && !mark.points.every(([x, y]) => x === mark.points[0][0] && y === mark.points[0][1]));
  assert.ok(drawn.length > 20, "parts' outlines and lettering");
  assert.equal(legend.length, drawn.length, "every line of the top silkscreen, and no other");
  drawn.forEach((mark, i) => assert.ok(sameLine(legend[i], mark.points.map(inSheet)), `line ${i}`));

  // The references are lettered with the font's strokes, at some place on the board; the chip resistor on the solder side has none on top.
  const board = {left: at.x, top: at.y, right: at.x + at.width, bottom: at.y + at.height};
  for (const ref of ["U1", "R1", "D1", "D2", "C1", "J1"]) assert.ok(holdsStrokes(legend, textStrokes(ref, 1)), `${ref}'s reference`);
  assert.ok(!holdsStrokes(legend, textStrokes("R2", 1)), "no R2");
  for (const [x, y] of legend.flat()) assert.ok(x >= board.left && x <= board.right && y >= board.top && y <= board.bottom, "the legend stays on the board");

  // The pin 1 dots (the chip's, and the jack's three pins have one too): 0.6 mm across, where the silkscreen has them.
  const dots = dotsOf(svg);
  const pinOne = silk.top.filter(mark => mark.kind === "dot");
  assert.ok(pinOne.length >= 1);
  assert.equal(dots.length, pinOne.length);
  pinOne.forEach((mark, i) => {
    closeTo(dots[i].r, 0.3);
    assert.ok(samePoint([dots[i].x, dots[i].y], inSheet([mark.x, mark.y])), `dot ${i}`);
  });

  // The outline is the board's rectangle, 0.2 mm wide.
  const [outline] = linesOf(svg, "placement-outline-0");
  assert.ok(sameLine(outline, [[board.left, board.top], [board.right, board.top], [board.right, board.bottom], [board.left, board.bottom]]));
  assert.match(svg, /<path id="placement-outline-0"[^>]* stroke-width="0\.2"/);
  assert.match(svg, new RegExp(`<path id="placement-legend-0"[^>]* stroke-width="${SILK_PEN_MM}"`));
  // Three registration marks, each a ring and two crossing strokes, outside the outline.
  const marks = linesOf(svg, "placement-marks-0");
  assert.equal(marks.length, 9);
  for (const [x, y] of marks.flat()) assert.ok(x < board.left || x > board.right || y < board.top || y > board.bottom, "a mark is outside the outline");
  // The label, lettered under the board: the short word on this narrow board.
  const label = linesOf(svg, "placement-label-0");
  for (const [, y] of label.flat()) assert.ok(y > board.bottom, "under the board");
  assert.ok(holdsStrokes(label, lettering("TOP", false, mixed.board).strokes));
  // Everything is black; no fill behind any of it.
  assert.ok(!/fill="(?!none|#000000)/.test(svg) && !/stroke="(?!none|#000000)/.test(svg));
});

function closeTo(actual, expected, message) {
  assert.ok(Math.abs(actual - expected) < 0.005, message ?? `${actual} is ${expected}`);
}

test("A board wide enough has its label in words: TOP (components), or TOP (mirrored) on the mirrored sheet", () => {
  const wide = pcb({}, {cols: 24, rows: 8});
  for (const [mirrored, words] of [[false, "TOP (components)"], [true, "TOP (mirrored)"]]) {
    const sheet = placementSheet(wide, {mirrored});
    const [at] = sheet.boards;
    const expected = lettering(words, mirrored, wide.board).strokes.map(stroke => stroke.map(([x, y]) => [x + at.x, y + at.y]));
    assert.ok(!lettering(words, mirrored, wide.board).turned);
    const label = linesOf(sheet.svg, "placement-label-0");
    assert.equal(label.length, expected.length);
    expected.forEach((line, i) => assert.ok(sameLine(line, label[i]), `stroke ${i}`));
  }
});

test("Mirrored, the sheet is the same turned about the board's middle, and reads mirrored", () => {
  const normal = placementSheet(mixed), flipped = placementSheet(mixed, {mirrored: true});
  const at = normal.boards[0], other = flipped.boards[0];
  assert.deepEqual([other.x, other.y, other.mirrored], [at.x, at.y, true]);
  const flip = ([x, y]) => [2 * at.x + at.width - x, y];
  for (const id of ["placement-outline-0", "placement-legend-0", "placement-marks-0"]) {
    const a = linesOf(normal.svg, id), b = linesOf(flipped.svg, id);
    assert.equal(a.length, b.length, id);
    a.forEach((line, i) => assert.ok(sameLine(line.map(flip), b[i]), `${id} line ${i}`));
  }
  dotsOf(normal.svg).forEach((dot, i) => assert.ok(samePoint(flip([dot.x, dot.y]), [dotsOf(flipped.svg)[i].x, dotsOf(flipped.svg)[i].y]), `dot ${i}`));
  assert.ok(!sameLine(linesOf(normal.svg, "placement-legend-0")[0], linesOf(flipped.svg, "placement-legend-0")[0]), "it is a different picture");
  // Its lettering isn't the same words, and every reference now reads backwards.
  assert.ok(holdsStrokes(linesOf(normal.svg, "placement-legend-0"), textStrokes("U1", 1)));
  assert.ok(!holdsStrokes(linesOf(flipped.svg, "placement-legend-0"), textStrokes("U1", 1)));
  // The calibration bars aren't part of the board, so they aren't mirrored.
  assert.equal(normal.svg.match(/<path id="bar-x"[^>]*/)[0], flipped.svg.match(/<path id="bar-x"[^>]*/)[0]);
});

test("The bars are 100 mm at scale 1, and printed 100 mm times the scale when calibrated", () => {
  const bar = (svg, id) => {
    const [[x1, y1], [x2, y2]] = linesOf(svg, id)[0];
    return {along: Math.hypot(x2 - x1, y2 - y1), x: [x1, x2], y: [y1, y2]};
  };
  const plain = placementSheet(mixed).svg;
  closeTo(bar(plain, "bar-x").along, ETCH_BAR_MM);
  closeTo(bar(plain, "bar-y").along, ETCH_BAR_MM);
  assert.deepEqual(bar(plain, "bar-x").y[0], bar(plain, "bar-x").y[1]);
  assert.deepEqual(bar(plain, "bar-y").x[0], bar(plain, "bar-y").x[1]);
  assert.deepEqual(viewBox(plain), svgSize(plain), "the drawing is the paper's size in mm");

  const scales = {x: 1.02, y: 0.99};
  const corrected = placementSheet(mixed, {scales});
  const [paperWidth, paperHeight] = svgSize(corrected.svg), [drawnWidth, drawnHeight] = viewBox(corrected.svg);
  closeTo(bar(corrected.svg, "bar-x").along * paperWidth / drawnWidth, ETCH_BAR_MM * scales.x);
  closeTo(bar(corrected.svg, "bar-y").along * paperHeight / drawnHeight, ETCH_BAR_MM * scales.y);
  // The board's outline is corrected the same way.
  const [outline] = linesOf(corrected.svg, "placement-outline-0");
  closeTo((outline[1][0] - outline[0][0]) * paperWidth / drawnWidth, SIZE.width * scales.x);
  closeTo((outline[2][1] - outline[1][1]) * paperHeight / drawnHeight, SIZE.height * scales.y);
});

test("What the legend can't draw is reported, and the rest still prints", () => {
  const sheet = placementSheet(edge);
  const gerber = fabricationFiles(edge, {when: WHEN}).warnings.filter(warning => warning.startsWith("U1 has an outline") || warning.startsWith("U1 has no room"));
  assert.ok(sheet.warnings.includes("U1 has an outline that doesn't fully fit on the board."));
  assert.deepEqual(sheet.warnings, silkGeometry(edge).warnings);
  assert.deepEqual(gerber, sheet.warnings.filter(warning => warning.startsWith("U1")), "the same words as the Gerber export's");
  assert.ok(sheet.fits);
  const legend = linesOf(sheet.svg, "placement-legend-0");
  assert.ok(holdsStrokes(legend, textStrokes("R1", 1)), "R1 is still lettered");
  assert.deepEqual(placementSheet(mixed).warnings, [], "a board that fits has none");
  assert.deepEqual(placementSheet(example).warnings, []);
});

test("Copies are laid out side by side as far as the paper holds them", () => {
  const two = placementSheet(mixed, {copies: 2});
  assert.equal(two.placed, 2);
  assert.equal(two.boards.length, 2);
  assert.notDeepEqual([two.boards[0].x, two.boards[0].y], [two.boards[1].x, two.boards[1].y]);
  const first = linesOf(two.svg, "placement-legend-0"), second = linesOf(two.svg, "placement-legend-1");
  const offset = [two.boards[1].x - two.boards[0].x, two.boards[1].y - two.boards[0].y];
  first.forEach((line, i) => assert.ok(sameLine(line.map(([x, y]) => [x + offset[0], y + offset[1]]), second[i]), `copy line ${i}`));
  const many = placementSheet(mixed, {copies: 99});
  assert.ok(many.placed > 2 && many.placed < 99);
  assert.equal(many.requested, 99);
});

test("A board bigger than the paper has no legend and doesn't fit", () => {
  const big = pcb({}, {cols: 100, rows: 100});
  const sheet = placementSheet(big);
  assert.equal(sheet.fits, false);
  assert.equal(sheet.placed, 0);
  assert.ok(!sheet.svg.includes("placement-legend"));
  assert.ok(sheet.svg.includes('id="bar-x"'), "the bars are still there to calibrate");
});

test("A board that isn't a PCB has no placement", () => {
  const perfboard = {...mixed, board: {type: "perfboard", cols: 10, rows: 10}};
  assert.throws(() => placementSheet(perfboard), /needs a PCB/);
  assert.equal(typeof renderPlacementSvg(mixed), "string");
});
