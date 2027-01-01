import assert from "node:assert/strict";
import {deflateRawSync} from "node:zlib";
import {after, test} from "node:test";
import {createServer} from "vite";

// The fabrication preview's pure code: the ZIP reader (src/features/fab/unzip.ts), the preview of a PCB project
// (project-preview.ts: layers, located problems, which trace, pad or part a point is on) and the view's geometry.
const vite = await createServer({configFile: false, server: {middlewareMode: true, hmr: false, watch: {ignored: "**/*"}}, optimizeDeps: {disabled: true}});
after(() => vite.close());
const load = name => vite.ssrLoadModule(`/src/${name}.ts`);
const {unzipFabrication, importFabricationFiles} = await load("features/fab/unzip");
const {projectFabPreview} = await load("features/fab/project-preview");
const {fabBounds, fabDistance, fitFabView, visibleFabLayers, zoomFabView} = await load("features/fab/preview-geometry");
const {markRuns} = await load("features/fab/preview-paths");
const {readFabrication} = await load("board-render/fab/read-fab");
const {fabFrame, fabPoint, fabricationFiles, FAB_NAMES} = await load("board-render/fab/index");
const {pcbBoard} = await load("project-file/pcb/pcb-board");
const {mmOf} = await load("project-file/pcb/copper");
const {PCB_APPEARANCE} = await load("project-file/board-appearance");
const {zipped} = await load("project-file/zip");

const WHEN = new Date(2024, 4, 17, 9, 30, 20);
const text = string => new TextEncoder().encode(string);

// ---- A ZIP writer for the cases the editor's own (stored only) can't make ----

const crcTable = Uint32Array.from({length: 256}, (_, i) => {
  let value = i;
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});
const crc32 = bytes => (bytes.reduce((crc, byte) => crcTable[(crc ^ byte) & 255] ^ (crc >>> 8), 0xffffffff) ^ 0xffffffff) >>> 0;

// `entries`: {name, data (string or bytes), method: 0 | 8, and for wrong archives: crc, size, flags, method, localName}
function archive(entries, {comment = 0, count, skipEnd = false} = {}) {
  const parts = [], central = [];
  let at = 0;
  for (const entry of entries) {
    const plain = typeof entry.data === "string" ? text(entry.data) : entry.data;
    const method = entry.method ?? 0;
    const body = method === 8 ? new Uint8Array(deflateRawSync(plain)) : plain;
    const name = text(entry.name), local = text(entry.localName ?? entry.name);
    const crc = entry.crc ?? crc32(plain), size = entry.size ?? plain.length;
    const flags = entry.flags ?? 0x0800;
    const streamed = (flags & 8) !== 0;
    const head = new DataView(new ArrayBuffer(30));
    head.setUint32(0, 0x04034b50, true);
    head.setUint16(4, 20, true);
    head.setUint16(6, flags, true);
    head.setUint16(8, method, true);
    if (!streamed) {
      head.setUint32(14, crc, true);
      head.setUint32(18, body.length, true);
      head.setUint32(22, size, true);
    }
    head.setUint16(26, local.length, true);
    const pieces = [new Uint8Array(head.buffer), local, body];
    if (streamed) {
      const descriptor = new DataView(new ArrayBuffer(16));
      descriptor.setUint32(0, 0x08074b50, true);
      descriptor.setUint32(4, crc, true);
      descriptor.setUint32(8, body.length, true);
      descriptor.setUint32(12, size, true);
      pieces.push(new Uint8Array(descriptor.buffer));
    }
    const entryHead = new DataView(new ArrayBuffer(46));
    entryHead.setUint32(0, 0x02014b50, true);
    entryHead.setUint16(4, 20, true);
    entryHead.setUint16(6, 20, true);
    entryHead.setUint16(8, flags, true);
    entryHead.setUint16(10, method, true);
    entryHead.setUint32(16, crc, true);
    entryHead.setUint32(20, body.length, true);
    entryHead.setUint32(24, size, true);
    entryHead.setUint16(28, name.length, true);
    entryHead.setUint32(42, at, true);
    central.push(new Uint8Array(entryHead.buffer), name);
    parts.push(...pieces);
    at += pieces.reduce((sum, piece) => sum + piece.length, 0);
  }
  const directory = central.reduce((sum, piece) => sum + piece.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, count ?? entries.length, true);
  end.setUint16(10, count ?? entries.length, true);
  end.setUint32(12, directory, true);
  end.setUint32(16, at, true);
  end.setUint16(20, comment, true);
  const all = [...parts, ...central, ...(skipEnd ? [] : [new Uint8Array(end.buffer), new Uint8Array(comment)])];
  const out = new Uint8Array(all.reduce((sum, piece) => sum + piece.length, 0));
  let place = 0;
  for (const piece of all) {
    out.set(piece, place);
    place += piece.length;
  }
  return out;
}

