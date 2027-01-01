import {ToolMode, ToolState} from "../../state/ToolState";
import {BoardState} from "../../state/BoardState";
import {BuildState} from "../../state/BuildState";
import {SeeThroughState} from "../../state/SeeThroughState";
import {HidePartsState} from "../../state/HidePartsState";
import {ViewState} from "../../state/ViewState";
import {toggleSeeThroughAll} from "../../features/see-through";
import {toggleHideParts} from "../../features/hide-parts";
import {setActiveTool} from "../../features/active-tool";
import {toggleViaTool} from "../../features/pcb";
import {Icon, IconName} from "../components/Icon";
import {useEditor} from "../hooks/use-editor";
import {cx} from "../lib/class-names";
import {isReadOnly} from "../../features/read-only";

// The tool modes as a row, for the phone's More sheet (wider screens have the tool rail): what a
// tap on the board does when no part or wire is armed. Cut exists only on a stripboard. Beside them the
// See through switch, which the phone's board toolbar has no room for.

const MODES: {mode: ToolMode; icon: IconName; label: string; title: string}[] = [
  {mode: "select", icon: "select", label: "Select", title: "Select, move and pan"},
  {mode: "eraser", icon: "eraser", label: "Erase", title: "Erase what you tap (E)"},
  {mode: "note", icon: "note", label: "Note", title: "Add a note to a pad (N)"},
  {mode: "cut", icon: "cut", label: "Cut", title: "Cut the strip at a hole (K)"},
];

export function ToolModes() {
  const active = useEditor(() => ToolState.active.kind);
  const stripboard = useEditor(() => BoardState.hasStrips);
  const seeThrough = useEditor(() => SeeThroughState.all);
  const locked = useEditor(() => ViewState.solderSide || BuildState.on);
  const partsHidden = useEditor(() => HidePartsState.active);
  const pcb = useEditor(() => BoardState.isPcb && !BuildState.on);
  const twoSided = useEditor(() => BoardState.isPcb && BoardState.setup.pcb?.layers === 2);
  const viaArmed = useEditor(() => ToolState.active.kind === "via");
  const readOnly = useEditor(isReadOnly);
  return (
    <div className="tool-modes" id="toolModeSelector">
      {MODES.map(({mode, icon, label, title}) => (
        <button key={mode} className={cx("tool-mode-btn", active === mode && "active-mode")} data-mode={mode} title={title}
          hidden={(mode === "cut" && !stripboard) || (readOnly && mode !== "select")} onClick={() => setActiveTool({kind: mode})}>
          <Icon name={icon} className="tool-icon"/>
          <span>{label}</span>
        </button>
      ))}
      <button className={cx("tool-mode-btn", viaArmed && "active-mode")} hidden={!twoSided || readOnly} onClick={toggleViaTool}
        title="Via: a hole that joins the top and bottom copper">
        <Icon name="via" className="tool-icon"/>
        <span>Via</span>
      </button>
      <button className={cx("tool-mode-btn", seeThrough && "active-mode")} aria-pressed={seeThrough} hidden={locked} onClick={toggleSeeThroughAll}
        title="See through chips and modules, to work on what's under them">
        <Icon name="see-through" className="tool-icon"/>
        <span>See through</span>
      </button>
      <button className={cx("tool-mode-btn", partsHidden && "active-mode")} aria-pressed={partsHidden} hidden={!pcb} onClick={toggleHideParts}
        title="Hide the parts, to see only the etching">
        <Icon name="hide-parts" className="tool-icon"/>
        <span>Hide parts</span>
      </button>
    </div>
  );
}
