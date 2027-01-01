import type {IDot} from "../interfaces/dot.interface";
import type {IChange} from "../interfaces/change.interface";
import type {ILine} from "../interfaces/line.interface";
import {GridPos, gridToPx} from "../project-file/grid";
import type {ProjectFile} from "../project-file/project-file";
import type {AutorouteResult} from "../project-file/autoroute/autoroute";
import {clearsCuts, connectionsLost, withoutWiring} from "../project-file/autoroute/from-scratch";
import {AutorouteOptions, defaultAutorouteOptions, readAutorouteOptions} from "../project-file/autoroute/options";
import {couldGoAcross} from "../project-file/breadboard-modules";
import {AutorouteOutcome, AutorouteState} from "../state/AutorouteState";
import {BoardState} from "../state/BoardState";
import {DotState} from "../state/DotState";
import {HistoryState} from "../state/HistoryState";
import {LineState} from "../state/LineState";
import {ProjectState} from "../state/ProjectState";
import {RequirementsState} from "../state/RequirementsState";
import {SelectionState} from "../state/SelectionState";
import {ToolState} from "../state/ToolState";
import {reportUsage} from "./analytics";
import {askConfirm, tell} from "./ask-dialog";
import {buildDotIndex, dotPositionKey} from "./dot-lookup";
import {redrawCanvas} from "./draw-canvas";
import {notifyEditorChanged} from "./editor-events";
import {lineFromWire} from "./project/board-entries";
import {routeBatch} from "./route-change";
import {wireDotAt} from "./wire-grid";
import {boardSnapshot} from "./project/save-project";
import {undo} from "./project/undo-redo";
import AutorouteWorker from "./autoroute-worker?worker";
import {isReadOnly} from "./read-only";

// The autorouter in the editor: the Nets panel's Required connections wires every required net in
// one click (Autoroute), or one net (its row's Route), with the settings the Autoroute settings
// dialog keeps here. It routes a snapshot of the board in a worker (autoroute-worker.ts), so the
// page stays responsive and the run can be stopped, then adds the wires and cuts it found as one
// undoable step; if the board changed meanwhile it adds nothing. The router itself is pure, in
// project-file/autoroute/. New wires are as wide as the Wire section's width, and with one colour,
// its colour.

// What the worker is asked, and what it answers.
export interface AutorouteJob {
  project: ProjectFile;
  options: AutorouteOptions;
  nets?: string[];
  seed?: number;
}

export type AutorouteReply =
  | {type: "progress"; done: number}
  | {type: "result"; result: AutorouteResult}
  | {type: "error"; message: string};

const STORAGE_KEY = "autoroute_settings";
const PCB_STORAGE_KEY = "autoroute_settings_pcb";

/** The settings for the build that's open: a PCB's own, or the soldered and breadboard builds' shared ones. */
export const autorouteSettings = (): AutorouteOptions => BoardState.isPcb ? AutorouteState.pcbSettings : AutorouteState.settings;

export function restoreAutorouteSettings() {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored) AutorouteState.settings = readAutorouteOptions(JSON.parse(stored));
    const storedPcb = localStorage.getItem(PCB_STORAGE_KEY);
    if (storedPcb) AutorouteState.pcbSettings = readAutorouteOptions(JSON.parse(storedPcb), "pcb");
  } catch (e) {
    console.error("Failed to load the autoroute settings from localStorage", e);
  }
}

export function setAutorouteSettings(next: AutorouteOptions) {
  const pcb = BoardState.isPcb;
  const settings = readAutorouteOptions(next, pcb ? "pcb" : "perfboard");
  if (pcb) AutorouteState.pcbSettings = settings;
  else AutorouteState.settings = settings;
  try {
    localStorage.setItem(pcb ? PCB_STORAGE_KEY : STORAGE_KEY, JSON.stringify(settings));
  } catch (e) {
    console.error("Failed to save the autoroute settings to localStorage", e);
  }
  notifyEditorChanged();
}

export function resetAutorouteSettings() {
  setAutorouteSettings(defaultAutorouteOptions(BoardState.isPcb ? "pcb" : "perfboard"));
}

// The worker, kept between runs, and the run waiting on it.
let worker: Worker | undefined;
let waiting: {reject: (err: Error) => void} | undefined;

class Stopped extends Error {}

