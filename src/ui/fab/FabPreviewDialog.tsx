import {type KeyboardEvent, useEffect, useMemo, useRef, useState} from "react";
import type {FabIssue, FabPoint, FabPreviewLayer} from "../../board-render";
import {fabDistance, type Face, visibleFabLayers} from "../../features/fab/preview-geometry";
import {watchProjectPreview} from "../../features/fab/live-preview";
import {type FabricationReader, type FabProblem, type ProjectFabPreview} from "../../features/fab/project-preview";
import {selectFabHit} from "../../features/fab/select-hit";
import {importFabricationFiles} from "../../features/fab/unzip";
import {milToMm} from "../../project-file/pcb/rules";
import {SegmentedControl} from "../components/SegmentedControl";
import {FabBoardView} from "./FabBoardView";
import {FabIssueList} from "./FabIssueList";
import {FabLayerList} from "./FabLayerList";
import {FabProblemList} from "./FabProblemList";
import "./fab-preview.css";

// File › Fabrication Preview: the Gerber and Excellon files of the open PCB as a board house would see them, or
// any such files opened from disk (a ZIP, or the loose files), to check them before they're sent. It's docked
// beside the board and modeless, so the board stays editable: while it shows the PCB's own files they are made
// again after each change, and a click on copper or silkscreen selects that trace, pad or part in the editor.
// Files from disk are read-only. Either way what the reader didn't understand is listed below, never hidden.

const FACES: {value: Face; label: string}[] = [
  {value: "both", label: "Both"},
  {value: "top", label: "Top"},
  {value: "bottom", label: "Bottom"},
];

interface Imported {
  id: number;
  name: string;
  layers: FabPreviewLayer[];
  issues: FabIssue[];
}

const mm = (value: number) => value.toFixed(3);

// A point in the files' own frame: millimetres from the board's bottom-left corner, in mil too.
const where = ([x, y]: FabPoint) => `x ${mm(x)} mm, y ${mm(y)} mm (${(x / milToMm(1)).toFixed(1)}, ${(y / milToMm(1)).toFixed(1)} mil)`;

function measureText([a, b]: FabPoint[]): string {
  const {mm: length, mil} = fabDistance(a, b);
  return `${mm(length)} mm · ${mil.toFixed(1)} mil (Δx ${mm(Math.abs(b[0] - a[0]))} mm, Δy ${mm(Math.abs(b[1] - a[1]))} mm)`;
}

