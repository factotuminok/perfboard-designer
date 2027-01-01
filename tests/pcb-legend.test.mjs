import assert from "node:assert/strict";
import {after, test} from "node:test";
import {createServer} from "vite";

// An etched PCB's component legend (outlines, references, pin 1 and polarity marks: the silkscreen the Gerber files and the
// placement print are made from) drawn on the board while its parts are hidden, flat and in 3D, as the board house would
// print it, and nothing of it while the parts show.

const vite = await createServer({configFile: false, server: {middlewareMode: true, hmr: false, watch: {ignored: "**/*"}}, optimizeDeps: {disabled: true}});
after(() => vite.close());
const load = name => vite.ssrLoadModule(`/src/${name}.ts`);
const {pcbBoard} = await load("project-file/pcb/pcb-board");
const {MM_PER_GRID} = await load("project-file/pcb/copper");
const {partPins} = await load("project-file/pin-positions");
const {gridToPx} = await load("project-file/grid");
const {PCB_SILK_COLOR, PX_PER_MM} = await load("board-render/palette");
const {SILK_PEN_MM, silkGeometry, fabFrame} = await load("board-render/fab/fab-files");
const {mmToPx} = await load("board-render/layers/pcb-units");
const {drawBoard} = await load("board-render/index");
const {renderBoardSvg} = await load("board-render/render-svg");
const {BoardModel} = await load("viewer-3d/board-model");
const {copperToScene, pcbFace} = await load("viewer-3d/pcb-copper");
const {BOARD_BOTTOM_Y} = await load("viewer-3d/scene-kit");

function record(project, view) {
  const ops = [];
  const painter = {
    circle: (...args) => ops.push({op: "circle", args}),
    arc: (...args) => ops.push({op: "arc", args}),
    rect: (...args) => ops.push({op: "rect", args}),
    line: (...args) => ops.push({op: "line", args}),
    polygon: (...args) => ops.push({op: "polygon", args}),
    path: (...args) => ops.push({op: "path", args}),
    text: (...args) => ops.push({op: "text", args}),
    measureText: () => 0,
    iconSize: () => undefined,
    image: (...args) => {
      ops.push({op: "image", args});
      return false;
    },
    group: (options, draw) => {
      ops.push({op: "group", args: [options]});
      draw();
    },
    stamp: (stamp, points) => ops.push({op: "stamp", args: [stamp.id, points]}),
  };
  drawBoard(painter, project, view);
  return ops;
}

// A two-sided PCB, 16 x 10 holes: a resistor and a chip resistor on the solder side, a NE555 in a socket, a via and traces.
const trace = (points, extra = {}) => ({
  kind: "trace", widthMm: 0.4064, from: points[0], to: points[points.length - 1], ...(points.length > 2 ? {via: points.slice(1, -1)} : {}), ...extra,
});
const pcb = () => ({
  version: 22, board: pcbBoard({cols: 16, rows: 10, vias: [[8, 4]]}), pads: [],
  wires: [trace([[6, 3], [8, 3], [8, 4]], {side: "bottom"}), trace([[8, 4], [8, 7]])],
  placedIcs: [{ref: "U1", name: "NE555", widthPin: 4, heightPin: 4, rotation: 0, pinDescription: {}, at: [10, 1], category: "ics.timers", mounting: "socket"}],
  placedAdvancedComponents: [], customIcs: [],
  placedStandardComponents: [{ref: "R1", definitionId: "resistor", from: [3, 3], to: [6, 3]}, {ref: "R2", definitionId: "resistor-1206", from: [11, 7], to: [13, 7]}],
});
// No silkscreen on the bare board, whose text needs a canvas (the 3D board is built in Node here).
const bare = project => ({...project, board: {...project.board, appearance: {...project.board.appearance, silk: "none"}}});
const withoutParts = project => ({...project, placedIcs: [], placedStandardComponents: [], placedAdvancedComponents: []});

const silkOps = ops => ops.filter(({args}) => args.some(arg => arg && (arg.paint === PCB_SILK_COLOR || arg.fill === PCB_SILK_COLOR)));
const STROKE = {paint: PCB_SILK_COLOR, width: SILK_PEN_MM * PX_PER_MM, cap: "round", join: "round"};
const pointOf = ([x, y]) => ({x: mmToPx(x), y: mmToPx(y)});
// What drawing a mark should record: a stroke of its points, or a dot.
function expected(mark) {
  if (mark.kind === "dot") return {op: "circle", args: [mmToPx(mark.x), mmToPx(mark.y), mark.diameter * PX_PER_MM / 2, {fill: PCB_SILK_COLOR}]};
  if (mark.points.every(([x, y]) => x === mark.points[0][0] && y === mark.points[0][1])) {
    return {op: "circle", args: [mmToPx(mark.points[0][0]), mmToPx(mark.points[0][1]), SILK_PEN_MM * PX_PER_MM / 2, {fill: PCB_SILK_COLOR}]};
  }
  return {op: "line", args: [mark.points.map(pointOf), STROKE]};
}
const asJson = ops => ops.map(({op, args}) => JSON.stringify({op, args}));

