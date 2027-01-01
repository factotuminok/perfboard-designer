import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {after, test} from "node:test";
import {createServer} from "vite";

const vite = await createServer({configFile: false, server: {middlewareMode: true, hmr: false, watch: {ignored: "**/*"}}, optimizeDeps: {disabled: true}});
after(() => vite.close());
const load = name => vite.ssrLoadModule(`/${name}.ts`);
const {fabricationFiles, FAB_NAMES} = await load("src/board-render/fab/index");
const {pcbBoard} = await load("src/project-file/pcb/pcb-board");
const {PCB_APPEARANCE} = await load("src/project-file/board-appearance");
const {copperDistance, copperTouches, nearbyPairs} = await load("src/project-file/pcb/copper");
const {zipped} = await load("src/project-file/zip");
const {sketchDownload} = await load("src/project-file/sketch-download");

// 2024-05-17 09:30:20 on the machine's clock, which the zip's stamps read back the same way.
const WHEN = new Date(2024, 4, 17, 9, 30, 20);
const CREATED = WHEN.toISOString().replace(/\.\d+Z$/, "+00:00");

const pcb = (wires = [], extra = {}, board = {}) => ({
  version: 22, board: pcbBoard({cols: 4, rows: 4, ...board}), pads: [], wires,
  placedIcs: [], placedStandardComponents: [], placedAdvancedComponents: [], customIcs: [], ...extra,
});
const trace = (points, extra = {}) => ({
  kind: "trace", widthMm: 0.4064, from: points[0], to: points[points.length - 1], ...(points.length > 2 ? {via: points.slice(1, -1)} : {}), ...extra,
});
const resistor = (ref, from, to) => ({ref, definitionId: "resistor", from, to});
const chip = (ref, at) => ({ref, name: "NE555 Timer", category: "ics.timers", widthPin: 3, heightPin: 4, rotation: 0, pinDescription: {}, at});

// The known board: 4 × 4 holes with mounting holes on, so its outline is 16 × 21.16 mm (a board with mounting holes is
// at least 16 mm wide and has 5.5 mm of margin above and below the holes). Two through-hole pads (R1's leads), a bottom
// trace from R1's second pad to a via, and the via. Its centre is at (3.81, 3.81) mm, so the outline's bottom-left corner
// is (-4.19, 14.39 below) and every file's origin is that corner.
const known = (board = {}) => pcb(
  [trace([[3, 0], [3, 2], [1, 2]], {side: "bottom"})],
  {placedStandardComponents: [resistor("R1", [0, 0], [3, 0])]},
  {appearance: {...PCB_APPEARANCE, mounting: true}, vias: [[1, 2]], plated: true, ...board},
);

const fabrication = (project, options = {}) => fabricationFiles(project, {when: WHEN, ...options});
const files = (project, options) => fabrication(project, options).files;
const byName = list => Object.fromEntries(list.map(file => [file.name, file.text]));
const lines = text => text.split("\n").filter(Boolean);

// ---- Syntax ----

function checkGerber(name, text) {
  const all = lines(text);
  assert.ok(all[0].startsWith("G04"), `${name} starts with a comment`);
  assert.ok(all.includes("%MOMM*%") && all.includes("%FSLAX46Y46*%"), `${name} is millimetres in 4.6`);
  assert.equal(all[all.length - 1], "M02*", `${name} ends with M02*`);
  assert.ok(text.endsWith("\n"));
  const defined = new Set();
  let selected = false;
  for (const line of all) {
    const define = /^%ADD(\d+)([CRO]),([\d.]+)(X([\d.]+))?\*%$/.exec(line);
    if (define) {
      assert.ok(Number(define[1]) >= 10, `${name}: apertures start at D10`);
      defined.add(`D${define[1]}`);
      continue;
    }
    const select = /^(D\d+)\*$/.exec(line);
    if (select) {
      assert.ok(defined.has(select[1]), `${name}: ${select[1]} is defined before it's selected`);
      selected = true;
      continue;
    }
    if (/^(X-?\d+)?(Y-?\d+)?D0[123]\*$/.test(line)) {
      assert.ok(selected, `${name}: an aperture is selected before anything is drawn`);
      continue;
    }
    assert.ok(/^(G0[14][^*]*\*|%[A-Z.]+[^*]*\*%|M02\*)$/.test(line), `${name}: unexpected line ${line}`);
  }
  const attributes = Object.fromEntries(all.filter(line => line.startsWith("%TF.")).map(line => /^%TF\.(\w+),(.*)\*%$/.exec(line).slice(1, 3)));
  assert.ok(attributes.FileFunction && attributes.FilePolarity && attributes.Part && attributes.GenerationSoftware && attributes.CreationDate, `${name} has its X2 attributes`);
  return attributes;
}

