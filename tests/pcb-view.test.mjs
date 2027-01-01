import assert from "node:assert/strict";
import {after, test} from "node:test";
import {createServer} from "vite";

const vite = await createServer({configFile: false, server: {middlewareMode: true, hmr: false, watch: {ignored: "**/*"}}, optimizeDeps: {disabled: true}});
after(() => vite.close());
const load = name => vite.ssrLoadModule(`/${name}.ts`);
const {pcbBoard} = await load("src/project-file/pcb/pcb-board");
const {boardSizeMm} = await load("src/project-file/board-size");
const {BoardPicture, initialPictureView, pictureLayout, pictureSvg} = await load("src/view-page/board-picture");
const {projectDocument, pdfSections} = await load("src/features/project/project-document");
const {PAPERS} = await load("src/features/project/print-style");
const {wireList} = await load("src/project-file/wire-list");
const {layoutProject} = await load("src/project-file/layouts");
const {cuttingGuide} = await load("src/features/project/print-cutting-guide");

const trace = (from, to, extra = {}) => ({kind: "trace", widthMm: 0.4064, from, to, ...extra});
const resistor = (ref, from, to) => ({ref, definitionId: "resistor", from, to});
const perfboard = () => ({
  version: 22, board: {type: "perfboard", cols: 16, rows: 10}, pads: [], wires: [],
  placedIcs: [], placedStandardComponents: [], placedAdvancedComponents: [], customIcs: [],
});
// A perfboard's project with an etched PCB beside it: two resistors, a link, a bottom trace and a top one through a via.
const withPcb = (board = {}) => ({
  ...perfboard(),
  pcb: {
    board: pcbBoard({cols: 16, rows: 10, vias: [[8, 4]], ...board}), pads: [],
    wires: [trace([3, 3], [8, 4], {side: "bottom"}), trace([8, 4], [8, 7])],
    placedIcs: [], placedAdvancedComponents: [],
    placedStandardComponents: [resistor("R1", [3, 3], [6, 3]), resistor("R2", [8, 7], [12, 7])],
  },
});
const plain = perfboard();
const icons = () => undefined;
const pdf = (project, sections, extra = {}) => projectDocument({project, layout: "pcb", name: "Test", sections, paper: "a4", iconFor: () => undefined, ...extra}, icons);

test("the view page offers the PCB's pictures only for a project that has one", () => {
  assert.deepEqual(new BoardPicture(plain, icons).views, ["top", "circuit", "bottom"]);
  assert.deepEqual(new BoardPicture(withPcb(), icons).views, ["top", "circuit", "bottom", "pcb", "pcb-circuit", "pcb-bottom"]);
  assert.equal(pictureLayout("pcb-circuit"), "pcb");
  assert.equal(pictureLayout("pcb-bottom"), "pcb");
  assert.equal(pictureLayout("bottom"), "board");
  // A project whose only populated build is the PCB opens on it, one with a populated board on the board.
  assert.equal(initialPictureView(withPcb()), "pcb");
  const both = withPcb();
  both.placedStandardComponents = [resistor("R9", [2, 2], [5, 2])];
  assert.equal(initialPictureView(both), "top");
  assert.equal(initialPictureView(plain), "top");
});

test("each PCB picture is the PCB and not the board: its copper is drawn, each face and the circuit view on their own", () => {
  const project = withPcb();
  const board = pictureSvg(project, icons, "top");
  const top = pictureSvg(project, icons, "pcb");
  const below = pictureSvg(project, icons, "pcb-bottom");
  const circuit = pictureSvg(project, icons, "pcb-circuit");
  assert.notEqual(top, board);
  assert.notEqual(below, top);
  assert.notEqual(circuit, top);
  // Lit holes and wires are the PCB's own: the picture changes with them.
  const lit = pictureSvg(project, icons, "pcb", undefined, {key: "r1", ref: "R1", holes: [[3, 3]], wires: []});
  assert.notEqual(lit, top);
});

test("the PDF's Etch pattern is a section of the PCB layout only, offered whether or not it has copper", () => {
  const project = withPcb();
  assert.ok(pdfSections(project, "pcb").some(section => section.id === "etch"));
  assert.ok(!pdfSections(project, "board").some(section => section.id === "etch"));
  assert.ok(!pdfSections(project, "breadboard").some(section => section.id === "etch"));
  // The board's soldered sections come with the PCB's too, and a PCB has a build order.
  const ids = pdfSections(project, "pcb").map(section => section.id);
  for (const id of ["board", "build", "true-size"]) assert.ok(ids.includes(id), id);
  assert.ok(!projectDocument({project, layout: "board", name: "Test", sections: ["etch"], paper: "a4", iconFor: () => undefined}, icons).includes('class="etch-sheet"'));
});

