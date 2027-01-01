import {BoardState} from "../state/BoardState";
import {HistoryState} from "../state/HistoryState";
import {LineState} from "../state/LineState";
import {SelectionState} from "../state/SelectionState";
import {ToolState} from "../state/ToolState";
import type {ILine} from "../interfaces/line.interface";
import type {IChange} from "../interfaces/change.interface";
import type {WireSide} from "../project-file/project-file";
import type {PcbRules} from "../project-file/pcb/rules";
import {refusedRule} from "../project-file/pcb/pcb-setup";
import {setActiveTool} from "./active-tool";
import {askConfirm} from "./ask-dialog";
import {redrawCanvas} from "./draw-canvas";
import {changePcbSetup} from "./pcb-change";
import {isReadOnly} from "./read-only";

// The open PCB's settings, as the PCB section and the tools change them: its sides, its design rules and
// whether its holes are plated (each one undoable step, pcb-change.ts), the copper side and width new traces
// get, and a selected trace's own side and width. What a change does to the file is
// project-file/pcb/pcb-setup.ts's.

const isTopTrace = (line: ILine) => line.kind === "trace" && line.side !== "bottom";

// One or two copper sides. One side has no top copper, so going to it takes the top traces and the vias
// off, after asking; one step, so Undo brings them back.
export async function setPcbLayers(layers: 1 | 2): Promise<boolean> {
  const pcb = BoardState.setup.pcb;
  if (!pcb || pcb.layers === layers) return true;
  if (isReadOnly()) return false;
  const top = layers === 1 ? LineState.lines.reduce((count, line) => count + Number(isTopTrace(line)), 0) : 0;
  const vias = layers === 1 ? pcb.vias.length : 0;
  if (top || vias) {
    const what = [top ? `${top} top trace${top === 1 ? "" : "s"}` : "", vias ? `${vias} via${vias === 1 ? "" : "s"}` : ""].filter(Boolean).join(" and ");
    if (!await askConfirm("Make the board single-sided?", `A single-sided board has copper on the bottom only, so this removes ${what}. Undo restores them.`, "Make single-sided", true)) return false;
    if (isReadOnly()) return false;
  }
  const changes: IChange[] = [];
  if (top) {
    const before = [...LineState.lines];
    const after = before.filter(line => !isTopTrace(line));
    // Undo must restore the top traces between the lines that stayed, in their original order.
    changes.push({type: "replace", kind: "line", removed: before, added: after});
    LineState.lines.splice(0, before.length, ...after);
    const selected = SelectionState.lines;
    if (selected.some(isTopTrace)) SelectionState.select(SelectionState.parts, selected.filter(line => !isTopTrace(line)));
  }
  changePcbSetup({layers}, changes);
  redrawCanvas();
  return true;
}

// One design rule, in mm. False when the reader wouldn't keep it as it is (a trace or clearance under 8 mil, a
// drill as wide as its pad), so a field shows the old value again.
export function setPcbRule(name: keyof PcbRules, mm: number): boolean {
  const pcb = BoardState.setup.pcb;
  if (isReadOnly() || !pcb || refusedRule(pcb.rules, {[name]: mm})) return false;
  if (changePcbSetup({rules: {[name]: mm}})) redrawCanvas();
  return true;
}

// Plated through-holes (a board house's), or bare holes to solder both sides at (a home etch).
export function setPcbPlated(plated: boolean) {
  if (changePcbSetup({plated})) redrawCanvas();
}

// Arms the Via tool (a board of two sides), or drops it back to Select when it's armed already.
export function toggleViaTool() {
  setActiveTool(ToolState.active.kind === "via" ? {kind: "select"} : {kind: "via"});
}

// The copper side the trace tool draws on, and whether it draws the signal width or the narrow one.
export function setTraceSide(side: WireSide) {
  ToolState.traceSide = side;
  redrawCanvas();
}

export function toggleTraceSide() {
  if (BoardState.setup.pcb?.layers === 2) setTraceSide(ToolState.traceSide === "top" ? "bottom" : "top");
}

export function setTraceWidthChoice(width: typeof ToolState.traceWidth) {
  ToolState.traceWidth = width;
  redrawCanvas();
}

// Replaces the selected trace by a changed copy, in its place in the drawing order: one undoable step.
function changeSelectedTrace(change: Partial<ILine>) {
  const line = SelectionState.line;
  if (isReadOnly() || !line || line.kind !== "trace") return;
  const changed: ILine = {...line, ...change};
  if (changed.side === "top") delete changed.side;
  LineState.lines[LineState.lines.indexOf(line)] = changed;
  HistoryState.record({type: "replace", kind: "line", removed: [line], added: [changed]});
  SelectionState.current = {kind: "line", line: changed};
  redrawCanvas();
}

// The selected trace on the other copper side (a board of two sides only).
export function moveSelectedTraceToSide(side: WireSide) {
  if (BoardState.setup.pcb?.layers !== 2 || (SelectionState.line?.side === "bottom") === (side === "bottom")) return;
  changeSelectedTrace({side});
}

// The selected trace at the narrow width, to run between two pads, or back at the signal width.
export function setSelectedTraceNarrow(narrow: boolean) {
  const rules = BoardState.setup.pcb?.rules;
  if (rules) changeSelectedTrace({widthMm: narrow ? rules.narrowTrace : rules.trace});
}