function routeInWorker(job: AutorouteJob, onProgress: (done: number) => void): Promise<AutorouteResult> {
  return new Promise((resolve, reject) => {
    const here = () => {
      // No worker to be had: routed here instead, the router loaded only then. Stopped meanwhile,
      // the promise has settled already, so what it finds is dropped.
      waiting = {reject};
      import("../project-file/autoroute/autoroute").then(({autoroute}) => {
        resolve(autoroute(job.project, job.options, {nets: job.nets, seed: job.seed, onProgress}));
      }).catch((err: unknown) => reject(err instanceof Error ? err : new Error(String(err))));
    };
    let current: Worker;
    try {
      current = worker ??= new AutorouteWorker({name: "autoroute"});
    } catch (err) {
      console.error("No worker for the autorouter, so it runs on the page", err);
      here();
      return;
    }
    waiting = {reject};
    current.onmessage = (event: MessageEvent<AutorouteReply>) => {
      const reply = event.data;
      if (reply.type === "progress") {
        onProgress(reply.done);
        return;
      }
      waiting = undefined;
      if (reply.type === "result") resolve(reply.result);
      else reject(new Error(reply.message));
    };
    current.onerror = event => {
      // The worker didn't load or broke: the run goes on here instead.
      console.error("The autorouter's worker failed", event.message);
      event.preventDefault();
      current.terminate();
      if (worker === current) worker = undefined;
      waiting = undefined;
      here();
    };
    current.postMessage(job);
  });
}

// Stops the run in progress; nothing is added.
export function stopAutoroute() {
  if (!AutorouteState.running) return;
  worker?.terminate();
  worker = undefined;
  waiting?.reject(new Stopped());
  waiting = undefined;
}

// The board as far as routing it goes, to tell whether it changed while the router worked.
function boardKey(project: ProjectFile): string {
  const {board, wires, placedIcs, placedStandardComponents, placedAdvancedComponents, requirements} = project;
  return JSON.stringify([board, wires, placedIcs, placedStandardComponents, placedAdvancedComponents, requirements]);
}

// Whether Autoroute wires only what's missing, or takes every wire off first and routes all the
// connections again (the choice beside it).
export function setAutorouteFromScratch(on: boolean) {
  AutorouteState.fromScratch = on;
  notifyEditorChanged();
}

// Routes the required nets `netIds` (all of them when absent) that the board doesn't wire yet, or
// with `fromScratch` takes every wire off first and routes every required net again.
export async function routeRequiredNets(netIds?: string[], fromScratch = false) {
  if (isReadOnly() || AutorouteState.running) return;
  if (!RequirementsState.current?.nets.length) {
    await tell("Nothing to route", "The autorouter wires the board's required connections. List them first in the Nets panel's Required connections: add a net by clicking its pins, or use the board's wiring as it is.");
    return;
  }
  // From scratch is for every net: one net is routed around what's there.
  const scratch = fromScratch && !netIds;
  const project = boardSnapshot();
  const before = boardKey(project);
  const openProject = ProjectState.current;
  const settings = autorouteSettings();
  const options: AutorouteOptions = {
    ...settings,
    color: ToolState.activeWireColor || settings.color,
    width: ToolState.selectedWireWidth || settings.width,
  };
  const clearCuts = scratch && clearsCuts(project, settings);
  const routed = scratch ? withoutWiring(project, settings) : project;
  if (scratch) {
    const lost = connectionsLost(project, routed).length;
    if (lost && !await askConfirm("Route all from scratch?",
      `The board's wiring also connects ${lost === 1 ? "a pin" : `${lost} pins`} that no required net lists. Taking every wire off to route the required nets again leaves ${lost === 1 ? "it" : "them"} unconnected. Undo puts the board back as it is now.`,
      "Remove and route", true)) return;
    if (isReadOnly()) return;
  }
  AutorouteState.running = {...(netIds ? {nets: netIds} : {}), ...(scratch ? {fromScratch: true} : {}), progress: 0};
  AutorouteState.last = undefined;
  notifyEditorChanged();

  let result: AutorouteResult | undefined;
  try {
    result = await routeInWorker({project: routed, options, ...(netIds ? {nets: netIds} : {})}, done => {
      if (!AutorouteState.running) return;
      AutorouteState.running = {...AutorouteState.running, progress: done};
      notifyEditorChanged();
    });
  } catch (err) {
    if (!(err instanceof Stopped)) {
      console.error("The autorouter failed", err);
      void tell("The autorouter failed", "Something went wrong while routing, so nothing was added. The board is as it was.");
    }
  } finally {
    AutorouteState.running = undefined;
  }
  // Another project opened meanwhile, or this one locked: nothing of the run goes on it.
  if (!result || isReadOnly() || ProjectState.current?.id !== openProject?.id) {
    notifyEditorChanged();
    return;
  }
  const outcome: AutorouteOutcome = {
    ...(netIds ? {nets: netIds} : {}), ...(scratch ? {fromScratch: true} : {}), stats: result.stats, reports: result.nets,
    over: result.over, couldGoAcross: couldGoAcross(project, result.over),
  };
  if (boardKey(boardSnapshot()) !== before) {
    AutorouteState.last = {...outcome, stale: true};
    notifyEditorChanged();
    return;
  }
  const {change, removed} = addToBoard(result, scratch ? {clearCuts} : undefined);
  AutorouteState.last = {...outcome, ...(change ? {change} : {}), ...(removed ? {removed} : {})};
  const asked = result.stats.connections, made = result.stats.made;
  reportUsage({
    name: "autoroute",
    route_scope: netIds ? "net" : scratch ? "scratch" : "all",
    route_result: made >= asked ? "done" : made > 0 ? "partial" : "none",
    route_wires: BoardState.isStripboard || BoardState.isBreadboard ? "strips" : settings.wires,
  });
  redrawCanvas();
}

