import {readFileSync} from "node:fs";

// Boards for the PCB router's and placer's tests, made in the test from the examples and from a few
// placed parts, so nothing waits on an example PCB file. `load` is a test file's vite module loader.
export async function pcbFixtures(load) {
  const {readProjectFile} = await load("read-project-file");
  const {layoutProject, withLayout} = await load("layouts");
  const {emptyPcb} = await load("layout-list");
  const {pcbBoard} = await load("pcb/pcb-board");
  const {partPins} = await load("pin-positions");

  const readExample = name => readProjectFile(JSON.parse(readFileSync(new URL(`../examples/${name}`, import.meta.url), "utf8"))).project;

  // The 555 blinker's circuit on a PCB of the perfboard's size, parts where they are on the perfboard and
  // nothing wired (the helper that turns an example into a PCB project: the project's `pcb` layout, then
  // as a project file of its own).
  function blinkerPcb(setup = {}) {
    const base = readExample("perfboard-555-blinker.json");
    const {placedIcs, placedStandardComponents, placedAdvancedComponents} = base;
    const layout = {...emptyPcb({cols: base.board.cols, rows: base.board.rows, ...setup}), placedIcs, placedStandardComponents, placedAdvancedComponents};
    return layoutProject(withLayout(base, "pcb", layout), "pcb");
  }

  // A PCB of the given parts and nets (["R1.1", "R2.1"]): pins named by no net are required unused, so a routed
  // board can match its requirements.
  function smallPcb({cols, rows, ics = [], resistors = [], headers = [], nets, traces = [], ...setup}) {
    const placedIcs = ics.map(([ref, at]) => ({
      ref, instanceId: ref.toLowerCase(), name: "DIP-8", category: "ics.custom", at, widthPin: 4, heightPin: 4, rotation: 0, pinDescription: {},
    }));
    const placedStandardComponents = resistors.map(([ref, from, to, definitionId = "resistor"]) => ({ref, instanceId: ref.toLowerCase(), definitionId, from, to, value: "1k"}));
    const placedAdvancedComponents = headers.map(([ref, at]) => ({ref, instanceId: ref.toLowerCase(), definitionId: "header-pins", at, rotation: 0, rows: 1, cols: 1}));
    const project = {
      version: 22, board: pcbBoard({cols, rows, ...setup}), pads: [], wires: traces, placedIcs, placedStandardComponents, placedAdvancedComponents, customIcs: [],
    };
    const parts = partPins(project);
    const id = ref => ref.toLowerCase();
    const named = new Set(nets.flat());
    return {
      ...project,
      requirements: {
        validate: true,
        components: parts.map(part => ({id: id(part.ref), ref: part.ref, name: part.part, pins: part.pins.map(({pin}) => ({pin}))})),
        nets: nets.map((pins, i) => ({id: `net-${i + 1}`, pins: pins.map(pin => ({componentId: id(pin.split(".")[0]), pin: Number(pin.split(".")[1])}))})),
        unused: parts.flatMap(part => part.pins.filter(({pin}) => !named.has(`${part.ref}.${pin}`)).map(({pin}) => ({componentId: id(part.ref), pin}))),
      },
    };
  }

  // A trace along places, on a side, as the router writes one.
  const trace = (from, to, side = "bottom", via, widthMm = 0.4064) => ({from, to, ...(via ? {via} : {}), kind: "trace", widthMm, ...(side === "bottom" ? {side} : {})});

  return {readExample, blinkerPcb, smallPcb, trace};
}