const unzip = (bytes, name = "board.zip") => unzipFabrication(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), name);
const GERBER = "G04 test*\n%MOMM*%\n%FSLAX46Y46*%\n%ADD10C,1.000000*%\nD10*\nX1000000Y2000000D03*\nM02*\n";

// ---- The ZIP reader ----

test("a ZIP of stored and of deflated files reads back as their text, names and all", async () => {
  const big = GERBER.repeat(400);
  const result = await unzip(archive([
    {name: "F_Cu.gtl", data: GERBER},
    {name: "B_Cu.gbl", data: big, method: 8},
    {name: "PTH.drl", data: "M48\nMETRIC\n%\nM30\n", method: 8},
    {name: "nested/", data: ""},
  ]));
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.files, [
    {name: "F_Cu.gtl", text: GERBER},
    {name: "B_Cu.gbl", text: big},
    {name: "PTH.drl", text: "M48\nMETRIC\n%\nM30\n"},
  ]);
});

test("an entry with a data descriptor (sizes after the data, as streaming writers make them) is read", async () => {
  for (const method of [0, 8]) {
    const result = await unzip(archive([{name: "F_Cu.gtl", data: GERBER, method, flags: 0x0800 | 8}]));
    assert.deepEqual(result.issues, [], `method ${method}`);
    assert.equal(result.files[0].text, GERBER);
  }
});

test("the editor's own ZIP of a board's fabrication files opens as the same layers the files read as", async () => {
  const pcb = known();
  const {files} = fabricationFiles(pcb, {when: WHEN});
  const bytes = zipped(new Map(files.map(file => [file.name, file.text])), WHEN);
  const result = await unzip(bytes);
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.files.map(file => file.name), files.map(file => file.name));
  assert.deepEqual(readFabrication(result.files), readFabrication(files));
});

test("importing: a ZIP alone, or loose files; a ZIP among other files is refused", async () => {
  const zip = new File([archive([{name: "a.gtl", data: GERBER, method: 8}])], "set.zip");
  const fromZip = await importFabricationFiles([zip]);
  assert.deepEqual(fromZip, {files: [{name: "a.gtl", text: GERBER}], issues: []});

  const loose = await importFabricationFiles([new File([GERBER], "top.gtl"), new File(["M48\nM30\n"], "holes.drl")]);
  assert.deepEqual(loose.files.map(file => file.name), ["top.gtl", "holes.drl"]);
  assert.deepEqual(loose.issues, []);

  const mixed = await importFabricationFiles([zip, new File([GERBER], "top.gtl")]);
  assert.deepEqual(mixed.files.map(file => file.name), ["top.gtl"]);
  assert.match(mixed.issues[0].message, /one ZIP at a time/);

  const binary = await importFabricationFiles([new File([new Uint8Array([0, 1, 2, 255])], "photo.png")]);
  assert.deepEqual(binary.files, []);
  assert.equal(binary.issues[0].file, "photo.png");
});

