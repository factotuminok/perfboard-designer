import {useEffect, useState} from "react";
import {boardSize, resizeBoard} from "../../features/project/resize-grid";
import {GRID_PRESETS} from "../../project-file/board-size";
import {useEditor} from "../hooks/use-editor";

// The open board's size in holes: two boxes to type in with Resize, and the common board sizes to pick
// (BoardSection's and PcbSection's; a resize clears undo and asks before dropping anything, resize-grid.ts).
export function BoardSizeFields() {
  const cols = useEditor(() => boardSize().cols);
  const rows = useEditor(() => boardSize().rows);
  const [width, setWidth] = useState(String(cols));
  const [height, setHeight] = useState(String(rows));

  // The fields show the board's size whenever it changes (a project opened, a resize).
  useEffect(() => {
    setWidth(String(cols));
    setHeight(String(rows));
  }, [cols, rows]);

  // A cancelled resize puts the fields back to the board's size.
  const resize = async (w: number, h: number) => {
    if (await resizeBoard(w, h)) return;
    setWidth(String(cols));
    setHeight(String(rows));
  };

  return (
    <>
      <form className="grid-inputs" onSubmit={e => {
        e.preventDefault();
        void resize(parseInt(width), parseInt(height));
      }}>
        <label className="grid-field" title="Holes across">
          <span>W</span>
          <input type="number" id="dotMatrixWidth" min="1" aria-label="Width in holes" value={width} onChange={e => setWidth(e.target.value)}/>
        </label>
        <span className="grid-times" aria-hidden="true">×</span>
        <label className="grid-field" title="Holes down">
          <span>H</span>
          <input type="number" id="dotMatrixHeight" min="1" aria-label="Height in holes" value={height} onChange={e => setHeight(e.target.value)}/>
        </label>
        <button id="resizeGridBtn" type="submit">Resize</button>
      </form>
      <div className="grid-presets" id="gridPresets">
        {GRID_PRESETS.map(preset => (
          <button key={preset.widthMm} className="preset-btn" title={`${preset.widthMm / 10} × ${preset.heightMm / 10} cm: ${preset.cols} × ${preset.rows} holes`} onClick={() => {
            setWidth(String(preset.cols));
            setHeight(String(preset.rows));
            void resize(preset.cols, preset.rows);
          }}>{preset.widthMm / 10}x{preset.heightMm / 10}</button>
        ))}
      </div>
    </>
  );
}
