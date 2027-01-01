import {BoardState} from "../../state/BoardState";
import {ToolState} from "../../state/ToolState";
import {setPcbLayers, setPcbPlated, setPcbRule, setTraceSide, setTraceWidthChoice} from "../../features/pcb";
import {openHoleName} from "../../features/hole-names";
import {boardSize} from "../../features/project/resize-grid";
import {boardSizeMm} from "../../project-file/board-size";
import {milToMm, mmToMil, MIN_CLEARANCE_MM, MIN_TRACE_MM, PcbRules} from "../../project-file/pcb/rules";
import {Icon} from "../components/Icon";
import {NumberField} from "../components/NumberField";
import {SegmentedControl} from "../components/SegmentedControl";
import {useEditor} from "../hooks/use-editor";
import {cx} from "../lib/class-names";
import {openDialog} from "../dialogs/dialog-store";
import {OffBoardSpace} from "../sidebar/BoardSection";
import {BoardSizeFields} from "../sidebar/BoardSizeFields";
import {SidebarSection} from "../sidebar/SidebarSection";
import "./pcb.css";

// The PCB section, in the Board section's place while the PCB is open: one copper side or two, the side
// and width new traces get, the board's size, its design rules in mil (a home etch's least is 8 mil, so a
// field refuses less), whether its holes are plated through, and room round it for parts off it. All of it
// changes in one undoable step (src/features/pcb.ts, and resize-grid.ts for the size).

const SIDES: {value: "1" | "2"; label: string}[] = [
  {value: "1", label: "One side"},
  {value: "2", label: "Two sides"},
];

const COPPER: {value: "top" | "bottom"; label: string}[] = [
  {value: "bottom", label: "Bottom"},
  {value: "top", label: "Top"},
];

// A rule as a field: mil, whole numbers (a drill's 0.8 mm is about 31 mil).
interface RuleField {
  name: keyof PcbRules;
  label: string;
  title: string;
  min: number;
  max: number;
}

const RULES: RuleField[] = [
  {name: "trace", label: "Trace", title: "The width a signal trace is drawn at (8 mil at least)", min: Math.ceil(mmToMil(MIN_TRACE_MM)), max: 200},
  {name: "narrowTrace", label: "Narrow", title: "The narrower trace that runs between two pads (8 mil at least)", min: Math.ceil(mmToMil(MIN_TRACE_MM)), max: 200},
  {name: "clearance", label: "Clearance", title: "The least gap between copper of different nets (8 mil at least)", min: Math.ceil(mmToMil(MIN_CLEARANCE_MM)), max: 200},
  {name: "padDiameter", label: "Pad", title: "A pad's and a via's copper diameter", min: 24, max: 300},
  {name: "drill", label: "Drill", title: "The hole through a pad or via", min: 8, max: 200},
];

const mil = (mm: number) => Math.round(mmToMil(mm));

export function PcbSection() {
  const pcb = useEditor(() => BoardState.setup.pcb);
  const side = useEditor(() => ToolState.traceSide);
  const width = useEditor(() => ToolState.traceWidth);
  const cols = useEditor(() => boardSize().cols);
  const rows = useEditor(() => boardSize().rows);
  const topLeft = useEditor(() => openHoleName([0, 0]));
  if (!pcb) return null;
  const {width: widthMm, height: heightMm} = boardSizeMm({type: "pcb", cols, rows, appearance: BoardState.setup.appearances.pcb});
  const {rules} = pcb;
  // A narrow trace runs between two pads a hole apart: half its width, the clearance each side and a pad's
  // radius have to be within the pitch.
  const fits = mmToMil(rules.padDiameter / 2 + rules.clearance + rules.narrowTrace / 2) <= 50;
  const dimensions = <span className="board-dimensions" title="Board width × height">{(widthMm / 10).toFixed(1)} × {(heightMm / 10).toFixed(1)} cm</span>;
  return (
    <SidebarSection id="pcb" bodyId="pcbSection" icon="pcb" title="PCB" extra={dimensions} remember>
      <div role="group" aria-label="Copper sides" title="One side is the bottom only: a home etch of one layer. Two sides have vias between them.">
        <div className="wire-side-label">Copper</div>
        <SegmentedControl id="pcbLayersSelector" options={SIDES} value={String(pcb.layers) as "1" | "2"} onChange={layers => void setPcbLayers(layers === "1" ? 1 : 2)}/>
      </div>
      <div role="group" aria-label="New traces" title="What the trace tool draws: the copper side and width">
        <div className="wire-side-label">New traces</div>
        {pcb.layers === 2 && (
          <SegmentedControl id="pcbTraceSideSelector" options={COPPER} value={side} onChange={setTraceSide}/>
        )}
        <SegmentedControl id="pcbTraceWidthSelector" value={width} onChange={setTraceWidthChoice} options={[
          {value: "trace", label: `${mil(rules.trace)} mil`},
          {value: "narrow", label: `${mil(rules.narrowTrace)} mil narrow`},
        ]}/>
      </div>
      <BoardSizeFields/>
      <div className="pcb-rules" role="group" aria-label="Design rules, in mil">
        <div className="wire-side-label">Design rules (mil)</div>
        <div className="pcb-rule-grid">
          {RULES.map(({name, label, title, min, max}) => (
            <label key={name} className="pcb-rule" title={title}>
              <span>{label}</span>
              <NumberField id={`pcbRule-${name}`} aria-label={`${label}, in mil`} value={mil(rules[name])} min={min} max={max}
                onCommit={value => setPcbRule(name, milToMm(value))}/>
            </label>
          ))}
        </div>
        {!fits && <p className="pcb-rule-hint" role="status">A narrow trace won&apos;t fit between two pads a hole apart with these rules.</p>}
      </div>
      <label className={cx("board-off-switch", pcb.plated && "is-on")}
        title="A board house plates its holes through, so a top trace reaches a pin without solder on top. Home etch: leave this off.">
        <input id="pcbPlatedSwitch" type="checkbox" checked={pcb.plated} onChange={e => setPcbPlated(e.target.checked)}/>
        <span>Plated through-holes</span>
      </label>
      <OffBoardSpace/>
      <div className="board-holes">
        <span>Hole names</span>
        <button id="holeNamesBtn" type="button" className="preset-btn" title="Name the holes as your board prints them"
          onClick={() => openDialog({kind: "hole-names"})}>
          <Icon name="pencil"/>{topLeft} at top left
        </button>
      </div>
    </SidebarSection>
  );
}