test("malformed ZIPs are reported by name and never throw: the entries that are fine are still read", async () => {
  const good = {name: "good.gtl", data: GERBER};
  const issuesOf = async (entries, options) => (await unzip(archive(entries, options))).issues.map(issue => `${issue.file}: ${issue.message}`);

  assert.match((await unzip(text("this is not a zip"))).issues[0].message, /central directory not found/);
  assert.match((await unzip(new Uint8Array(0))).issues[0].message, /central directory not found/);
  assert.match((await issuesOf([good], {skipEnd: true}))[0], /central directory not found/);
  const whole = archive([good]);
  assert.equal((await unzip(whole.slice(0, whole.length - 30))).files.length, 0);
  assert.match((await issuesOf([good], {count: 3}))[0], /Truncated or invalid ZIP central directory/);
  assert.deepEqual(await issuesOf([good], {comment: 5}), [], "a comment after the directory is fine");

  const flipped = archive([{name: "a.gtl", data: GERBER}, good]);
  flipped[30 + "a.gtl".length + 3] ^= 1;
  const corrupt = await unzip(flipped);
  assert.deepEqual(corrupt.files.map(file => file.name), ["good.gtl"]);
  assert.match(corrupt.issues[0].message, /checksum/);
  assert.equal(corrupt.issues[0].file, "a.gtl");

  const cases = {
    "bad crc": [{name: "x.gtl", data: GERBER, crc: 1}, /checksum|match/],
    "encrypted": [{name: "x.gtl", data: GERBER, flags: 0x0801}, /Encrypted or unsupported/],
    "sizes differ from the directory": [{name: "x.gtl", data: GERBER, size: 1, crc: 1}, /Invalid size for a stored|do not match/],
    "binary text": [{name: "x.gtl", data: new Uint8Array([71, 0, 4, 1])}, /plain-text/],
    "name differs": [{name: "x.gtl", localName: "y.gtl", data: GERBER}, /does not match/],
    "declared too small": [{name: "x.gtl", data: GERBER, method: 8, size: 10}, /expands beyond/],
    "declared too large": [{name: "x.gtl", data: GERBER, method: 8, size: GERBER.length + 50}, /wrong uncompressed size/],
    "stored size": [{name: "x.gtl", data: GERBER, size: 3}, /Invalid size for a stored/],
  };
  for (const [what, [entry, pattern]] of Object.entries(cases)) {
    const messages = await issuesOf([entry, good]);
    assert.ok(messages.some(message => pattern.test(message)), `${what}: ${messages}`);
    const result = await unzip(archive([entry, good]));
    assert.ok(result.files.every(file => file.name !== "x.gtl"), `${what}: the bad entry is not read`);
    assert.ok(result.files.some(file => file.name === "good.gtl"), `${what}: its sibling is`);
  }
});

test("limits: too many entries, more unpacked than allowed, a ZIP over the size limit, and a bomb", async () => {
  const many = Array.from({length: 129}, (_, i) => ({name: `f${i}.gtl`, data: "G04*\n"}));
  const tooMany = await unzip(archive(many));
  assert.match(tooMany.issues[0].message, /more than 128 entries/);
  assert.deepEqual(tooMany.files, []);

  // 25 MiB declared (and really there, deflated to almost nothing) is over the 24 MiB that may be unpacked: refused before inflating.
  const zeros = new Uint8Array(25 * 1024 * 1024);
  const huge = await unzip(archive([{name: "big.gtl", data: zeros, method: 8}]));
  assert.match(huge.issues[0].message, /24 MiB/);
  assert.deepEqual(huge.files, []);

  const large = new Uint8Array(8 * 1024 * 1024 + 1);
  assert.match((await unzip(large)).issues[0].message, /8 MiB or smaller/);

  // Declared small, really large: stops at the declared size rather than inflating it all.
  const bomb = await unzip(archive([{name: "bomb.gtl", data: new Uint8Array(4 * 1024 * 1024).fill(32), method: 8, size: 100}]));
  assert.match(bomb.issues[0].message, /expands beyond/);
  assert.deepEqual(bomb.files, []);
});

// ---- A PCB's preview ----

// A 4 × 4 board with mounting holes on: two pads (R1's leads), a bottom trace from R1's second pad to a via, and the via.
const pcb = (wires = [], extra = {}, board = {}) => ({
  version: 22, board: pcbBoard({cols: 4, rows: 4, ...board}), pads: [], wires,
  placedIcs: [], placedStandardComponents: [], placedAdvancedComponents: [], customIcs: [], ...extra,
});
const trace = (points, extra = {}) => ({
  kind: "trace", widthMm: 0.4064, from: points[0], to: points[points.length - 1], ...(points.length > 2 ? {via: points.slice(1, -1)} : {}), ...extra,
});
const known = (board = {}) => pcb(
  [trace([[3, 0], [3, 2], [1, 2]], {side: "bottom"})],
  {placedStandardComponents: [{ref: "R1", definitionId: "resistor", from: [0, 0], to: [3, 0]}]},
  {appearance: {...PCB_APPEARANCE, mounting: true}, vias: [[1, 2]], plated: true, ...board},
);

