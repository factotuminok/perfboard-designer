import {BoardState} from "../../state/BoardState";
import {SchematicState} from "../../state/SchematicState";
import {AutoplaceState} from "../../state/AutoplaceState";
import {reportUsage} from "../../features/analytics";
import {placeRequiredParts, placingRequiredPart, requiredPartsToPlace} from "../../features/parts-to-place";
import {autoplaceParts} from "../../features/autoplace";
import {canBuildOtherCircuit} from "../../features/breadboard";
import {isBoardEmpty} from "../../features/layouts";
import {setPcbLayers} from "../../features/pcb";
import {boardSize} from "../../features/project/resize-grid";
import {showWorkspace} from "../../features/schematic/workspace";
import {boardSizeMm} from "../../project-file/board-size";
import {mmToMil} from "../../project-file/pcb/rules";
import {useEditor} from "../hooks/use-editor";
import {usePhoneLayout} from "../hooks/use-media-query";
import {setSheet} from "../layout/layout-store";
import {Icon} from "../components/Icon";
import {SegmentedControl} from "../components/SegmentedControl";
import {BuildOtherCircuitChoice, ShowConnections} from "../board/BuildOtherCircuitChoice";
import {OpenExampleChoice} from "../board/OpenExampleChoice";
import "./pcb.css";

// Over an empty PCB: its size and copper sides (to change before anything is on it; the PCB section has
// the rest), and the ways to start, as the breadboard's card has them: placing the parts the schematic
// (or the required connections) lists, all at once with Auto-place or by hand, building the circuit that's
// on another build here, from scratch, or by drawing the schematic first. It goes once anything is on the
// board, or when put away, until another project is opened.

const SIDES: {value: "1" | "2"; label: string}[] = [
  {value: "1", label: "One side"},
  {value: "2", label: "Two sides"},
];

export function EmptyPcbHint({dismiss}: {dismiss: () => void}) {
  const empty = useEditor(isBoardEmpty);
  const phone = usePhoneLayout();
  const pcb = useEditor(() => BoardState.setup.pcb);
  const cols = useEditor(() => boardSize().cols);
  const rows = useEditor(() => boardSize().rows);
  const waiting = useEditor(() => requiredPartsToPlace().length);
  const placing = useEditor(() => !!placingRequiredPart() || !!AutoplaceState.running);
  const hasSchematic = useEditor(() => !!SchematicState.current);
  const thenRoute = useEditor(() => AutoplaceState.thenRoute);
  const buildOther = useEditor(canBuildOtherCircuit);
  if (!pcb || !empty || placing) return null;
  const {width, height} = boardSizeMm({type: "pcb", cols, rows, appearance: BoardState.setup.appearances.pcb});

  const startFromScratch = () => {
    reportUsage({name: "empty_board_choice", start_choice: "scratch"});
    dismiss();
    setSheet("add");
  };
  const placeParts = () => {
    reportUsage({name: "empty_board_choice", start_choice: "place"});
    dismiss();
    if (phone) setSheet(undefined);
    placeRequiredParts();
  };
  // Or all of them at once, laid out for you (features/autoplace.ts): the card goes once they're on.
  const autoPlace = () => {
    reportUsage({name: "empty_board_choice", start_choice: "autoplace"});
    void autoplaceParts();
  };

  return (
    <div className="empty-board empty-pcb">
      <div className="empty-board-card" role="note" aria-labelledby="emptyPcbTitle">
        <button className="empty-board-close" aria-label="Dismiss" title="Dismiss" onClick={dismiss}>✕</button>
        <h2 id="emptyPcbTitle">{waiting ? "Place your parts" : "Start your PCB"}</h2>
        <p className="empty-board-lead">
          Copper traces join the pads: draw them with the Trace tool, bending on the half grid, and the checks keep them {mmToMil(pcb.rules.clearance)} mil apart.
        </p>
        <div className="empty-board-setup">
          <span className="empty-board-setup-text">
            <strong>PCB, {cols} × {rows} holes</strong>
            <span>{(width / 10).toFixed(1)} × {(height / 10).toFixed(1)} cm, {mmToMil(pcb.rules.trace)} mil traces</span>
          </span>
        </div>
        <SegmentedControl id="emptyPcbLayers" options={SIDES} value={String(pcb.layers) as "1" | "2"} onChange={layers => void setPcbLayers(layers === "1" ? 1 : 2)}/>
        {waiting > 0 && <ShowConnections/>}
        <div className="empty-board-choices">
          {waiting > 0 ? (
            <>
              <button className="empty-board-choice is-primary" onClick={autoPlace}>
                <Icon name="sparkle" className="icon empty-board-choice-icon"/>
                <span className="empty-board-choice-text">
                  <strong>Auto-place the {waiting} part{waiting === 1 ? "" : "s"}{hasSchematic ? " from the schematic" : ""}</strong>
                  <span>Laid out for you, each near what it&apos;s wired to{thenRoute ? ", then wired" : ""}.</span>
                </span>
              </button>
              <button className="empty-board-choice" onClick={placeParts}>
                <Icon name="plus" className="icon empty-board-choice-icon"/>
                <span className="empty-board-choice-text">
                  <strong>Place them by hand</strong>
                  <span>{phone ? "Tap" : "Click"} where each one goes and the next one follows.</span>
                </span>
              </button>
            </>
          ) : <BuildOtherCircuitChoice onChosen={dismiss}/>}
          <button className={waiting || buildOther ? "empty-board-choice" : "empty-board-choice is-primary"} onClick={startFromScratch}>
            <Icon name="plus" className="icon empty-board-choice-icon"/>
            <span className="empty-board-choice-text">
              <strong>Add your first part</strong>
              <span>{phone
                ? "Pick a part, then tap a hole to place it. Hold a pad and drag to run a trace."
                : "Pick a part and click a hole to place it. Drag between pads to run a trace."}</span>
            </span>
          </button>
          {!hasSchematic && (
            <button className="empty-board-choice" onClick={() => {
              reportUsage({name: "empty_board_choice", start_choice: "schematic"});
              showWorkspace("schematic");
            }}>
              <Icon name="schematic" className="icon empty-board-choice-icon"/>
              <span className="empty-board-choice-text">
                <strong>Draw the schematic first</strong>
                <span>Plan connections, then place the listed parts and check your traces.</span>
              </span>
            </button>
          )}
          {!waiting && !hasSchematic && !buildOther && <OpenExampleChoice/>}
        </div>
      </div>
    </div>
  );
}