function checkExcellon(name, text) {
  const all = lines(text);
  assert.equal(all[0], "M48");
  assert.ok(all.includes("METRIC,TZ"));
  assert.equal(all[all.length - 1], "M30");
  const end = all.indexOf("%");
  assert.ok(end > 0, `${name} has a header end`);
  const tools = all.slice(0, end).filter(line => /^T\d\dC/.test(line));
  assert.ok(tools.length);
  const known = new Set(tools.map(line => line.slice(0, 3)));
  tools.forEach((tool, i) => assert.equal(tool.slice(0, 3), `T${String(i + 1).padStart(2, "0")}`));
  let current;
  const holes = [];
  for (const line of all.slice(end + 1)) {
    if (line === "G90" || line === "G05" || line === "T00" || line === "M30") continue;
    if (/^T\d\d$/.test(line)) {
      assert.ok(known.has(line), `${name}: ${line} is in the tool list`);
      current = line;
    } else {
      const hole = /^X(-?\d+\.\d{3})Y(-?\d+\.\d{3})$/.exec(line);
      assert.ok(hole, `${name}: unexpected line ${line}`);
      assert.ok(current, "a tool is selected before any hole");
      holes.push({tool: current, diameter: Number(tools.find(tool => tool.startsWith(current)).slice(4)), x: Number(hole[1]), y: Number(hole[2])});
    }
  }
  return holes;
}

test("file names: the layer set is KiCad's, and NPTH.drl only comes with unplated holes", () => {
  const names = files(known()).map(file => file.name);
  assert.deepEqual(names, ["F_Cu.gtl", "B_Cu.gbl", "F_Mask.gts", "B_Mask.gbs", "F_Silkscreen.gto", "B_Silkscreen.gbo", "Edge_Cuts.gm1", "PTH.drl", "NPTH.drl"]);
  assert.deepEqual(names, [
    FAB_NAMES.topCopper, FAB_NAMES.bottomCopper, FAB_NAMES.topMask, FAB_NAMES.bottomMask, FAB_NAMES.topSilk, FAB_NAMES.bottomSilk, FAB_NAMES.outline, FAB_NAMES.plated, FAB_NAMES.unplated,
  ]);
  // No mounting holes and plated: nothing unplated to drill.
  assert.deepEqual(files(known({appearance: {...PCB_APPEARANCE, mounting: false}})).map(file => file.name), names.slice(0, 8));
  // Not plated: the pin and via holes are unplated, so the board has no plated holes.
  assert.deepEqual(files(known({plated: false})).map(file => file.name), [...names.slice(0, 7), "NPTH.drl"]);
  // A board that isn't a PCB has none.
  assert.deepEqual(files({...known(), board: {type: "perfboard", cols: 4, rows: 4, appearance: PCB_APPEARANCE}}), []);
});

test("a board of one layer has no top copper or top mask and drills through only L1", () => {
  const names = files(known({layers: 1, vias: []})).map(file => file.name);
  assert.ok(!names.includes("F_Cu.gtl") && !names.includes("F_Mask.gts"));
  assert.ok(names.includes("B_Cu.gbl") && names.includes("B_Mask.gbs") && names.includes("Edge_Cuts.gm1"));
  const set = byName(files(known({layers: 1, vias: []})));
  assert.equal(checkGerber("B_Cu", set["B_Cu.gbl"]).FileFunction, "Copper,L1,Bot");
  assert.ok(lines(set["PTH.drl"]).includes("; #@! TF.FileFunction,Plated,1,1,PTH"));
  assert.ok(lines(set["NPTH.drl"]).includes("; #@! TF.FileFunction,NonPlated,1,1,NPTH"));
});