// Where a hole is in the files' own frame.
const inFiles = (project, at) => fabPoint(fabFrame(project.board), ...mmOf(at));
const preview = project => projectFabPreview(project, readFabrication);
const layer = (result, name) => result.layers.find(entry => entry.name === name);
const close = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 1e-3, `${message}: ${actual} is not ${expected}`);

test("the PCB's preview has the writer's layers, each on its side, and is the files as they would be written", () => {
  const project = known();
  const result = preview(project);
  const names = Object.fromEntries(result.layers.map(entry => [entry.name, `${entry.kind} ${entry.side}`]));
  assert.equal(names[FAB_NAMES.topCopper], "copper top");
  assert.equal(names[FAB_NAMES.bottomCopper], "copper bottom");
  assert.equal(names[FAB_NAMES.topMask], "mask top");
  assert.equal(names[FAB_NAMES.bottomSilk], "silk bottom");
  assert.equal(names[FAB_NAMES.outline], "outline both");
  assert.deepEqual(result.issues, []);
  assert.equal(result.plated, true);
  assert.deepEqual(result.layers, readFabrication(fabricationFiles(project, {when: new Date(0)}).files).layers);
  assert.equal(preview(pcb([], {}, {layers: 1})).layers.some(entry => entry.name === FAB_NAMES.topCopper), false, "a board of one layer has no top copper");
});

test("coordinates: every layer is millimetres from the outline's bottom-left corner, Y up, and the outline spans the board", () => {
  const project = known();
  const result = preview(project);
  const frame = fabFrame(project.board);
  const bounds = fabBounds([layer(result, FAB_NAMES.outline)]);
  close(bounds.left, -0.025, "outline left");
  close(bounds.bottom, -0.025, "outline bottom");
  close(bounds.right, frame.right - frame.left + 0.025, "outline right");
  close(bounds.top, frame.bottom - frame.top + 0.025, "outline top");

  // R1's first pad is a flash at its hole: Y up, so a higher row is lower in the file.
  const [x, y] = inFiles(project, [0, 0]);
  const pad = layer(result, FAB_NAMES.topCopper).marks.find(mark => mark.kind === "flash" && Math.hypot(mark.at[0] - x, mark.at[1] - y) < 1e-3);
  assert.ok(pad, "a pad at the first hole");
  close(inFiles(project, [0, 2])[1], y - 2 * 2.54, "two rows down is 5.08 mm lower");
  const drills = layer(result, FAB_NAMES.plated).marks;
  assert.ok(drills.some(mark => Math.hypot(mark.at[0] - x, mark.at[1] - y) < 1e-3), "and its drill");
});

test("which layers show: a face, and the layers switched off, in a fixed drawing order", () => {
  const result = preview(known());
  const names = (face, hidden = []) => visibleFabLayers(result.layers, face, new Set(hidden)).map(entry => entry.name);
  assert.ok(!names("top").includes(FAB_NAMES.bottomCopper) && names("top").includes(FAB_NAMES.topCopper));
  assert.ok(!names("bottom").includes(FAB_NAMES.topMask) && names("bottom").includes(FAB_NAMES.bottomCopper));
  assert.ok(names("top").includes(FAB_NAMES.outline) && names("bottom").includes(FAB_NAMES.plated), "the outline and the drills are on both faces");
  assert.ok(!names("both", [FAB_NAMES.topSilk]).includes(FAB_NAMES.topSilk));
  const all = names("both");
  const kinds = all.map(name => layer(result, name).kind);
  assert.deepEqual(kinds, [...kinds].sort((a, b) => ["other", "copper", "mask", "silk", "outline", "drill"].indexOf(a) - ["other", "copper", "mask", "silk", "outline", "drill"].indexOf(b)));
  assert.ok(all.indexOf(FAB_NAMES.bottomCopper) < all.indexOf(FAB_NAMES.topCopper), "the top's copper over the bottom's");
});