// Adds the router's wires, a PCB's vias and a stripboard's cuts to the board, as one undoable step. From
// scratch, the board's wires (and with `clearCuts` its cuts the router didn't make again) come off in that
// same step, and a PCB's vias are the router's.
function addToBoard(result: AutorouteResult, scratch?: {clearCuts: boolean}): {change?: IChange; removed?: AutorouteOutcome["removed"]} {
  const dots = buildDotIndex();
  const dotAt = ([col, row]: GridPos): IDot | undefined => dots.get(dotPositionKey(gridToPx(col), gridToPx(row)));
  const added: ILine[] = [];
  for (const wire of result.wires) {
    // A trace may end or bend between holes: wireDotAt() finds the dots round such a place.
    if (![wire.from, wire.to, ...(wire.via ?? [])].every(at => wireDotAt(at, dotAt))) continue;
    added.push(lineFromWire(wire, at => dotAt(at) as IDot));
  }
  const more: IChange[] = [];
  let removedCuts = 0;
  const gone = scratch ? [...LineState.lines] : [];
  if (gone.length) {
    LineState.lines.splice(0, LineState.lines.length, ...added);
    for (const line of gone) if (SelectionState.hasLine(line)) SelectionState.forget({line});
  } else {
    LineState.lines.push(...added);
  }
  if (BoardState.isStripboard) {
    const wanted = new Set(result.cuts.map(at => dotAt(at)));
    if (scratch?.clearCuts) {
      // Every cut counts as taken off, as the router started without them; those it made again
      // just stay.
      for (const dot of DotState.dots) {
        if (!dot.cut || dot.offBoard) continue;
        removedCuts++;
        if (wanted.has(dot)) continue;
        dot.cut = false;
        more.push({type: "set", kind: "cut", dot, cut: false});
      }
    }
    for (const dot of wanted) {
      if (!dot || dot.cut || dot.offBoard) continue;
      dot.cut = true;
      more.push({type: "set", kind: "cut", dot, cut: true});
    }
  }
  const removedVias = scratch ? BoardState.setup.pcb?.vias.length : undefined;
  const removed = scratch ? {wires: gone.length, cuts: removedCuts, ...(removedVias ? {vias: removedVias} : {})} : undefined;
  const change = routeBatch({added, gone, vias: result.vias, fromScratch: !!scratch, setup: BoardState.setup, more});
  if (!change) return {removed};
  // The vias are put in the board's setup, as changePcbSetup() does for one the user makes.
  for (const item of change.kind === "batch" ? change.changes : []) {
    if (item.kind === "board") BoardState.setup = item.to;
  }
  HistoryState.record(change);
  return {change, removed};
}

// What the last run did, to show: none while its wires are undone (they come back with Redo).
export function shownAutorouteOutcome(): AutorouteOutcome | undefined {
  const last = AutorouteState.last;
  if (!last?.change) return last;
  const index = HistoryState.changes.indexOf(last.change);
  return index >= 0 && index <= HistoryState.changeIndex ? last : undefined;
}

// Whether the last run's wires can still be taken back with one Undo: nothing changed after them.
export function canUndoAutoroute(): boolean {
  const change = AutorouteState.last?.change;
  return !isReadOnly() && !!change && HistoryState.changes[HistoryState.changeIndex] === change;
}

export function undoAutoroute() {
  if (!canUndoAutoroute()) return;
  undo();
  AutorouteState.last = undefined;
  notifyEditorChanged();
}

// Routes again with the settings as they are now: the last run's wires are taken back first while
// one Undo still takes them (nothing changed after them), then the same nets are routed, from
// scratch again if it was. With no run to repeat, as the choice beside Autoroute says.
export async function routeAgain() {
  if (isReadOnly() || AutorouteState.running) return;
  const last = AutorouteState.last;
  if (canUndoAutoroute()) undo();
  await routeRequiredNets(last?.nets, last ? !!last.fromScratch : AutorouteState.fromScratch);
}

export function dismissAutorouteResult() {
  AutorouteState.last = undefined;
  notifyEditorChanged();
}
