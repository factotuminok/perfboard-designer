import assert from "node:assert/strict";
import {after, test} from "node:test";
import {createServer} from "vite";

const vite = await createServer({configFile: false, server: {middlewareMode: true, hmr: false, watch: {ignored: "**/*"}}, optimizeDeps: {disabled: true}});
after(() => vite.close());
const load = name => vite.ssrLoadModule(`/src/${name}.ts`);
const {pcbBoard} = await load("project-file/pcb/pcb-board");
const {boardSizeMm} = await load("project-file/board-size");
const {mountingHoles} = await load("project-file/mounting-holes");
const {mirrorStrokes, textStrokes, textWidth} = await load("project-file/pcb/stroke-font");
const {MM_PER_GRID, copperBounds} = await load("project-file/pcb/copper");
const {pcbCopper} = await load("project-file/pcb/pcb-copper");
const {etchSheet, etchSheets, etchLabel, etchPen, registrationMarks, renderEtchPatternSvg, ETCH_BAR_MM} = await load("board-render/etch/etch-pattern");
const polygons = await load("board-render/etch/polygon-union");
const {unionOutline, circleLoop, rectLoop} = polygons;
const {barScale, printScales, CHECK_BAR_MM} = await load("features/project/print-board");
const calibration = await load("features/project/etch-calibration");

// A two-sided PCB, 16 x 10 holes with its mounting holes: a resistor through the board, a chip resistor on
// the solder side, a via, a bottom trace from the resistor to the via and a top trace from the via on.
const trace = (points, extra = {}) => ({
  kind: "trace", widthMm: 0.4064, from: points[0], to: points[points.length - 1], ...(points.length > 2 ? {via: points.slice(1, -1)} : {}), ...extra,
});
const pcb = (board = {}) => ({
  version: 22, board: pcbBoard({cols: 16, rows: 10, vias: [[8, 4]], appearance: {mounting: true}, ...board}), pads: [],
  wires: [trace([[6, 3], [8, 3], [8, 4]], {side: "bottom"}), trace([[8, 4], [8, 7]])],
  placedIcs: [], placedAdvancedComponents: [], customIcs: [],
  placedStandardComponents: [{ref: "R1", definitionId: "resistor", from: [3, 3], to: [6, 3]}, {ref: "R2", definitionId: "resistor-1206", from: [11, 6], to: [13, 6]}],
});
const project = pcb();
const {board} = project;
const size = boardSizeMm(board);
const originX = (board.cols - 1) / 2 * MM_PER_GRID - size.width / 2;
const originY = (board.rows - 1) / 2 * MM_PER_GRID - size.height / 2;
// A hole's place in the board's own frame, mm from its top-left corner.
const holeAt = ([col, row]) => [col * MM_PER_GRID - originX, row * MM_PER_GRID - originY];

// ---- Reading the picture back ----

const loopsOf = (svg, id) => {
  const d = new RegExp(`<path id="${id}"[^>]* d="([^"]*)"`).exec(svg)?.[1];
  assert.ok(d, `a path ${id}`);
  return [...d.matchAll(/M([^Z]*)Z/g)].map(match => match[1].split("L").map(point => point.split(" ").map(Number)));
};
const bounds = loop => {
  const xs = loop.map(p => p[0]), ys = loop.map(p => p[1]);
  return {left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys)};
};
// Even-odd fill, as SVG paints the path.
function filled(loops, [x, y]) {
  let inside = false;
  for (const loop of loops) {
    for (let i = 0; i < loop.length; i++) {
      const [x1, y1] = loop[i], [x2, y2] = loop[(i + 1) % loop.length];
      if ((y1 > y) !== (y2 > y) && x < x1 + (y - y1) * (x2 - x1) / (y2 - y1)) inside = !inside;
    }
  }
  return inside;
}
// The drill dots: the loops 0.4 mm across, by their centres.
const dotsOf = loops => loops.map(bounds).filter(b => Math.abs(b.right - b.left - 0.4) < 0.01 && Math.abs(b.bottom - b.top - 0.4) < 0.01)
  .map(b => [(b.left + b.right) / 2, (b.top + b.bottom) / 2]);
