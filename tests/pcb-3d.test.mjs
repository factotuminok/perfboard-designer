import assert from "node:assert/strict";
import {after, test} from "node:test";
import {createServer} from "vite";

// An etched PCB in 3D and from below: its copper as thin meshes on the board's real faces, cut by the same
// drills that are etched and exported, and the solder side's copper in the flat picture.

const vite = await createServer({configFile: false, server: {middlewareMode: true, hmr: false, watch: {ignored: "**/*"}}, optimizeDeps: {disabled: true}});
after(() => vite.close());
const load = name => vite.ssrLoadModule(`/src/${name}.ts`);
const {BoardModel} = await load("viewer-3d/board-model");
const {buildPcbCopper, copperToScene, pcbCopperGeometry, pcbDrillContours, pcbFace} = await load("viewer-3d/pcb-copper");
const {BoardFrame, SceneKit, BOARD_BOTTOM_Y} = await load("viewer-3d/scene-kit");
const {SURFACE_LIFT} = await load("viewer-3d/board-geometry");
const {gridToPx} = await load("project-file/grid");
const {pcbBoard} = await load("project-file/pcb/pcb-board");
const {pcbDrills} = await load("project-file/pcb/pcb-drills");
const {pcbCopper} = await load("project-file/pcb/pcb-copper");
const {renderBoardSvg} = await load("board-render/render-svg");
const {PCB_BOTTOM_COPPER, PCB_TOP_COPPER} = await load("board-render/palette");

const WIDTH = 0.4064;
const trace = (from, to, extra = {}) => ({kind: "trace", widthMm: WIDTH, from, to, ...extra});
const file = (board, wires = []) => ({
  version: 22, board, pads: [], wires, placedIcs: [], placedStandardComponents: [], placedAdvancedComponents: [], customIcs: [],
});
// No silkscreen, whose text needs a canvas.
const bare = (setup = {}) => pcbBoard({...setup, appearance: {...pcbBoard().appearance, silk: "none", ...setup.appearance}});
const kit = board => new SceneKit(new BoardFrame(board));

const positionsOf = geometry => geometry.getAttribute("position");
// The area of what the mesh covers, flat on the board (x, z), and the centre of each triangle.
function triangles(geometry) {
  const p = positionsOf(geometry), index = geometry.index.array, out = [];
  for (let i = 0; i < index.length; i += 3) {
    const [a, b, c] = [0, 1, 2].map(k => [p.getX(index[i + k]), p.getZ(index[i + k])]);
    out.push({area: Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1])) / 2, at: [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3]});
  }
  return out;
}
const areaOf = geometry => triangles(geometry).reduce((sum, {area}) => sum + area, 0);
const polygonArea = (radius, sides) => sides / 2 * radius * radius * Math.sin(2 * Math.PI / sides);

test("copper lies flat on the face it belongs to, facing out", () => {
  const board = bare({cols: 12, rows: 8});
  const frame = new BoardFrame(board);
  const shape = {kind: "stroke", width: WIDTH, points: [[3, 3], [9, 3], [9, 6]]};
  const top = pcbCopperGeometry(frame, shape, "top"), bottom = pcbCopperGeometry(frame, shape, "bottom");
  for (const [geometry, face, facing] of [[top, SURFACE_LIFT, 1], [bottom, BOARD_BOTTOM_Y - SURFACE_LIFT, -1]]) {
    const p = positionsOf(geometry), n = geometry.getAttribute("normal");
    assert.ok(p.count > 0);
    for (let i = 0; i < p.count; i++) {
      assert.ok(Math.abs(p.getY(i) - face) < 1e-6, "no thickness: a foil, not a tube");
      assert.equal(Math.sign(Math.round(n.getY(i))), facing, "each side faces away from the board");
    }
  }
  assert.equal(pcbFace("top"), SURFACE_LIFT);
  // A trace covers its length times its width, and a little more for the round ends and the bend.
  const length = 6 + 3, covered = areaOf(top);
  assert.ok(covered > length * WIDTH && covered < length * WIDTH + 2 * WIDTH * WIDTH * 3, `${covered} mm²`);
});