test("Gerber files follow RS-274X and carry their X2 attributes", () => {
  const set = byName(files(known()));
  const expected = {
    "F_Cu.gtl": ["Copper,L1,Top", "Positive"], "B_Cu.gbl": ["Copper,L2,Bot", "Positive"],
    "F_Mask.gts": ["Soldermask,Top", "Negative"], "B_Mask.gbs": ["Soldermask,Bot", "Negative"],
    "F_Silkscreen.gto": ["Legend,Top", "Positive"], "B_Silkscreen.gbo": ["Legend,Bot", "Positive"],
    "Edge_Cuts.gm1": ["Profile,NP", "Positive"],
  };
  for (const [name, [fileFunction, polarity]] of Object.entries(expected)) {
    const attributes = checkGerber(name, set[name]);
    assert.equal(attributes.FileFunction, fileFunction, name);
    assert.equal(attributes.FilePolarity, polarity, name);
    assert.equal(attributes.Part, "Single");
    assert.equal(attributes.CreationDate, CREATED);
    assert.equal(attributes.GenerationSoftware, "Perfboard Designer,Perfboard Designer,1");
  }
  for (const name of ["PTH.drl", "NPTH.drl"]) checkExcellon(name, set[name]);
});

// ---- Exact values ----

test("the known board's copper: apertures and coordinates, in mm × 10⁶, +Y up from the outline's bottom-left", () => {
  const set = byName(files(known()));
  // Its two pads and its via (1.651 mm across: 65 mil) on top, in the order the copper lists them: traces, vias, pads.
  assert.equal(set["F_Cu.gtl"], [
    "G04 Perfboard Designer fabrication file*",
    "%TF.GenerationSoftware,Perfboard Designer,Perfboard Designer,1*%",
    `%TF.CreationDate,${CREATED}*%`,
    "%TF.SameCoordinates,Original*%",
    "%TF.FileFunction,Copper,L1,Top*%",
    "%TF.FilePolarity,Positive*%",
    "%TF.Part,Single*%",
    "%FSLAX46Y46*%",
    "%MOMM*%",
    "%LPD*%",
    "G01*",
    "%ADD10C,1.651000*%",
    "D10*",
    "X6730000Y9310000D03*",
    "X4190000Y14390000D03*",
    "X11810000Y14390000D03*",
    "M02*",
    "",
  ].join("\n"));
  // The bottom has the trace (0.4064 mm) first, then the same via and pads.
  const bottom = lines(set["B_Cu.gbl"]);
  assert.deepEqual(bottom.slice(bottom.indexOf("G01*")), [
    "G01*",
    "%ADD10C,0.406400*%",
    "%ADD11C,1.651000*%",
    "D10*",
    "X11810000Y14390000D02*",
    "X11810000Y9310000D01*",
    "X6730000Y9310000D01*",
    "D11*",
    "X6730000Y9310000D03*",
    "X4190000Y14390000D03*",
    "X11810000Y14390000D03*",
    "M02*",
  ]);
});

test("mask: the pads are open a little wider than their copper, the via is tented and traces are covered", () => {
  const set = byName(files(known()));
  for (const name of ["F_Mask.gts", "B_Mask.gbs"]) {
    const body = lines(set[name]);
    assert.deepEqual(body.slice(body.indexOf("G01*")), ["G01*", "%ADD10C,1.751000*%", "D10*", "X4190000Y14390000D03*", "X11810000Y14390000D03*", "M02*"], name);
    assert.ok(!set[name].includes("X6730000Y9310000"), "no opening over the via");
  }
});

test("silkscreen: the part's reference and line, drawn with a 0.15 mm pen; the outline is the closed board edge", () => {
  const set = byName(files(known()));
  const top = lines(set["F_Silkscreen.gto"]);
  assert.deepEqual(top.filter(line => line.startsWith("%ADD")), ["%ADD10C,0.150000*%"]);
  // R1's lettering and the line between its pads: draws only, and every one inside the outline (0..16 by 0..21.16 mm).
  const draws = top.filter(line => /D0[12]\*$/.test(line));
  assert.ok(draws.length > 8);
  for (const line of top.filter(line => /^X/.test(line))) {
    const [, x, y] = /^X(-?\d+)Y(-?\d+)D0\d\*$/.exec(line);
    assert.ok(x >= 0 && x <= 16e6 && y >= 0 && y <= 21.16e6, line);
  }
  assert.ok(!top.some(line => line.endsWith("D03*")), "a part of two leads has no pin-1 mark");
  // Nothing of the bottom silkscreen: the part is through-hole, on top.
  assert.deepEqual(lines(set["B_Silkscreen.gbo"]).filter(line => /^(%ADD|X)/.test(line)), []);
  assert.deepEqual(lines(set["Edge_Cuts.gm1"]).slice(11), [
    "%ADD10C,0.050000*%",
    "D10*",
    "X0Y21160000D02*",
    "X16000000Y21160000D01*",
    "X16000000Y0D01*",
    "X0Y0D01*",
    "X0Y21160000D01*",
    "M02*",
  ]);
});

