import assert from "node:assert/strict";
import {after, test} from "node:test";
import {createServer} from "vite";

const vite = await createServer({configFile: false, server: {middlewareMode: true, hmr: false, watch: {ignored: "**/*"}}, optimizeDeps: {disabled: true}});
after(() => vite.close());
const load = name => vite.ssrLoadModule(`/src/${name}.ts`);
const {pcbBoard} = await load("project-file/pcb/pcb-board");
const {MM_PER_GRID} = await load("project-file/pcb/copper");
const {pcbCopper} = await load("project-file/pcb/pcb-copper");
const {pcbDrills} = await load("project-file/pcb/pcb-drills");
const {gridToPx} = await load("project-file/grid");
const {PCB_SILK_COLOR, PX_PER_MM} = await load("board-render/palette");
const {drawBoard} = await load("board-render/index");

// A recording painter: every call a board's drawing makes, in order, with its arguments, and none of the
// pictures (no icons are loaded, so a part is drawn by its artist's own code).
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

// A two-sided PCB, 16 x 10 holes: a resistor and a chip resistor on the solder side, a NE555 in a socket, a
// via and a bottom and a top trace.
const trace = (points, extra = {}) => ({
  kind: "trace", widthMm: 0.4064, from: points[0], to: points[points.length - 1], ...(points.length > 2 ? {via: points.slice(1, -1)} : {}), ...extra,
});
const pcb = (definitionId = "resistor") => ({
  version: 22, board: pcbBoard({cols: 16, rows: 10, vias: [[8, 4]]}), pads: [],
  wires: [trace([[6, 3], [8, 3], [8, 4]], {side: "bottom"}), trace([[8, 4], [8, 7]])],
  placedIcs: [{ref: "U1", name: "NE555", widthPin: 4, heightPin: 4, rotation: 0, pinDescription: {}, at: [10, 1], category: "ics.timers", mounting: "socket"}],
  placedAdvancedComponents: [], customIcs: [],
  placedStandardComponents: [{ref: "R1", definitionId, from: [3, 3], to: [6, 3]}, {ref: "R2", definitionId: "resistor-1206", from: [11, 7], to: [13, 7]}],
});

const px = mm => gridToPx(mm / MM_PER_GRID);
const has = (ops, wanted) => ops.some(({op, args}) => op === wanted.op && JSON.stringify(args.slice(0, wanted.args.length)) === JSON.stringify(wanted.args));
const sameOps = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const views = {
  layout: {partLabels: true},
  circuit: {partLabels: true, style: "circuit"},
  "solder side": {partLabels: true, solderSide: true},
};

for (const [name, view] of Object.entries(views)) {
  test(`hidden parts leave every pad, trace, via and drill as they are in the ${name}`, () => {
    const project = pcb();
    const shown = record(project, view);
    const hidden = record(project, {...view, hideParts: true});
    assert.ok(hidden.length < shown.length, "the parts' drawing is gone");
    // No part artwork in the layout: not a label nor a pin number.
    assert.ok(shown.some(({op}) => op === "text"));
    assert.ok(!hidden.some(({op}) => op === "text"), "no label, ref or pin name");
    // Every piece of copper is still drawn, at its size and place: a pad round or square, a trace a stroke.
    const copper = pcbCopper(project);
    assert.ok(copper.some(item => item.shape.kind === "round") && copper.some(item => item.shape.kind === "stroke"));
    for (const {shape} of copper) {
      if (view.style === "circuit" && shape.kind === "round") continue;
      const wanted = shape.kind === "round" ? {op: "circle", args: [px(shape.x), px(shape.y), shape.radius * PX_PER_MM]}
        : shape.kind === "rect" ? {op: "rect", args: [px(shape.left), px(shape.top), (shape.right - shape.left) * PX_PER_MM, (shape.bottom - shape.top) * PX_PER_MM]}
          : {op: "line", args: [shape.points.map(([x, y]) => ({x: px(x), y: px(y)}))]};
      assert.ok(has(hidden, wanted), `the ${shape.kind} copper is still drawn`);
      assert.ok(has(shown, wanted), `and it's the same copper as with the parts`);
    }
    // And the drills through the pads, in the layout: the holes a pin or via goes through, none more.
    if (!view.style && !view.solderSide) {
      const drilled = pcbDrills(project).filter(({kind}) => kind === "lead");
      assert.ok(drilled.length > 4);
      const points = hidden.find(({op, args}) => op === "stamp" && String(args[0]).startsWith("pcb-drill-"))?.args[1];
      assert.ok(points, "the drill holes are stamped");
      for (const {at} of drilled) assert.ok(points.some(p => p.x === gridToPx(at[0]) && p.y === gridToPx(at[1])), `a hole at ${at}`);
      assert.equal(points.length, drilled.length);
    }
  });
}

// What a picture draws in the silkscreen's white: the component legend, which is worked out from the parts.
const isSilk = ({args}) => args.some(arg => arg && (arg.paint === PCB_SILK_COLOR || arg.fill === PCB_SILK_COLOR));

test("what hidden parts draw doesn't depend on the parts, only on the copper and their legend", () => {
  const view = {partLabels: true, hideParts: true};
  // A diode in place of the resistor has other artwork but the same two round pads, and another legend.
  const [resistor, diode] = [record(pcb("resistor"), view), record(pcb("diode"), view)];
  assert.ok(sameOps(resistor.filter(op => !isSilk(op)), diode.filter(op => !isSilk(op))));
  assert.ok(!sameOps(resistor, diode), "the legend is each part's own");
  // The same swap is seen with the parts showing, so the comparison means something.
  assert.ok(!sameOps(record(pcb("resistor"), {partLabels: true}), record(pcb("diode"), {partLabels: true})));
});