test("copper is cut by the drills that are etched: a pad is a ring, a trace ends at a bore", () => {
  const board = bare({cols: 12, rows: 8});
  const project = file(board, [trace([2, 2], [6, 2]), {from: [2, 2], to: [2, 5]}]);
  const drills = pcbDrillContours(project);
  // The same places and sizes the etch and the export drill.
  assert.deepEqual(drills.map(({at, radius, kind}) => ({at, diameter: radius * 2, kind})), pcbDrills(project));
  const frame = new BoardFrame(board);
  const [drill] = drills.filter(({at}) => at[0] === 2 && at[1] === 2);
  assert.ok(drill);
  const pad = pcbCopper(project).find(({shape, side}) => side === "top" && shape.kind === "round" && shape.x === drill.x && shape.y === drill.z);
  assert.ok(pad, "the link's end has a pad on the top");
  const ring = pcbCopperGeometry(frame, pad.shape, "top", drills);
  // Exactly the pad's polygon less the bore's, and nothing left inside it.
  const sides = 20;
  assert.ok(Math.abs(areaOf(ring) - (polygonArea(pad.shape.radius, sides) - polygonArea(drill.radius, sides))) < 1e-4);
  const [cx, cz] = copperToScene(frame, [drill.x, drill.z]);
  for (const {at} of triangles(ring)) assert.ok(Math.hypot(at[0] - cx, at[1] - cz) > drill.radius * 0.99, "a hole where the lead goes");
  // A trace that starts at the bore loses its end inside it and keeps the rest, cut cleanly at the hole.
  const stroke = pcbCopper(project).find(({place, side}) => "wire" in place && place.wire === 0 && side === "top").shape;
  const whole = pcbCopperGeometry(frame, stroke, "top"), cut = pcbCopperGeometry(frame, stroke, "top", drills);
  assert.ok(areaOf(cut) < areaOf(whole) && areaOf(cut) > areaOf(whole) * 0.8);
  const p = positionsOf(cut);
  for (let i = 0; i < p.count; i++) assert.ok(Math.hypot(p.getX(i) - cx, p.getZ(i) - cz) >= drill.radius * Math.cos(Math.PI / 20) - 1e-6, "no foil across the drill");
});

test("the model gives each trace one foil mesh on its face and no wire tube, and keeps it up to date", () => {
  const board = bare({cols: 12, rows: 8});
  const wires = [trace([1, 1], [5, 1]), trace([1, 3], [5, 3], {side: "bottom"}), {from: [8, 1], to: [8, 4]}];
  const model = new BoardModel();
  model.update(file(board, wires));
  const copper = model.copperObject();
  assert.ok(copper);
  const meshes = copper.children.filter(child => child.userData.traceIndex !== undefined);
  assert.deepEqual(meshes.map(mesh => mesh.userData.traceIndex), [0, 1]);
  assert.equal(model.wireObject(0), undefined, "a trace is no jumper");
  assert.equal(model.wireObject(1), undefined);
  assert.ok(model.wireObject(2), "a link is a wire as before");
  assert.equal(model.routeObject(0), meshes[0]);
  assert.equal(model.routeObject(2), model.wireObject(2));
  // Picked only from its own face.
  const picked = Object.fromEntries(model.pickTargets().filter(({item}) => item.kind === "wire").map(({item, bottom}) => [item.index, bottom]));
  assert.deepEqual(picked, {0: false, 1: true, 2: undefined});
  const box = index => model.pickTargets().find(({item}) => item.index === index).bounds;
  assert.ok(Math.abs(box(0).max.y - SURFACE_LIFT) < 1e-6 && Math.abs(box(1).min.y - (BOARD_BOTTOM_Y - SURFACE_LIFT)) < 1e-6);
  // A trace moved is the same foil somewhere else; a jumper's change alone moves no foil.
  const before = box(0).max.x;
  model.update(file(board, [trace([1, 1], [8, 1]), wires[1], wires[2]]));
  assert.ok(box(0).max.x > before + 1.5);
  // Not a PCB any more: the copper goes.
  model.update(file({...board, type: "perfboard"}, [wires[2]]));
  assert.equal(model.copperObject(), undefined);
  assert.deepEqual(model.pickTargets().map(({item}) => item.index), [0]);
});

test("a home-etched via has a wire through it, shown as its build fits it; a plated one has none", () => {
  const vias = [[7, 4], [3.5, 2]];
  const etched = file(bare({cols: 12, rows: 8, vias}));
  const model = new BoardModel();
  model.update(etched);
  assert.ok(model.viaObject([7, 4])?.visible && model.viaObject([3.5, 2])?.visible);
  // The build view shows a via's wire only once it's fitted.
  model.update(etched, [], etched, [[7, 4]]);
  assert.equal(model.viaObject([7, 4]).visible, true);
  assert.equal(model.viaObject([3.5, 2]).visible, false);
  model.update(etched, [], etched, undefined);
  assert.equal(model.viaObject([3.5, 2]).visible, true);

  const plated = file(bare({cols: 12, rows: 8, vias, plated: true}));
  model.update(plated);
  assert.equal(model.viaObject([7, 4]), undefined);
  const board = model.root.getObjectByName("Board");
  assert.ok(board.getObjectByName("PCB hole plating"), "a plated hole is lined");
  model.update(etched);
  assert.equal(model.root.getObjectByName("Board").getObjectByName("PCB hole plating"), undefined);
  assert.ok(model.viaObject([7, 4]));
  // A one-layer board has no vias to speak of.
  model.update(file(bare({cols: 12, rows: 8, layers: 1})));
  assert.equal(model.viaObject([7, 4]), undefined);
});