test("an etch page per copper side is a zero-margin page of the paper's size, its drawing the paper's size in mm", () => {
  const project = withPcb();
  const html = pdf(project, ["etch"]);
  const {width, height} = PAPERS.a4;
  const pages = [...html.matchAll(/<section class="etch-sheet" style="page: (etch\d+); width: ([\d.]+)mm; height: ([\d.]+)mm"><svg[^>]* width="([\d.]+)mm" height="([\d.]+)mm"/g)];
  assert.equal(pages.length, 2, "the bottom and the top");
  for (const [, name, pageWidth, pageHeight, svgWidth, svgHeight] of pages) {
    assert.equal(name, "etch0");
    assert.equal(Number(pageWidth), Number(svgWidth));
    assert.equal(Number(pageHeight), Number(svgHeight));
    assert.ok([[width, height], [height, width]].some(([w, h]) => Number(pageWidth) === w && Number(pageHeight) === h), "the paper, turned or not");
  }
  const rule = /@page etch0 \{ size: ([\d.]+)mm ([\d.]+)mm; margin: 0; \}/.exec(html);
  assert.ok(rule, "a named page with no margin");
  assert.equal(Number(rule[1]), Number(pages[0][2]));
  assert.equal(Number(rule[2]), Number(pages[0][3]));
  // The mask is the whole of the document's 1:1 pages: no footer, as it would be a page of its own.
  assert.ok(!html.includes("<footer>"));
  // A one-layer board has copper on its bottom side only.
  const oneSided = pdf(withPcb({layers: 1, vias: []}), ["etch"]);
  assert.equal([...oneSided.matchAll(/class="etch-sheet"/g)].length, 1);
});

test("a printer that shrinks the page gets the mask drawn bigger, on a page that is still the paper's size", () => {
  const project = withPcb();
  const drawing = html => /<svg[^>]* width="([\d.]+)mm" height="([\d.]+)mm" viewBox="0 0 ([\d.]+) ([\d.]+)"/.exec(html).slice(1).map(Number);
  const [paperWidth, , wide] = drawing(pdf(project, ["etch"]));
  const [scaledWidth, , scaledWide] = drawing(pdf(project, ["etch"], {scale: 1.02}));
  assert.equal(scaledWidth, paperWidth);
  assert.ok(Math.abs(scaledWide - wide / 1.02) < 0.01, "the drawing is the paper over the scale");
});

test("a board too big for the paper isn't printed, and the page says so", () => {
  const huge = withPcb({cols: 120, rows: 100, vias: []});
  const html = pdf(huge, ["etch"]);
  assert.ok(!html.includes('class="etch-sheet"'));
  assert.match(html, /doesn't fit on A4 paper/);
});

test("the true-size pages of a PCB are its size in mm, drawn bigger by what the bar measured", () => {
  const project = withPcb();
  const {width, height} = boardSizeMm(layoutProject(project, "pcb").board);
  const pages = html => [...html.matchAll(/class="true-size" style="--width: ([\d.]+)mm; --height: ([\d.]+)mm"/g)].map(([, w, h]) => [Number(w), Number(h)]);
  const exact = pages(pdf(project, ["true-size"]));
  assert.equal(exact.length, 2);
  for (const [w, h] of exact) assert.ok(Math.abs(w - width) < 0.001 && Math.abs(h - height) < 0.001);
  const bigger = pages(pdf(project, ["true-size"], {scale: 1.05}));
  assert.ok(Math.abs(bigger[0][0] - width * 1.05) < 0.002);
});

test("an unplated PCB's vias are a section of bare wire pieces 4 mm long, a plated one's or a one-layer one's are none", () => {
  const unplated = withPcb();
  const section = pdfSections(unplated, "pcb").find(item => item.id === "bare-wire");
  assert.equal(section.label, "Wire pieces for vias");
  // Traces aren't wires to cut: the links and solder paths are, and there's none.
  assert.ok(!pdfSections(unplated, "pcb").some(item => item.id === "cutting-guide"));
  const html = pdf(unplated, ["bare-wire", "wires"]);
  assert.match(html, /Wire pieces for vias/);
  assert.match(html, /<b>1×<\/b> Bare wire pieces/);
  assert.match(html, /Through a via/);
  assert.match(html, /<strong>4 mm<\/strong>/, "the board's thickness and what each end takes");
  assert.match(html, /Via (?:E5|D5|E4|D4|[A-J]\d+)/);
  assert.ok(!pdfSections(withPcb({plated: true}), "pcb").some(item => item.id === "bare-wire"));
  assert.ok(!pdfSections(withPcb({layers: 1, vias: []}), "pcb").some(item => item.id === "bare-wire"));
  // The cutting guide alone puts the vias apart from bare wire along a solder path.
  const rows = wireList(layoutProject(unplated, "pcb"));
  const guide = cuttingGuide([...rows, {...rows[0], via: undefined, index: 5, length: {...rows[0].length, via: undefined}}], 180, "<h2>Bare</h2>");
  assert.equal([...guide.matchAll(/class="cut-label"/g)].length, 2);
});

test("the PCB's build steps are in the PDF with the etch, each via and the drilling, drawn on the whole design", () => {
  const html = pdf(withPcb(), ["build"]);
  assert.match(html, /<h3><span class="num">1<\/span>[^<]*[Ee]tch/);
  assert.match(html, /Via /);
  assert.match(html, /R1/);
});