test("a chip's pin 1 is marked with a dot on the silkscreen", () => {
  const set = byName(files(pcb([], {placedIcs: [chip("U1", [1, 1])]}, {cols: 6, rows: 6})));
  const top = lines(set["F_Silkscreen.gto"]);
  assert.deepEqual(top.filter(line => line.startsWith("%ADD")), ["%ADD10C,0.150000*%", "%ADD11C,0.600000*%"]);
  assert.equal(top.filter(line => line.endsWith("D03*")).length, 1);
});

test("two-lead polarity marks follow K and +, not pin 1", () => {
  const silk = (definitionId, row = 2) => {
    const project = pcb([], {
      placedStandardComponents: [{ref: "P1", definitionId, from: [1, row], to: [5, row]}],
    }, {cols: 7, rows: 6});
    return copperOf(byName(files(project))["F_Silkscreen.gto"]);
  };
  for (const [part, x] of [["diode", 12.7195], ["led", 5.0605]]) {
    const shapes = silk(part);
    const bars = shapes.filter(shape => shape.kind === "stroke" && shape.points.length === 2
      && shape.points[0][0] === shape.points[1][0] && Math.abs(Math.abs(shape.points[0][1] - shape.points[1][1]) - 1.8) < 1e-6);
    assert.equal(bars.length, 1, `${part} has one cathode bar`);
    assert.equal(bars[0].points[0][0], x, `${part}'s bar is next to its K lead`);
    assert.ok(shapes.every(shape => shape.kind !== "round"), `${part} has no pin-1 dot`);
  }

  for (const [row, y] of [[2, 10.5655], [0, 12.2945]]) {
    // Positive is pin 2, at X13.970. On the top row the cross must move below the pad.
    const shapes = silk("electrolytic-capacitor", row);
    const cross = shapes.filter(shape => shape.kind === "stroke" && shape.points.length === 2
      && Math.abs(Math.hypot(shape.points[0][0] - shape.points[1][0], shape.points[0][1] - shape.points[1][1]) - 0.7) < 1e-6);
    assert.deepEqual(cross.map(shape => shape.points), [
      [[13.62, y], [14.32, y]], [[13.97, y + 0.35], [13.97, y - 0.35]],
    ].map(stroke => stroke.map(point => point.map(value => Number(value.toFixed(6))))));
    assert.ok(shapes.every(shape => shape.kind !== "round"), "the capacitor has no pin-1 dot");
  }
});

test("a bottom-side R has its full-height stem on the right, in the Gerber top-view frame", () => {
  const project = pcb([], {
    placedStandardComponents: [{ref: "R1", definitionId: "resistor-1206", from: [1, 1], to: [3, 1]}],
  });
  const set = byName(files(project));
  assert.ok(set["B_Silkscreen.gbo"].includes("X7850000Y7900500D02*\nX7850000Y9400500D01*"));
  assert.ok(!set["F_Silkscreen.gto"].includes("D01*"));
});

test("edge parts keep the full silkscreen aperture inside the outline", () => {
  const edgeChip = pcb([], {placedIcs: [chip("U1", [0, 0])]});
  const edgeJack = pcb([], {
    placedAdvancedComponents: [{ref: "J1", definitionId: "dc-barrel-jack", at: [2, 3], rotation: 0, rows: 1, cols: 1}],
  }, {cols: 6, rows: 6});
  for (const [project, size, ref] of [[edgeChip, 10.16, "U1"], [edgeJack, 15.24, "J1"]]) {
    const result = fabrication(project);
    const shapes = copperOf(byName(result.files)["F_Silkscreen.gto"]);
    assert.ok(result.warnings.some(warning => warning.startsWith(`${ref} has an outline`)));
    assert.ok(!result.warnings.some(warning => warning.startsWith(`${ref} has no room on the board for its label`)));
    assert.ok(shapes.length > 0, `${ref}'s silkscreen isn't thrown away`);
    for (const shape of shapes) {
      const points = shape.kind === "round" ? [[shape.x, shape.y]] : shape.points;
      const radius = shape.kind === "round" ? shape.radius : shape.width / 2;
      for (const [x, y] of points) {
        assert.ok(x - radius >= 0 && y - radius >= 0 && x + radius <= size && y + radius <= size,
          `${ref}: ink at (${x}, ${y}) with radius ${radius} is outside a ${size} mm board`);
      }
    }
    if (ref === "J1") assert.ok(shapes.some(shape => shape.points?.some(([x]) => x === 14.915)), "the overhang's sides stop just inside the edge");
  }
});