const near = (a, b, tolerance = 0.005) => Math.abs(a[0] - b[0]) <= tolerance && Math.abs(a[1] - b[1]) <= tolerance;
const sheetOf = (side, options) => {
  const sheet = etchSheet(project, side, options);
  return {sheet, loops: loopsOf(sheet.svg, `etch-${side}-0`), at: sheet.boards[0]};
};
const viewBox = svg => /viewBox="0 0 ([\d.]+) ([\d.]+)"/.exec(svg).slice(1).map(Number);
const svgSize = svg => /width="([\d.]+)mm" height="([\d.]+)mm"/.exec(svg).slice(1).map(Number);
const closeTo = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 0.005, message);

const THROUGH = [[3, 3], [6, 3]];

test("The bottom copper is not mirrored and the top copper is, about the board's middle", () => {
  const bottom = sheetOf("bottom"), top = sheetOf("top");
  for (const hole of THROUGH) {
    const [x, y] = holeAt(hole);
    const onBottom = dotsOf(bottom.loops).map(([dx, dy]) => [dx - bottom.at.x, dy - bottom.at.y]);
    const onTop = dotsOf(top.loops).map(([dx, dy]) => [dx - top.at.x, dy - top.at.y]);
    assert.ok(onBottom.some(p => near(p, [x, y])), `pad ${hole} at x on the bottom page`);
    assert.ok(onTop.some(p => near(p, [size.width - x, y])), `pad ${hole} at width − x on the top page`);
    assert.ok(!onTop.some(p => near(p, [x, y])));
  }
  // No method changes which way round a side is.
  for (const method of ["toner", "photo-positive", "photo-negative"]) {
    const top2 = sheetOf("top", {method});
    assert.ok(dotsOf(top2.loops).some(([dx, dy]) => near([dx - top2.at.x, dy - top2.at.y], [size.width - holeAt(THROUGH[0])[0], holeAt(THROUGH[0])[1]])), method);
  }
});

test("Toner and positive photoresist pages are the same; photo-negative cuts the copper out of a black field, inverting and nothing else", () => {
  const toner = etchSheet(project, "bottom", {method: "toner"}).svg;
  assert.equal(etchSheet(project, "bottom", {method: "photo-positive"}).svg, toner);
  const negative = sheetOf("bottom", {method: "photo-negative"}), positive = sheetOf("bottom", {method: "toner"});
  // The same drill dots in the same places: not mirrored, not moved.
  assert.deepEqual(dotsOf(negative.loops).sort(), dotsOf(positive.loops).sort());
  const [px, py] = holeAt([3, 3]);
  const pad = [positive.at.x + px, positive.at.y + py];
  const ring = [pad[0] + 0.6, pad[1]];
  assert.equal(filled(positive.loops, ring), true, "toner: copper is ink");
  assert.equal(filled(negative.loops, ring), false, "negative: copper is a cut-out");
  assert.equal(filled(positive.loops, pad), false, "toner: the drill dot is clear");
  assert.equal(filled(negative.loops, pad), true, "negative: and so it is the opposite, a dot in the clear pad");
  // The field is the board and its margin, black where there is no copper.
  const field = [negative.at.x + 2, negative.at.y + 4.3];
  assert.equal(filled(negative.loops, [negative.at.x - 6, negative.at.y + 2]), true, "black in the margin");
  assert.equal(filled(positive.loops, [positive.at.x - 6, positive.at.y + 2]), false, "white in the margin on toner");
  assert.equal(filled(negative.loops, field), true);
  // Outside the field, nothing.
  assert.equal(filled(negative.loops, [negative.at.x - 9, negative.at.y]), false);
  assert.equal(filled(positive.loops, field), false);
});

test("A trace over a pad is one shape with it: the overlap is ink, not a hole", () => {
  const {loops, at} = sheetOf("bottom");
  // The bottom trace runs from the resistor's second pin [6,3] along the row: half a hole along it is on the pad and the trace.
  const [x, y] = holeAt([6, 3]);
  assert.equal(filled(loops, [at.x + x + 0.5, at.y + y]), true, "on the pad and the trace");
  assert.equal(filled(loops, [at.x + x + 1.2, at.y + y]), true, "on the trace");
  // And at the bend and the via the trace's corner doesn't leave a notch or a hole.
  const [vx, vy] = holeAt([8, 4]);
  assert.equal(filled(loops, [at.x + vx + 0.5, at.y + vy]), true);
  assert.equal(filled(loops, [at.x + vx, at.y + vy - 0.6]), true);
});