test("clicking: a trace, a pad, a via and a part's silkscreen are what they are; empty board and hidden layers are nothing", () => {
  const project = known();
  const result = preview(project);
  const all = result.layers;
  const only = names => all.filter(entry => names.includes(entry.name));
  const copper = only([FAB_NAMES.topCopper, FAB_NAMES.bottomCopper]);

  assert.deepEqual(result.hit(inFiles(project, [3, 1]), copper), {kind: "trace", index: 0}, "the middle of the bottom trace");
  assert.deepEqual(result.hit(inFiles(project, [0, 0]), copper), {kind: "pad", at: [0, 0]}, "R1's first pad");
  assert.deepEqual(result.hit(inFiles(project, [3, 0]), copper), {kind: "pad", at: [3, 0]}, "a pad over the end of the trace");
  assert.deepEqual(result.hit(inFiles(project, [1, 2]), copper), {kind: "pad", at: [1, 2]}, "a via is a pad of its hole");
  assert.equal(result.hit(inFiles(project, [1, 1]), copper), undefined, "bare board");
  assert.equal(result.hit(inFiles(project, [3, 1]), only([FAB_NAMES.topCopper])), undefined, "the bottom trace with only the top shown");
  assert.equal(result.hit(inFiles(project, [3, 1]), []), undefined, "nothing shown");
  assert.equal(result.hit(inFiles(project, [3, 1]), copper.filter(entry => entry.side === "top")), undefined);
  // A click within the reach given counts, one outside doesn't.
  const [x, y] = inFiles(project, [3, 1]);
  const bottom = only([FAB_NAMES.bottomCopper]);
  assert.deepEqual(result.hit([x + 0.15, y], bottom), {kind: "trace", index: 0}, "on the trace's width");
  assert.equal(result.hit([x + 0.3, y], bottom), undefined, "a little beside it");
  assert.deepEqual(result.hit([x + 0.3, y], bottom, 0.15), {kind: "trace", index: 0}, "within the reach of a finger or at low zoom");
  assert.equal(result.hit([x + 1.2, y], bottom, 0.15), undefined, "but not far from it");

  const silk = all.filter(entry => entry.kind === "silk");
  const marks = silk.flatMap(entry => entry.marks.map(mark => ({entry, mark})));
  assert.ok(marks.length, "R1 has silkscreen");
  const {entry, mark} = marks.find(({mark}) => mark.kind === "stroke") ?? marks[0];
  const at = mark.kind === "flash" ? mark.at : mark.points[0];
  assert.deepEqual(result.hit(at, [entry]), {kind: "part", ref: "R1"}, "the silkscreen is its part's");
  assert.equal(result.hit(at, []), undefined);
});

test("a board with two parts: the silkscreen under the pointer is the right part's", () => {
  const project = pcb([], {placedStandardComponents: [
    {ref: "R1", definitionId: "resistor", from: [0, 0], to: [3, 0]},
    {ref: "R2", definitionId: "resistor", from: [0, 3], to: [3, 3]},
  ]}, {cols: 6, rows: 6});
  const result = preview(project);
  const silk = result.layers.filter(entry => entry.kind === "silk" && entry.side === "top");
  const marks = silk.flatMap(entry => entry.marks);
  assert.ok(marks.length >= 2);
  const refs = new Set();
  for (const mark of marks) {
    const at = mark.kind === "flash" ? mark.at : mark.kind === "stroke" ? mark.points[0] : mark.contours[0][0];
    const hit = result.hit(at, silk);
    if (hit?.kind === "part") refs.add(hit.ref);
  }
  assert.deepEqual([...refs].sort(), ["R1", "R2"]);
});

test("board checks are placed where the problem is, on its face, with words", () => {
  const wires = [trace([[1, 1], [6, 1]], {widthMm: 1.1}), trace([[1, 1.5], [6, 1.5]], {widthMm: 1.1})];
  const project = pcb(wires, {}, {cols: 8, rows: 4});
  const result = preview(project);
  const clearance = result.problems.find(problem => problem.title.toLowerCase().includes("close"));
  assert.ok(clearance, result.problems.map(problem => problem.title).join("; "));
  assert.equal(clearance.level, "error");
  assert.equal(clearance.side, "top");
  assert.ok(clearance.detail.length > 0);
  const a = inFiles(project, [1, 1]), b = inFiles(project, [6, 1]), c = inFiles(project, [1, 1.5]);
  assert.ok(clearance.at[0] >= a[0] - 1e-6 && clearance.at[0] <= b[0] + 1e-6, "along the traces");
  assert.ok(clearance.at[1] <= a[1] + 1e-6 && clearance.at[1] >= c[1] - 1e-6, "between them");

  const clean = preview(pcb([trace([[1, 1], [6, 1]])], {}, {cols: 8, rows: 4}));
  assert.deepEqual(clean.problems.filter(problem => problem.level === "error"), []);
});