// ---- Drills ----

test("Excellon: tools in ascending size, each hole where its pad or via is, mounting holes unplated", () => {
  const set = byName(files(known()));
  assert.equal(set["PTH.drl"], [
    "M48",
    "; DRILL file created by Perfboard Designer",
    "; #@! TF.GenerationSoftware,Perfboard Designer,Perfboard Designer,1",
    `; #@! TF.CreationDate,${CREATED}`,
    "; #@! TF.FileFunction,Plated,1,2,PTH",
    "; #@! TF.FilePolarity,Positive",
    "FMAT,2",
    "METRIC,TZ",
    "T01C0.800",
    "%",
    "G90",
    "G05",
    "T01",
    "X4.190Y14.390",
    "X11.810Y14.390",
    "X6.730Y9.310",
    "T00",
    "M30",
    "",
  ].join("\n"));
  const npth = checkExcellon("NPTH.drl", set["NPTH.drl"]);
  assert.deepEqual(npth.map(({diameter, x, y}) => [diameter, x, y]), [[3, 13.6, 2.4], [3, 2.4, 2.4], [3, 13.6, 18.76], [3, 2.4, 18.76]]);
  assert.ok(set["NPTH.drl"].includes("; #@! TF.FileFunction,NonPlated,1,2,NPTH"));

  // Not plated, the pin and via holes are unplated too, smallest drill first.
  const unplated = byName(files(known({plated: false})));
  assert.ok(!("PTH.drl" in unplated));
  const holes = checkExcellon("NPTH.drl", unplated["NPTH.drl"]);
  assert.deepEqual(holes.map(({tool, diameter}) => [tool, diameter]), [["T01", 0.8], ["T01", 0.8], ["T01", 0.8], ["T02", 3], ["T02", 3], ["T02", 3], ["T02", 3]]);
  assert.deepEqual(holes.slice(0, 3).map(({x, y}) => [x, y]), [[4.19, 14.39], [11.81, 14.39], [6.73, 9.31]]);
  // The dialog's choice overrides the board's setting.
  assert.ok("PTH.drl" in byName(files(known({plated: false}), {plated: true})));
  assert.ok(!("PTH.drl" in byName(files(known({plated: true}), {plated: false}))));
});

test("the board's drill rule sets the drill, and a surface-mount pad has no hole", () => {
  const set = byName(files(known({rules: {drill: 1}})));
  assert.ok(set["PTH.drl"].includes("T01C1.000"));
  const smd = pcb([], {placedStandardComponents: [{ref: "R1", definitionId: "resistor-1206", from: [1, 1], to: [3, 1]}]}, {plated: true});
  const names = files(smd).map(file => file.name);
  assert.ok(!names.includes("PTH.drl"), "a surface-mount part has no drilled hole");
  const copper = byName(files(smd));
  assert.ok(!lines(copper["B_Cu.gbl"]).some(line => line.startsWith("%ADD") && line.includes("C,")), "its pads are rectangles");
  assert.ok(lines(copper["B_Cu.gbl"]).some(line => /^%ADD\d+R,/.test(line)));
  assert.ok(lines(copper["B_Silkscreen.gbo"]).some(line => line.startsWith("%ADD")), "its outline is on the bottom silkscreen");
});

test("M3 hardware drills unplated at the grid hole or the physical corner, without a duplicate stock drill", () => {
  const project = {
    ...known(),
    placedAdvancedComponents: [
      {ref: "H1", definitionId: "spacer-brass-m3-10mm", at: [1, 1], rotation: 0, rows: 1, cols: 1},
      {ref: "H2", definitionId: "spacer-brass-m3-10mm", at: [0, 0], cornerMount: true, rotation: 0, rows: 1, cols: 1},
    ],
  };
  const set = byName(files(project));
  const holes = checkExcellon("NPTH.drl", set["NPTH.drl"]);
  assert.equal(holes.length, 5);
  assert.deepEqual(holes.filter(hole => hole.diameter === 3.2).map(({x, y}) => [x, y]), [[2.4, 18.76], [6.73, 11.85]]);
  assert.deepEqual(checkExcellon("PTH.drl", set["PTH.drl"]), checkExcellon("PTH.drl", byName(files(known()))["PTH.drl"]));
});