test("Per-axis calibration sizes the sheet in the file, the top's mirror before it", () => {
  const plain = etchSheet(project, "bottom");
  const scaled = etchSheet(project, "bottom", {scales: {x: 1.02, y: 0.98}});
  const [paperWidth, paperHeight] = svgSize(scaled.svg);
  assert.deepEqual(svgSize(scaled.svg), svgSize(plain.svg));
  const [vw, vh] = viewBox(scaled.svg);
  closeTo(paperWidth / vw, 1.02, "horizontal viewBox correction");
  closeTo(paperHeight / vh, 0.98, "vertical viewBox correction");
  assert.ok(scaled.svg.includes('preserveAspectRatio="none"'));
  // A pad that is at (x, y) on the page is at (1.02x, 0.98y) on paper.
  const top = sheetOf("top", {scales: {x: 1.02, y: 0.98}});
  const [x, y] = holeAt(THROUGH[0]);
  const dot = dotsOf(top.loops).find(p => near([p[0] - top.at.x, p[1] - top.at.y], [size.width - x, y]));
  assert.ok(dot);
  // On paper, from the board's corner: the mirrored x (width − x) times the x scale, y times the y scale.
  const [vw2, vh2] = viewBox(top.sheet.svg);
  const [topWidth, topHeight] = svgSize(top.sheet.svg);
  closeTo((dot[0] - top.at.x) * topWidth / vw2, (size.width - x) * 1.02, "the x scale applies to the mirrored x");
  closeTo((dot[1] - top.at.y) * topHeight / vh2, y * 0.98, "vertical correction");
  // A scale of 1 is no calibration.
  assert.equal(etchSheet(project, "bottom", {scales: {x: 1, y: 1}}).svg, plain.svg);
  assert.equal(etchSheet(project, "top", {scales: {x: 1, y: 1}}).svg, etchSheet(project, "top").svg);
  // The scales a printer's measured bars make: a bar that printed 98 mm is drawn 100/98 bigger, and nonsense is no correction.
  assert.equal(barScale(98, ETCH_BAR_MM), 100 / 98);
  assert.equal(barScale(10, ETCH_BAR_MM), 1);
  assert.deepEqual(printScales({x: 1.02, y: 0.98}), {x: 1.02, y: 0.98});
  assert.deepEqual(printScales({x: 3, y: NaN}), {x: 1, y: 1});
  assert.equal(barScale(49.5, CHECK_BAR_MM), 50 / 49.5);
});

test("The picture is pure black vector: no colour, no text, no raster, millimetres", () => {
  for (const method of ["toner", "photo-negative"]) {
    for (const side of ["bottom", "top", "both"]) {
      const {svg} = etchSheet(project, side, {method, scales: {x: 1.01, y: 0.99}});
      for (const [, value] of svg.matchAll(/\b(?:fill|stroke)="([^"]*)"/g)) assert.ok(value === "#000000" || value === "none", `${value}`);
      assert.ok(!/<(?:image|text|tspan|linearGradient|radialGradient|filter|mask|clipPath|pattern|style)\b|opacity|filter=|font/.test(svg));
      assert.match(svg, /^<svg [^>]*width="[\d.]+mm" height="[\d.]+mm"/);
    }
  }
});

test("Three registration marks outside the copper, the same on both pages, in places nothing flips onto", () => {
  const marks = registrationMarks(size.width, size.height);
  assert.equal(marks.length, 3);
  for (const [x, y] of marks) assert.ok(x < 0 || x > size.width || y < 0 || y > size.height, "outside the outline, so outside every bit of copper");
  const key = set => set.map(([x, y]) => `${x.toFixed(6)},${y.toFixed(6)}`).sort().join(" ");
  const flips = {
    x: ([x, y]) => [size.width - x, y],
    y: ([x, y]) => [x, size.height - y],
    half: ([x, y]) => [size.width - x, size.height - y],
  };
  for (const [name, flip] of Object.entries(flips)) assert.notEqual(key(marks.map(flip)), key(marks), `not symmetric under ${name}`);
  // Each is on the page at the same place in board coordinates (mirrored for the top), ring and cross inked.
  const bottom = sheetOf("bottom"), top = sheetOf("top");
  for (const [x, y] of marks) {
    assert.equal(filled(bottom.loops, [bottom.at.x + x, bottom.at.y + y]), true);
    assert.equal(filled(bottom.loops, [bottom.at.x + x + 1.5 * Math.SQRT1_2, bottom.at.y + y + 1.5 * Math.SQRT1_2]), true);
    // Un-mirrored, the top's coincide with the bottom's.
    assert.equal(filled(top.loops, [top.at.x + size.width - x, top.at.y + y]), true);
    assert.equal(filled(top.loops, [top.at.x + x, top.at.y + y]), false, "and the unmirrored place is empty");
  }
  // All the copper is within the board: no mark is on any of it.
  for (const item of pcbCopper(project)) {
    const {left, top: above, right, bottom: below} = copperBounds(item.shape);
    assert.ok(left - originX >= 0 && right - originX <= size.width && above - originY >= 0 && below - originY <= size.height);
  }
});