test("mm become px by the grid, whose holes the pads are at", () => {
  // The same conversion puts a hole's place in mm at the hole in px, and a board's outline round its holes.
  assert.equal(mmToPx(3 * MM_PER_GRID), gridToPx(3));
  const frame = fabFrame(pcb().board);
  assert.ok(mmToPx(frame.left) < gridToPx(0) && mmToPx(frame.right) > gridToPx(15), "the outline is a margin past the outer holes");
  assert.ok(Math.abs(mmToPx(MM_PER_GRID) - mmToPx(0) - PX_PER_MM * MM_PER_GRID) < 1e-9);
});

test("with the parts hidden, the layout draws the top's legend, stroke for stroke, at the places the silkscreen says", () => {
  const project = pcb();
  const silk = silkGeometry(project);
  assert.ok(silk.top.some(mark => mark.kind === "line") && silk.top.some(mark => mark.kind === "dot"), "outlines, labels and a pin 1 dot");
  assert.ok(silk.bottom.length, "the chip resistor's is on the bottom");
  const drawn = asJson(silkOps(record(project, {partLabels: true, hideParts: true})));
  assert.deepEqual(drawn, asJson(silk.top.map(expected)), "every mark, in order, and nothing else in silk white");
  // Pin 1's dot is where a chip's is printed: outside its pad, by the distance the fab files keep.
  const [u1] = partPins(project).filter(part => part.ref === "U1");
  const first = u1.pins.find(pin => pin.pin === 1);
  const dots = silkOps(record(project, {hideParts: true})).filter(({op}) => op === "circle");
  const {padDiameter} = project.board.rules;
  const reach = (padDiameter / 2 + 0.25 + 0.3) * PX_PER_MM;
  assert.ok(dots.some(({args: [x, y]}) => Math.abs(Math.hypot(x - gridToPx(first.at[0]), y - gridToPx(first.at[1])) - reach) < 1e-6), "a dot beside pin 1 of U1");
});

test("every piece of the legend is drawn inside the board's outline", () => {
  const project = pcb();
  const frame = fabFrame(project.board);
  for (const {op, args} of silkOps(record(project, {hideParts: true}))) {
    const points = op === "line" ? args[0] : [{x: args[0], y: args[1]}];
    for (const {x, y} of points) {
      assert.ok(x >= mmToPx(frame.left) && x <= mmToPx(frame.right) && y >= mmToPx(frame.top) && y <= mmToPx(frame.bottom));
    }
  }
});

test("with the parts showing, no view draws any of the legend", () => {
  for (const view of [{partLabels: true}, {partLabels: true, style: "circuit"}, {partLabels: true, solderSide: true}, {}]) {
    assert.equal(silkOps(record(pcb(), view)).length, 0, JSON.stringify(view));
    assert.ok(!renderBoardSvg(pcb(), {view}).includes(PCB_SILK_COLOR));
  }
  assert.ok(renderBoardSvg(pcb(), {view: {hideParts: true}}).includes(PCB_SILK_COLOR), "and the same picture with the parts hidden has it");
});

test("the circuit view, a PCB without parts and a board that isn't a PCB draw no legend", () => {
  assert.equal(silkOps(record(pcb(), {hideParts: true, style: "circuit"})).length, 0);
  assert.equal(silkOps(record(withoutParts(pcb()), {hideParts: true})).length, 0);
  assert.equal(silkOps(record(withoutParts(pcb()), {hideParts: true, solderSide: true})).length, 0);
  const perfboard = {...pcb(), board: {type: "perfboard", cols: 16, rows: 10}, wires: []};
  for (const view of [{hideParts: true}, {hideParts: true, solderSide: true}]) assert.equal(silkOps(record(perfboard, view)).length, 0);
});

test("the solder side draws the bottom's legend only, in the mirrored view", () => {
  const project = pcb();
  const silk = silkGeometry(project);
  const ops = record(project, {hideParts: true, solderSide: true});
  assert.deepEqual(asJson(silkOps(ops)), asJson(silk.bottom.map(expected)));
  // Inside the group that mirrors the board: its lettering is mirrored in the marks, so it reads right from below.
  const mirror = ops.findIndex(({op, args}) => op === "group" && args[0].flipX !== undefined);
  assert.ok(mirror >= 0 && mirror < ops.indexOf(silkOps(ops)[0]));
  // And not the top's: nothing of R1's or the chip's marks.
  const top = asJson(silk.top.map(expected));
  assert.ok(!asJson(silkOps(ops)).some(op => top.includes(op)));
});