test("unsupported mounting geometry warns without making up a drill", () => {
  const project = pcb([], {
    placedAdvancedComponents: [
      {ref: "H1", definitionId: "custom", at: [1, 1], rotation: 0, rows: 1, cols: 1, custom: {name: "Unspecified hardware", cols: 1, rows: 1, pins: []}},
      {ref: "H2", definitionId: "spacer-brass-m3-10mm", at: [0, 0], cornerMount: true, rotation: 0, rows: 1, cols: 1},
    ],
  }, {plated: true, appearance: {...PCB_APPEARANCE, mounting: false}});
  const {files: list, warnings} = fabrication(project);
  assert.ok(!list.some(file => file.name.endsWith(".drl")));
  assert.ok(warnings.some(warning => /H1.*size isn't known/.test(warning)));
  assert.ok(warnings.some(warning => /H2.*corner mounting hole/.test(warning)));
});

test("a mounting hole shared with a via is drilled once, unplated, and warns", () => {
  const project = {
    ...known(),
    placedAdvancedComponents: [{ref: "H1", definitionId: "spacer-brass-m3-10mm", at: [1, 2], rotation: 0, rows: 1, cols: 1}],
  };
  const {files: list, warnings} = fabrication(project);
  const set = byName(list);
  assert.ok(!set["PTH.drl"].includes("X6.730Y9.310"));
  const holes = checkExcellon("NPTH.drl", set["NPTH.drl"]).filter(({x, y}) => x === 6.73 && y === 9.31);
  assert.deepEqual(holes, [{tool: "T02", diameter: 3.2, x: 6.73, y: 9.31}]);
  assert.ok(warnings.some(warning => /mounting hole shares a drill/.test(warning)));
});
// ---- Clearance ----

// The copper a Gerber file draws, as copper.ts's shapes in the file's own frame (mm, Y up).
function copperOf(text) {
  const shapes = [];
  const apertures = new Map();
  let current, path;
  const finish = () => {
    if (path && path.length > 1) shapes.push({kind: "stroke", points: path, width: current.diameter});
    path = undefined;
  };
  for (const line of lines(text)) {
    const define = /^%ADD(\d+)([CRO]),([\d.]+)(?:X([\d.]+))?\*%$/.exec(line);
    if (define) {
      apertures.set(`D${define[1]}`, define[2] === "C" ? {diameter: Number(define[3])} : {width: Number(define[3]), height: Number(define[4])});
      continue;
    }
    const select = /^(D\d+)\*$/.exec(line);
    if (select) {
      finish();
      current = apertures.get(select[1]);
      continue;
    }
    const op = /^X(-?\d+)Y(-?\d+)D0([123])\*$/.exec(line);
    if (!op) continue;
    const [x, y] = [Number(op[1]) / 1e6, Number(op[2]) / 1e6];
    if (op[3] === "2") {
      finish();
      path = [[x, y]];
    } else if (op[3] === "1") path.push([x, y]);
    else if (current.diameter) shapes.push({kind: "round", x, y, radius: current.diameter / 2});
    else shapes.push({kind: "rect", left: x - current.width / 2, right: x + current.width / 2, top: y - current.height / 2, bottom: y + current.height / 2});
  }
  finish();
  return shapes;
}

// The closest any two pieces of copper that don't touch come, in mm; nothing (Infinity) when there's only one piece.
function closestApart(shapes) {
  const group = shapes.map((_, i) => i);
  const root = i => group[i] === i ? i : (group[i] = root(group[i]));
  const near = nearbyPairs(shapes, 1);
  for (const [i, j] of near) if (copperTouches(shapes[i], shapes[j])) group[root(i)] = root(j);
  let least = Infinity;
  for (const [i, j] of near) if (root(i) !== root(j)) least = Math.min(least, copperDistance(shapes[i], shapes[j]));
  return least;
}

test("clearance: no two pieces of copper that aren't joined are closer than the board's rule, on either side", () => {
  // A narrow trace runs between two pads of a chip a pitch apart, as the rules allow (pad radius + clearance + half the trace ≤ 50 mil).
  const crowded = pcb([trace([[0, 1.5], [2, 1.5]], {side: "bottom", widthMm: 0.254}), trace([[0, 2.5], [2, 2.5]], {widthMm: 0.254})], {placedIcs: [chip("U1", [1, 1])]}, {cols: 6, rows: 6});
  for (const project of [known(), crowded]) {
    const clearance = project.board.rules.clearance;
    const set = byName(files(project));
    for (const name of ["F_Cu.gtl", "B_Cu.gbl"]) {
      const gap = closestApart(copperOf(set[name]));
      assert.ok(gap >= clearance - 1e-6, `${name}: ${gap} mm is under ${clearance} mm`);
    }
  }
  // The crowded board's gap is the narrow trace to a pad: 1.27 - 0.127 - 0.8255.
  assert.ok(Math.abs(closestApart(copperOf(byName(files(crowded))["B_Cu.gbl"])) - 0.3175) < 1e-6);
  // The check does see a board that is too tight: the same trace at 16 mil is 0.2413 mm from a pad, under 10 mil.
  const tight = pcb([trace([[0, 1.5], [2, 1.5]], {side: "bottom"})], {placedIcs: [chip("U1", [1, 1])]}, {cols: 6, rows: 6});
  assert.ok(closestApart(copperOf(byName(files(tight))["B_Cu.gbl"])) < tight.board.rules.clearance);
});

// ---- Determinism, the ZIP ----

test("the same board and time give the same files, byte for byte, ZIP included", () => {
  const [a, b] = [files(known()), files(known())];
  assert.deepEqual(a, b);
  const zip = list => zipped(new Map(list.map(file => [file.name, file.text])), WHEN);
  assert.deepEqual(zip(a), zip(b));
  // Another time is another stamp and nothing else.
  const later = files(known(), {when: new Date(2025, 0, 2, 3, 4, 6)});
  assert.notDeepEqual(zip(later), zip(a));
  assert.equal(later[0].text.replace(/CreationDate,[^*]+/, ""), a[0].text.replace(/CreationDate,[^*]+/, ""));
});

// A zip's entries: the DOS time and date of each local header and each entry of its list, and the names.
function stamps(archive) {
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
  const names = [], times = [], days = [];
  const end = archive.length - 22;
  assert.equal(view.getUint32(end, true), 0x06054b50);
  let at = view.getUint32(end + 16, true);
  for (let i = 0; i < view.getUint16(end + 10, true); i++) {
    assert.equal(view.getUint32(at, true), 0x02014b50);
    times.push(view.getUint16(at + 12, true));
    days.push(view.getUint16(at + 14, true));
    const length = view.getUint16(at + 28, true);
    const local = view.getUint32(at + 42, true);
    assert.equal(view.getUint32(local, true), 0x04034b50);
    assert.equal(view.getUint16(local + 10, true), times[i], "the local header says the same time");
    assert.equal(view.getUint16(local + 12, true), days[i], "and the same day");
    names.push(new TextDecoder().decode(archive.subarray(at + 46, at + 46 + length)));
    at += 46 + length;
  }
  return {names, times, days};
}

test("the ZIP lists the files' names and stamps each with the given time", () => {
  const list = files(known());
  const {names, times, days} = stamps(zipped(new Map(list.map(file => [file.name, file.text])), WHEN));
  assert.deepEqual(names, list.map(file => file.name));
  assert.ok(times.every(time => time === (9 << 11 | 30 << 5 | 10)), "09:30:20 in two-second steps");
  assert.ok(days.every(day => day === ((2024 - 1980) << 9 | 5 << 5 | 17)));
});

test("sketch downloads are the bytes they were before the zip took a time", () => {
  const program = {code: "void setup() {}\nvoid loop() {}\n", files: [{name: "helper.h", code: "#pragma once\nint helper();\n"}, {name: "helper.cpp", code: "int helper() { return 7; }\n"}]};
  const made = sketchDownload(program, "Blink Demo", "U1", WHEN);
  assert.equal(made.name, "Blink_Demo_U1.zip");
  const golden = readFileSync(new URL("./fixtures/sketch-zip-golden.bin", import.meta.url));
  assert.deepEqual(Buffer.from(made.data), golden);
});