test("A clear dot 0.4 mm across at every drilled pad, via and mounting hole, none at a surface-mount pad, and the outline and label", () => {
  for (const side of ["bottom", "top"]) {
    const {loops, at} = sheetOf(side);
    const mirrored = side === "top";
    const toPage = ([x, y]) => [at.x + (mirrored ? size.width - x : x), at.y + y];
    const holes = [[3, 3], [6, 3], [8, 4]].map(hole => toPage(holeAt(hole)));
    const mounts = mountingHoles(board).map(hole => toPage([size.width / 2 + hole.x, size.height / 2 + hole.y]));
    assert.equal(mounts.length, 4);
    const dots = dotsOf(loops);
    assert.equal(dots.length, holes.length + mounts.length);
    for (const spot of [...holes, ...mounts]) assert.ok(dots.some(dot => near(dot, spot)), `a dot at ${spot}`);
    // The chip resistor's pads are copper, on the bottom only, and have no dot.
    for (const hole of [[11, 6], [13, 6]]) {
      const spot = toPage(holeAt(hole));
      assert.ok(!dots.some(dot => near(dot, spot, 0.5)));
      assert.equal(filled(loops, spot), side === "bottom", `${side}: the pad is ink`);
    }
    // A mounting hole has a copper spot round its dot.
    assert.equal(filled(loops, [mounts[0][0] + 0.5, mounts[0][1]]), true);
    // The outline, 0.2 mm wide, on both.
    const [left, right] = [at.x, at.x + size.width];
    assert.equal(filled(loops, [left, at.y + size.height / 2]), true);
    assert.equal(filled(loops, [right, at.y + size.height / 2]), true);
    assert.equal(filled(loops, [at.x + size.width / 2, at.y]), true);
    assert.equal(filled(loops, [at.x + size.width / 2, at.y + size.height]), true);
    assert.equal(filled(loops, [left + 1, at.y + size.height / 2]), false);
    // The label's strokes are inked where the label says, the top's mirrored.
    const label = etchLabel(side, board, size);
    assert.equal(label.text, side === "top" ? "TOP" : "BOTTOM");
    for (const stroke of label.strokes) {
      const [a, b] = stroke;
      assert.equal(filled(loops, [at.x + (a[0] + b[0]) / 2, at.y + (a[1] + b[1]) / 2]), true);
    }
    // Lettered the other way round (the top's unmirrored, the bottom's in a mirror), some of it would be in the clear.
    const scale = label.box.height / 1.5;
    const other = side === "top" ? textStrokes("TOP", scale).map(s => s.map(([px, py]) => [label.box.x + px, label.box.y + py]))
      : mirrorStrokes(textStrokes("BOTTOM", scale), textWidth("BOTTOM", scale)).map(s => s.map(([px, py]) => [label.box.x + px, label.box.y + py]));
    assert.ok(other.some(([a, b]) => !filled(loops, [at.x + (a[0] + b[0]) / 2, at.y + (a[1] + b[1]) / 2])), `${side}'s label isn't the other way round`);
  }
  // The pen is thicker than the font's own 0.15 mm so that it etches, and at least the narrow trace.
  const top = etchLabel("top", board, size), bottom = etchLabel("bottom", board, size);
  assert.equal(top.pen, etchPen(board));
  assert.ok(etchPen(board) >= board.rules.narrowTrace && etchPen(board) > 0.15);
  assert.ok(top.box.x > size.width / 2, "the top's at the right end of the bottom margin");
  assert.ok(bottom.box.x < size.width / 2, "and the bottom's at the left");
  assert.ok(top.box.y > size.height && bottom.box.y > size.height, "below the board, clear of its copper");
});