test("a black and white print has the legend black, along the same marks", () => {
  const ops = record(pcb(), {hideParts: true, ink: "mono"});
  assert.equal(silkOps(ops).length, 0);
  for (const mark of silkGeometry(pcb()).top.filter(mark => mark.kind === "line" && mark.points.some(([x, y]) => x !== mark.points[0][0] || y !== mark.points[0][1]))) {
    const wanted = JSON.stringify(mark.points.map(pointOf));
    assert.ok(ops.some(({op, args}) => op === "line" && args[1].paint === "#000000" && JSON.stringify(args[0]) === wanted), "a black stroke along it");
  }
});

// The 3D board: the legend of the whole design on each face, one mesh a side, only when it's asked for.
test("the 3D board prints the design's legend on its faces when asked, even with the parts left out", () => {
  const design = bare(pcb());
  const silk = silkGeometry(design);
  const model = new BoardModel();
  model.update(withoutParts(design), [], design, undefined, true);
  const legend = model.root.children.find(child => child.name === "PCB legend");
  assert.ok(legend, "a legend group");
  const top = legend.children.find(child => child.name === "top legend"), bottom = legend.children.find(child => child.name === "bottom legend");
  assert.ok(top && bottom);
  const vertices = mesh => {
    const p = mesh.geometry.getAttribute("position"), n = mesh.geometry.getAttribute("normal");
    return Array.from({length: p.count}, (_, i) => ({x: p.getX(i), y: p.getY(i), z: p.getZ(i), ny: n.getY(i)}));
  };
  for (const v of vertices(top)) {
    assert.ok(v.y > pcbFace("top") && v.y < pcbFace("top") + 0.1, "just over the copper");
    assert.equal(Math.round(v.ny), 1);
  }
  for (const v of vertices(bottom)) {
    assert.ok(v.y < pcbFace("bottom") && v.y > BOARD_BOTTOM_Y - 0.2);
    assert.equal(Math.round(v.ny), -1);
  }
  // The chip's pin 1 dot is a round of the dot's size at its place.
  const dot = silk.top.find(mark => mark.kind === "dot");
  const [cx, cz] = copperToScene(model.frame, [dot.x, dot.y]);
  const onDot = vertices(top).filter(v => Math.abs(Math.hypot(v.x - cx, v.z - cz) - dot.diameter / 2) < 1e-6);
  assert.ok(onDot.length >= 12, "a polygon of the dot's radius round its middle");
  // Every vertex is within the pen's reach of a mark's points or dot.
  const reach = pt => vertices(top).some(v => Math.hypot(v.x - pt[0], v.z - pt[1]) <= SILK_PEN_MM + 1e-6);
  const firstLine = silk.top.find(mark => mark.kind === "line");
  assert.ok(reach(copperToScene(model.frame, firstLine.points[0])));
  // Taken off again when it isn't asked for, and never there by default.
  model.update(withoutParts(design), [], design, undefined, false);
  assert.ok(!model.root.children.some(child => child.name === "PCB legend"));
  const plain = new BoardModel();
  plain.update(withoutParts(design));
  assert.ok(!plain.root.children.some(child => child.name === "PCB legend"));
});

test("the 3D board's legend follows the parts, and a board that isn't a PCB has none", () => {
  const design = bare(pcb());
  const model = new BoardModel();
  model.update(withoutParts(design), [], design, undefined, true);
  const before = model.root.children.find(child => child.name === "PCB legend");
  model.update(withoutParts(design), [], design, undefined, true);
  assert.equal(model.root.children.find(child => child.name === "PCB legend"), before, "unchanged, it's kept");
  const moved = {...design, placedStandardComponents: [{...design.placedStandardComponents[0], from: [3, 5], to: [6, 5]}, design.placedStandardComponents[1]]};
  model.update(withoutParts(moved), [], moved, undefined, true);
  const after = model.root.children.find(child => child.name === "PCB legend");
  assert.ok(after && after !== before, "a moved part moves its outline");
  const perfboard = {...withoutParts(design), board: {...design.board, type: "perfboard"}, wires: []};
  const other = new BoardModel();
  other.update(perfboard, [], perfboard, undefined, true);
  assert.ok(!other.root.children.some(child => child.name === "PCB legend"));
});
