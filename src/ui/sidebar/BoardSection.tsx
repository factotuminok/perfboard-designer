import {BoardList} from "../board/Panels";
import {BoardState} from "../../state/BoardState";
import {mountsInUse, switchBoard} from "../../features/board-type";
import {boardSize, setOffBoardSpace} from "../../features/project/resize-grid";
import {DEFAULT_OFF_BOARD_SPACE, MAX_OFF_BOARD_SPACE} from "../../project-file/off-board";
import {BoardAppearanceButton} from "../components/BoardAppearanceButton";
import {NumberField} from "../components/NumberField";
import {cx} from "../lib/class-names";
import {SegmentedControl} from "../components/SegmentedControl";
import {boardSpan, BOARD_TYPES, STRIP_DIRECTIONS} from "../components/BoardSetupFields";
import {useEditor} from "../hooks/use-editor";
import {SidebarSection} from "./SidebarSection";
import {BoardSizeFields} from "./BoardSizeFields";
import {openHoleName} from "../../features/hole-names";
import {openDialog} from "../dialogs/dialog-store";
import {Icon} from "../components/Icon";
import {isSolderedType} from "../../project-file/board-kinds";

// The Board section: perfboard or stripboard (and a stripboard's strip direction), the board's
// size in holes, typed or picked from the common board sizes, Off-board parts: room round the
// board for parts that aren't on it (src/project-file/off-board.ts), and how much, beside it, and
// Hole names: the top-left hole's name, which opens HoleNamesDialog to name the holes as the
// board in hand prints them. Kept to a few short rows, so the parts list above has the panel's
// height.

export function BoardSection() {
  const setup = useEditor(() => BoardState.setup);
  const mounted = useEditor(mountsInUse);
  const holeNames = useEditor(() => BoardState.holeNames);
  const topLeft = useEditor(() => openHoleName([0, 0]));
  const cols = useEditor(() => boardSize().cols);
  const rows = useEditor(() => boardSize().rows);
  // Show the applied grid even while the user is editing the hole counts.
  const dimensions = (
    <span className="board-dimensions" title="Board width × height">
      {isSolderedType(setup.type) && boardSpan({...setup, type: setup.type, cols, rows})}
    </span>
  );

  if (setup.panels) return (
    <SidebarSection id="board" bodyId="gridSection" icon="board" title="Boards" extra={setup.panels.length} remember>
      <BoardList/>
      <OffBoardSpace/>
    </SidebarSection>
  );

  return (
    <SidebarSection id="board" bodyId="gridSection" icon="board" title="Board" extra={dimensions} remember>
      <SegmentedControl id="boardTypeSelector" options={BOARD_TYPES} value={setup.type} onChange={type => switchBoard({type})}/>
      <SegmentedControl id="stripDirectionSelector" options={STRIP_DIRECTIONS} value={setup.strips}
        hidden={setup.type !== "stripboard"} onChange={strips => switchBoard({strips})}/>
      <BoardSizeFields/>
      {isSolderedType(setup.type) && (
        <BoardAppearanceButton board={{...setup, type: setup.type, cols, rows}} holeNames={holeNames} mounted={mounted}
          onChange={appearances => switchBoard({appearances})}/>
      )}
      <OffBoardSpace/>
      <div className="board-holes">
        <span>Hole names</span>
        <button id="holeNamesBtn" type="button" className="preset-btn" title="Name the holes as your board prints them"
          onClick={() => openDialog({kind: "hole-names"})}>
          <Icon name="pencil"/>{topLeft} at top left
        </button>
      </div>
      <BoardList/>
    </SidebarSection>
  );
}

export function OffBoardSpace() {
  const space = useEditor(() => BoardState.offBoardSpace);
  return (
    <div className="board-off">
      <label className={cx("board-off-switch", space > 0 && "is-on")}
        title="Room round the board for pots, jacks and switches on the case, wired to it">
        <input id="offBoardSwitch" type="checkbox" checked={space > 0}
          onChange={e => void setOffBoardSpace(e.target.checked ? DEFAULT_OFF_BOARD_SPACE : 0)}/>
        <span>Off-board parts</span>
      </label>
      {space > 0 && (
        <label className="board-off-space" title="Room round the board, in holes">
          <NumberField id="offBoardSpace" aria-label="Room round the board, in holes" value={space} min={1} max={MAX_OFF_BOARD_SPACE}
            onCommit={value => setOffBoardSpace(value)}/>
          <span>holes</span>
        </label>
      )}
    </div>
  );
}