test("the preview of a project that isn't a PCB is nothing", () => {
  const perfboard = {...pcb(), board: {type: "perfboard", cols: 4, rows: 4}};
  assert.equal(projectFabPreview(perfboard, readFabrication), undefined);
});

// ---- The view's geometry ----

test("distance between two points: millimetres and mil", () => {
  const {mm, mil} = fabDistance([1, 1], [26.4, 1]);
  close(mm, 25.4, "mm");
  close(mil, 1000, "mil");
  close(fabDistance([0, 0], [3, 4]).mm, 5, "3-4-5");
  assert.deepEqual(fabDistance([2, 2], [2, 2]), {mm: 0, mil: 0});
});

test("the view: fitted round the layers (Y flipped for the SVG), zoomed about a point, within limits", () => {
  const bounds = fabBounds(preview(known()).layers);
  const fit = fitFabView(bounds);
  assert.ok(fit.x < bounds.left && fit.x + fit.width > bounds.right);
  assert.ok(fit.y < -bounds.top && fit.y + fit.height > -bounds.bottom, "the SVG's Y is the files' negated");
  assert.deepEqual(fitFabView(undefined), {x: -5, y: -5, width: 10, height: 10});

  const at = [fit.x + fit.width * 0.25, fit.y + fit.height * 0.75];
  const zoomed = zoomFabView(fit, fit, at, 0.5);
  close(zoomed.width, fit.width / 2, "half as wide");
  // The point under the pointer stays under it.
  close((at[0] - zoomed.x) / zoomed.width, 0.25, "x fraction");
  close((at[1] - zoomed.y) / zoomed.height, 0.75, "y fraction");
  assert.equal(zoomFabView(fit, fit, at, 1e-9).width, fit.width / 100, "no further in than a hundredth");
  assert.equal(zoomFabView(fit, fit, at, 1e9).width, fit.width * 12, "no further out than twelve times");
});

test("marks as SVG paths: Y negated, flashes in one path, strokes by width, clear marks in runs of their own", () => {
  const circle = {shape: "C", width: 1, height: 1};
  const runs = markRuns([
    {kind: "flash", at: [1, 2], aperture: circle, dark: true},
    {kind: "flash", at: [3, 2], aperture: {shape: "R", width: 2, height: 1}, dark: true},
    {kind: "stroke", points: [[0, 0], [4, 1]], aperture: {shape: "C", width: 0.2, height: 0.2}, dark: true},
    {kind: "stroke", points: [[0, 1], [4, 2]], aperture: {shape: "C", width: 0.5, height: 0.5}, dark: true},
    {kind: "stroke", points: [[0, 2], [4, 3]], aperture: {shape: "C", width: 0.2, height: 0.2}, dark: true},
    {kind: "region", contours: [[[0, 0], [1, 0], [1, 1]]], dark: true},
    {kind: "flash", at: [1, 2], aperture: {shape: "C", width: 0.25, height: 0.25}, dark: false},
    {kind: "flash", at: [2, 2], aperture: circle, dark: true},
  ]);
  assert.deepEqual(runs.map(run => run.dark), [true, false, true]);
  assert.ok(runs[0].fill.startsWith("M0.5 -2a0.5 0.5"), runs[0].fill);
  assert.ok(runs[0].fill.includes("M2 -2.5h2v1h-2z"), "the rectangle");
  assert.deepEqual(runs[0].strokes.map(stroke => [stroke.width, stroke.d]), [[0.2, "M0 0L4 -1M0 -2L4 -3"], [0.5, "M0 -1L4 -2"]]);
  assert.equal(runs[0].regions, "M0 0L1 0L1 -1Z");
  assert.ok(runs[1].fill.startsWith("M0.875 -2"));
});