test("mounting holes are drilled through the laminate and the copper but never plated", () => {
  const board = bare({cols: 12, rows: 8, plated: true, appearance: {mounting: true}});
  const project = file(board, [{from: [4, 4], to: [6, 4]}]);
  const drills = pcbDrillContours(project);
  assert.ok(drills.some(({kind}) => kind === "mounting") && drills.some(({kind}) => kind === "lead"));
  const {children} = buildPcbCopper(kit(board), pcbCopper(project), drills);
  assert.ok(children.length > 0);
  const model = new BoardModel();
  model.update(project);
  const plating = model.root.getObjectByName("Board").getObjectByName("PCB hole plating");
  assert.ok(plating);
  // One instanced bore per drill size, counted over the leads only.
  const lining = plating.children.reduce((sum, mesh) => sum + mesh.count, 0);
  assert.equal(lining, drills.filter(({kind}) => kind === "lead").length);
});

test("the solder side draws the bottom copper in full, the top's faint through the board, and the drilled holes", () => {
  const board = bare({cols: 6, rows: 4, vias: [[3, 2]]});
  const project = file(board, [trace([1, 1], [4, 1]), trace([1, 3], [4, 3], {side: "bottom"}), {from: [2, 2], to: [2, 1]}]);
  const faintGroup = svg => svg.match(/<g opacity="0\.85">(.*?)<\/g>/s)?.[1] ?? "";
  const above = renderBoardSvg(project, {view: {}});
  assert.ok(faintGroup(above).includes(PCB_BOTTOM_COPPER) && !faintGroup(above).includes(PCB_TOP_COPPER), "from above the bottom copper is the faint one");
  const below = renderBoardSvg(project, {view: {solderSide: true}});
  assert.ok(faintGroup(below).includes(PCB_TOP_COPPER) && !faintGroup(below).includes(PCB_BOTTOM_COPPER), "from below the top copper is");
  assert.ok(below.includes(PCB_BOTTOM_COPPER));
  // Mirrored left to right, as any board seen from below.
  assert.match(below, /translate\(300 0\) scale\(-1 1\)/);
  // A hole through each of the link's two ends and the via, at their drills' size, and none at the other places.
  const drilled = [...below.matchAll(/<circle cx="([\d.]+)" cy="([\d.]+)" r="([\d.]+)" fill="#0a110f"/g)].map(([, x, y]) => `${x},${y}`).sort();
  assert.deepEqual(drilled, [[2, 1], [2, 2], [3, 2]].map(([col, row]) => `${gridToPx(col)},${gridToPx(row)}`).sort());
  assert.equal(pcbDrills(project).length, 3);
});

test("a home-etched board's video etches the copper first, then fits each via, then builds as any board", async () => {
  const {storyboard} = await load("build-video/storyboard");
  const {buildSteps} = await load("project-file/build-order");
  const project = file(bare({cols: 12, rows: 8, vias: [[3.5, 2], [7, 4]]}), [trace([1, 1], [5, 1]), {from: [8, 1], to: [8, 4]}]);
  project.placedStandardComponents = [{ref: "R1", definitionId: "resistor", from: [1, 1], to: [5, 1]}];
  const {arrivals, seconds} = storyboard(project);
  const guide = buildSteps(project).flatMap(({items}) => items).filter(({kind}) => kind !== "test");
  assert.deepEqual(arrivals.map(({item}) => item), guide, "everything in the guide, once, in order");
  assert.deepEqual(arrivals.slice(0, 3).map(({item}) => item.kind), ["etch", "via", "via"]);
  assert.ok(seconds >= 15 && seconds <= 30);
  // A board house's plated one comes made: nothing to etch, and no via piece.
  const made = storyboard({...project, board: {...project.board, plated: true}}).arrivals.map(({item}) => item.kind);
  assert.ok(!made.includes("etch") && !made.includes("via"));
});

test("a pad, a via and its bore stand where the hole's lead and solder joint do, half a pitch in from the grid's corner", () => {
  const board = bare({cols: 12, rows: 8});
  const project = file(board, [trace([3, 2], [7, 2]), {from: [3, 2], to: [3, 5]}]);
  const frame = new BoardFrame(board);
  const pad = pcbCopper(project).find(({side, shape}) => side === "top" && shape.kind === "round" && shape.x === 3 * 2.54 && shape.y === 2 * 2.54);
  assert.ok(pad, "the link's end has a pad on its hole");
  const points = positionsOf(pcbCopperGeometry(frame, pad.shape, "top"));
  let x = 0, z = 0;
  for (let i = 0; i < points.count; i++) { x += points.getX(i); z += points.getZ(i); }
  // Where the scene puts that hole for a lead or a solder joint: frame.x/z of the hole's pixel centre.
  assert.ok(Math.abs(x / points.count - frame.x(gridToPx(3))) < 1e-6);
  assert.ok(Math.abs(z / points.count - frame.z(gridToPx(2))) < 1e-6);
  const [bore] = pcbDrillContours(project).filter(({at}) => at[0] === 3 && at[1] === 2);
  const [bx, bz] = copperToScene(frame, [bore.x, bore.z]);
  assert.ok(Math.abs(bx - frame.x(gridToPx(3))) < 1e-6 && Math.abs(bz - frame.z(gridToPx(2))) < 1e-6);
});