export function FabPreviewDialog({onClose, read}: {onClose: () => void; read: FabricationReader}) {
  const [live, setLive] = useState<ProjectFabPreview>();
  const [imported, setImported] = useState<Imported>();
  const [face, setFace] = useState<Face>("both");
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const [measuring, setMeasuring] = useState(false);
  const [measure, setMeasure] = useState<FabPoint[]>([]);
  const [status, setStatus] = useState<string>();
  const [hover, setHover] = useState<FabPoint>();
  const [picked, setPicked] = useState<{problem: FabProblem; key: number}>();
  const [opening, setOpening] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const counter = useRef(0);
  const seen = useRef(new Set<string>());

  useEffect(() => watchProjectPreview(read, setLive), [read]);

  const shown = imported ?? live;
  const layers = useMemo(() => shown?.layers ?? [], [shown]);
  const visible = useMemo(() => visibleFabLayers(layers, face, hidden), [layers, face, hidden]);
  const problems = useMemo(
    () => imported ? [] : (live?.problems ?? []).filter(problem => face === "both" || problem.side === "both" || problem.side === face),
    [imported, live, face],
  );
  const issues = imported?.issues ?? live?.issues ?? [];
  const warnings = imported ? [] : live?.warnings ?? [];

  // Solder mask layers are openings in the mask, which look like nothing much drawn alone: they start switched off,
  // as does any layer the user switched off before, when the same file comes back.
  const names = layers.map(layer => layer.name).join("\n");
  useEffect(() => {
    const fresh = layers.filter(layer => !seen.current.has(layer.name));
    if (!fresh.length) return;
    for (const layer of fresh) seen.current.add(layer.name);
    setHidden(before => new Set([...before, ...fresh.filter(layer => layer.kind === "mask").map(layer => layer.name)]));
    // `layers` changes with every live update; only new names matter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [names]);

  const showSource = (next: Imported | undefined) => {
    seen.current.clear();
    setHidden(new Set());
    setMeasure([]);
    setStatus(undefined);
    setPicked(undefined);
    setImported(next);
  };

  async function open(list: FileList | null) {
    const chosen = [...(list ?? [])];
    if (!chosen.length) return;
    setOpening(true);
    try {
      const files = await importFabricationFiles(chosen);
      const preview = read(files.files);
      showSource({
        id: ++counter.current,
        name: chosen.length === 1 ? chosen[0].name : `${chosen.length} files`,
        layers: preview.layers,
        issues: [...files.issues, ...preview.issues],
      });
    } finally {
      setOpening(false);
    }
  }

  const onClick = (at: FabPoint, reach: number) => {
    if (measuring) {
      setMeasure(before => before.length === 1 ? [before[0], at] : [at]);
      return;
    }
    if (imported || !live) return;
    const hit = live.hit(at, visible, reach);
    setStatus(hit ? selectFabHit(hit) ?? "That isn't on the board any more." : "Nothing there.");
  };

  const onKeyDown = (e: KeyboardEvent) => {
    // Typing here is the preview's, never the board's shortcuts'.
    e.stopPropagation();
    if (e.key === "Escape") onClose();
  };

  const toggleLayer = (name: string) => setHidden(before => {
    const next = new Set(before);
    if (!next.delete(name)) next.add(name);
    return next;
  });

  return (
    <aside id="fabPreview" className="fab-dock" aria-label="Fabrication Preview" onKeyDown={onKeyDown}>
      <div className="fab-header">
        <span className="fab-title">Fabrication Preview</span>
        <button type="button" className="close-btn" aria-label="Close" onClick={onClose}>&times;</button>
      </div>

      <div className="fab-source">
        <p className="fab-note">
          {imported
            ? <><strong>{imported.name}</strong>, opened from disk and read-only.</>
            : live
              ? <>Your PCB, as the files a board house takes would draw it. Click copper or silkscreen to select it on the board.{!live.plated && " Its holes aren't plated."}</>
              : "This project has no PCB. Open Gerber and Excellon files, or a ZIP of them, to look them over."}
        </p>
        <div className="fab-actions">
          <input ref={picker} type="file" multiple hidden id="fabFileInput" onChange={e => {
            void open(e.target.files);
            e.target.value = "";
          }}/>
          <button type="button" className="btn" id="fabOpenBtn" disabled={opening} onClick={() => picker.current?.click()}>Open files or ZIP…</button>
          {imported && live && <button type="button" className="btn" onClick={() => showSource(undefined)}>Back to your PCB</button>}
        </div>
      </div>

      {shown && layers.length > 0 ? (
        <>
          <div className="fab-toolbar">
            <SegmentedControl id="fabFaceSwitch" options={FACES} value={face} onChange={setFace}/>
            <button type="button" className={measuring ? "btn active-mode" : "btn"} aria-pressed={measuring} id="fabMeasureBtn"
              title="Click two points to measure the distance between them" onClick={() => {
                setMeasuring(on => !on);
                setMeasure([]);
              }}>Measure</button>
          </div>
          <FabBoardView layers={visible} all={layers} fitKey={imported ? `files${imported.id}` : "project"} problems={problems}
            focus={picked && {at: picked.problem.at, key: picked.key}} measure={measure} onClick={onClick} onHover={setHover}/>
          <p className="fab-readout" id="fabReadout" aria-live="polite">
            {measuring && measure.length === 2 ? <strong>{measureText(measure)}</strong>
              : measuring ? (measure.length ? "Click the second point." : "Click the first point.")
                : status ?? (hover ? where(hover) : "Measurements are from the board's bottom-left corner.")}
          </p>
          <FabLayerList layers={layers} hidden={hidden} face={face} onToggle={toggleLayer}/>
          {!imported && live && (
            <>
              <h3 className="fab-heading">Checks</h3>
              <FabProblemList problems={problems} picked={picked?.problem} onPick={problem => setPicked(before => ({problem, key: (before?.key ?? 0) + 1}))}/>
            </>
          )}
        </>
      ) : shown ? (
        <p className="fab-note" id="fabEmpty">Nothing in these files could be drawn.</p>
      ) : null}
      <FabIssueList issues={issues} warnings={warnings}/>
    </aside>
  );
}