test("The label reads right: the top's is the bottom's font mirrored, not the same strokes moved", () => {
  const top = etchLabel("top", board, size);
  const width = top.box.width;
  const scale = top.box.height / 1.5;
  const mirrored = mirrorStrokes(textStrokes("TOP", scale), width);
  const expected = mirrored.map(stroke => stroke.map(([x, y]) => [top.box.x + x, top.box.y + y]));
  assert.deepEqual(top.strokes, expected);
  const unmirrored = textStrokes("TOP", scale).map(stroke => stroke.map(([x, y]) => [top.box.x + x, top.box.y + y]));
  assert.notDeepEqual(top.strokes, unmirrored);
});

test("Narrow masks keep all registration marks separate from the side labels", () => {
  for (const cols of [2, 4, 5, 6, 8]) narrowMask(cols);
});

function narrowMask(cols) {
  const narrow = {
    ...pcb({cols, appearance: {mounting: false}, vias: []}),
    wires: [], placedStandardComponents: [],
  };
  const {width, height} = boardSizeMm(narrow.board);
  for (const side of ["bottom", "top"]) {
    const {svg, boards: [at]} = etchSheet(narrow, side);
    const label = etchLabel(side, narrow.board);
    const outlines = loopsOf(svg, `etch-${side}-0`);
    const ink = bounds(label.strokes.flat().map(([x, y]) => [at.x + x, at.y + y]));
    for (const [x, y] of registrationMarks(width, height)) {
      const mark = [at.x + (side === "top" ? width - x : x), at.y + y];
      assert.ok(filled(outlines, mark), `${side} registration cross is present`);
      const b = bounds(outlines.find(loop => filled([loop], mark)));
      const radius = label.pen / 2;
      assert.ok(b.right < ink.left - radius || b.left > ink.right + radius ||
        b.bottom < ink.top - radius || b.top > ink.bottom + radius, `${cols} cols: ${side} label is clear of mark at ${x}, ${y}`);
    }
  }
}

test("Large XY corrections keep the bars and the board on the physical page", () => {
  // The same board fits portrait uncalibrated but needs landscape at this correction.
  const wide = pcb({cols: 57, rows: 30, appearance: {mounting: false}});
  assert.deepEqual(svgSize(etchSheet(wide, "bottom").svg), [210, 297]);
  const measured = {x: 80, y: 94};
  const {svg, fits} = etchSheet(wide, "bottom", {scales: calibration.etchScales(measured)});
  assert.ok(fits);
  const [width, height] = svgSize(svg);
  assert.deepEqual([width, height], [297, 210]);
  const [vw, vh] = viewBox(svg);
  const points = path => [...path.matchAll(/[ML]([\d.]+) ([\d.]+)/g)].map(([, x, y]) => [Number(x) * width / vw, Number(y) * height / vh]);
  const bar = id => {
    const [, data, stroke] = new RegExp(`<path id="${id}" d="([^"]+)"[^>]+stroke-width="([^"]+)"`).exec(svg);
    const coords = points(data);
    const b = bounds(coords);
    const half = Number(stroke) / 2;
    assert.ok(b.left - half * width / vw > 0 && b.right + half * width / vw < width, `${id} inside the page width`);
    assert.ok(b.top - half * height / vh > 0 && b.bottom + half * height / vh < height, `${id} inside the page height`);
    return coords;
  };
  for (const axis of ["x", "y"]) {
    const [a, b] = bar(`bar-${axis}`);
    const index = axis === "x" ? 0 : 1;
    closeTo((b[index] - a[index]) * measured[axis] / ETCH_BAR_MM, ETCH_BAR_MM, `${axis} bar prints at true size`);
    bar(`bar-${axis}-ticks`);
    bar(`bar-${axis}-label`);
  }
  const mask = bounds(points(/<path id="etch-bottom-0"[^>]+ d="([^"]+)"/.exec(svg)[1]));
  assert.ok(mask.left > 0 && mask.top > 0 && mask.right < width && mask.bottom < height, "the mask is not clipped either");
});

test("Both bars are exactly 100 mm before scaling, one each way", () => {
  for (const side of ["bottom", "top", "both"]) {
    const {svg} = etchSheet(project, side);
    const bar = id => /d="M([\d.]+) ([\d.]+)L([\d.]+) ([\d.]+)"/.exec(new RegExp(`<path id="${id}"[^>]*`).exec(svg)[0])?.slice(1).map(Number);
    const x = bar("bar-x"), y = bar("bar-y");
    assert.equal(x[2] - x[0], 100);
    assert.equal(x[1], x[3]);
    assert.equal(y[3] - y[1], 100);
    assert.equal(y[0], y[2]);
  }
});

test("Copies lay out as many non-overlapping boards as fit, and say how many", () => {
  const {boards, requested, placed, paper, fits} = etchSheet(project, "bottom", {copies: 4});
  assert.equal(requested, 4);
  assert.equal(placed, 4);
  assert.equal(boards.length, 4);
  assert.ok(fits);
  for (const [i, a] of boards.entries()) {
    assert.ok(a.x >= 0 && a.y >= 0 && a.x + a.width <= paper.width && a.y + a.height <= paper.height, "on the paper");
    for (const b of boards.slice(i + 1)) {
      const apart = a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;
      assert.ok(apart, `boards ${i} and ${boards.indexOf(b)} apart`);
    }
  }
  // Every copy is drawn.
  const {svg} = etchSheet(project, "bottom", {copies: 4});
  assert.equal([...svg.matchAll(/<path id="etch-bottom-/g)].length, 4);
  // Too many: fewer, and it says so.
  const many = etchSheet(project, "bottom", {copies: 40});
  assert.equal(many.requested, 40);
  assert.ok(many.placed < 40 && many.placed >= 4);
  assert.equal(many.boards.length, many.placed);
  // Both on one sheet: the top's are the bottom's about the sheet's middle, so the marks meet when it's folded.
  const both = etchSheet(project, "both", {copies: 2});
  const bottoms = both.boards.filter(b => b.side === "bottom"), tops = both.boards.filter(b => b.side === "top");
  assert.equal(bottoms.length, 2);
  assert.equal(tops.length, 2);
  for (const [i, bottom] of bottoms.entries()) {
    for (const [mx, my] of registrationMarks(size.width, size.height)) {
      assert.ok(Math.abs(both.paper.width - (bottom.x + mx) - (tops[i].x + size.width - mx)) < 1e-9, "the same place after folding");
      assert.equal(bottom.y + my, tops[i].y + my);
    }
    assert.equal(bottom.x + bottom.width < both.paper.width / 2, true, "the bottom's on the left half");
  }
  const apart = (a, b) => a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;
  for (const [i, a] of both.boards.entries()) for (const b of both.boards.slice(i + 1)) assert.ok(apart(a, b), "no two boards of a both sheet overlap");
  // Two pages or one sheet by what's asked.
  assert.equal(etchSheets(project, "both", false).length, 2);
  assert.equal(etchSheets(project, "both", true).length, 1);
  assert.equal(etchSheets(project, "top", true).length, 1);
});

test("A wide board falls back to separate masks; a board too wide even alone is not placed", () => {
  const wide = pcb({cols: 50, rows: 30, appearance: {mounting: false}});
  const separate = etchSheets(wide, "both", true);
  assert.deepEqual(separate.map(sheet => sheet.boards.map(board => board.side)), [["bottom"], ["top"]]);
  for (const sheet of separate) {
    assert.ok(sheet.fits);
    const [at] = sheet.boards;
    assert.ok(at.x + at.width < sheet.drawing.width);
  }
  assert.throws(() => etchSheet(wide, "both"), /don.t fit side by side/);

  const oversized = pcb({cols: 120, rows: 30, appearance: {mounting: false}});
  const [bottom, top] = etchSheets(oversized, "both", true);
  for (const sheet of [bottom, top]) {
    assert.equal(sheet.fits, false);
    assert.equal(sheet.placed, 0);
    assert.doesNotMatch(sheet.svg, /data-side=/);
  }
});

test("The same project gives the same sheet every time", () => {
  for (const method of ["toner", "photo-negative"]) {
    assert.equal(renderEtchPatternSvg(project, "both", {method, copies: 2}), renderEtchPatternSvg(structuredClone(project), "both", {method, copies: 2}));
  }
});

test("Copper of a shape taken together: a union of overlapping polygons has one outline, and a hole where they ring one", () => {
  const twoCircles = unionOutline([circleLoop(0, 0, 1), circleLoop(1, 0, 1)]);
  assert.equal(twoCircles.length, 1);
  const inside = point => filled(twoCircles, point);
  assert.ok(inside([0.5, 0]) && inside([-0.9, 0]) && inside([1.9, 0]) && !inside([0.5, 1.2]) && !inside([2.5, 0]));
  // Same-way shared edges are kept once, opposite ones (a touch) are interior.
  const touching = unionOutline([rectLoop(0, 0, 1, 1), rectLoop(1, 0, 2, 1)]);
  assert.equal(touching.length, 1);
  assert.equal(filled(touching, [1, 0.5]), true);
  const same = unionOutline([rectLoop(0, 0, 1, 1), rectLoop(0, 0, 1, 1), rectLoop(0.5, 0, 1.5, 1)]);
  assert.equal(same.length, 1);
  assert.deepEqual(bounds(same[0]), {left: 0, top: 0, right: 1.5, bottom: 1});
  // A ring of four bars is a shape with a hole.
  const ring = unionOutline([rectLoop(0, 0, 3, 1), rectLoop(0, 2, 3, 3), rectLoop(0, 0, 1, 3), rectLoop(2, 0, 3, 3)]);
  assert.equal(ring.length, 2);
  assert.equal(filled(ring, [1.5, 1.5]), false);
  assert.equal(filled(ring, [0.5, 1.5]), true);
});

test("The union's outline covers exactly what the shapes cover together, for pads, rectangles and traces on a grid", () => {
  const {capsuleLoop} = polygons;
  // A small deterministic generator, so a failure is the same every run.
  let seed = 12345;
  const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const convexContains = (loop, [x, y]) => {
    let sign = 0;
    for (let i = 0; i < loop.length; i++) {
      const [x1, y1] = loop[i], [x2, y2] = loop[(i + 1) % loop.length];
      const cross = (x2 - x1) * (y - y1) - (y2 - y1) * (x - x1);
      if (cross !== 0) {
        if (sign && Math.sign(cross) !== sign) return false;
        sign = Math.sign(cross);
      }
    }
    return true;
  };
  for (let round = 0; round < 12; round++) {
    const shapes = [];
    for (let i = 0; i < 14; i++) {
      const [x, y] = [Math.floor(random() * 8), Math.floor(random() * 8)];
      const kind = Math.floor(random() * 3);
      if (kind === 0) shapes.push(circleLoop(x, y, 0.4 + 0.3 * random(), 24));
      else if (kind === 1) shapes.push(rectLoop(x, y, x + 1 + Math.floor(random() * 2), y + 1));
      else shapes.push(capsuleLoop(x, y, Math.floor(random() * 8), y, 0.25, 6), capsuleLoop(x, y, x, Math.floor(random() * 8), 0.25, 6));
    }
    const outline = unionOutline(shapes);
    for (let i = 0; i < 400; i++) {
      const point = [random() * 10 - 1 + 1e-4, random() * 10 - 1 + 1e-4];
      const expected = shapes.some(loop => convexContains(loop, point));
      assert.equal(filled(outline, point), expected, `round ${round} at ${point}`);
    }
  }
});

test("Single-sided boards print the bottom only, and a project that isn't a PCB is refused", () => {
  const one = {...project, board: pcbBoard({cols: 16, rows: 10, layers: 1})};
  assert.ok(etchSheet(one, "bottom").svg.includes("etch-bottom-0"));
  assert.throws(() => etchSheet({...project, board: {...project.board, type: "perfboard"}}, "bottom"), /PCB/);
});

test("Calibration is kept in the browser's storage and nowhere else", () => {
  const store = new Map();
  globalThis.localStorage = {getItem: key => store.get(key) ?? null, setItem: (key, value) => void store.set(key, String(value)), removeItem: key => void store.delete(key)};
  try {
    assert.deepEqual(calibration.etchCalibration(), {x: 100, y: 100});
    assert.deepEqual(calibration.etchScales(), {x: 1, y: 1});
    calibration.saveEtchCalibration({x: 98, y: 101});
    assert.deepEqual([...store.keys()], ["etch_calibration"]);
    assert.deepEqual(calibration.etchCalibration(), {x: 98, y: 101});
    const scales = calibration.etchScales();
    assert.equal(scales.x, 100 / 98);
    assert.equal(scales.y, 100 / 101);
    // Nonsense is not a measurement.
    calibration.saveEtchCalibration({x: 5, y: 1000});
    assert.deepEqual(calibration.etchScales(), {x: 1, y: 1});
    store.set("etch_calibration", "not json");
    assert.deepEqual(calibration.etchCalibration(), {x: 100, y: 100});
  } finally {
    delete globalThis.localStorage;
  }
});
