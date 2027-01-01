import {useMemo, useState} from "react";
import {ETCH_BAR_MM} from "../../board-render";
import {etchCalibration, etchScales} from "../../features/project/etch-calibration";
import {pcbProject} from "../../features/project/pcb-build";
import {placementSettings, placementSheetFor, printComponentPlacement} from "../../features/project/print-placement";
import {Modal} from "../components/Modal";

// File › Print Component Placement: the open PCB's component side as a true-size page: the outline of each part, its
// reference, its pin 1 and polarity marks, as the Gerber export's top silkscreen has them (src/board-render/etch/
// placement-sheet.ts), to hold against the board while it's populated. Printed as it's seen from above, or mirrored
// for a toner transfer onto the component side. It asks what the printer did to the two 100 mm bars last time (the
// same measurements as File › Print Etch Pattern, saved once), so this time's come out true.

const RANGE = {min: ETCH_BAR_MM * 0.8, max: ETCH_BAR_MM * 1.2};
const MAX_COPIES = 99;
const validBar = (value: number) => value >= RANGE.min && value <= RANGE.max;
const percent = (scale: number) => `${Math.round(scale * 1000) / 10}%`;

export function PlacementPrintDialog({onClose}: {onClose: () => void}) {
  const [project] = useState(pcbProject);
  const [settings, setSettings] = useState(() => {
    const {mirrored, copies} = placementSettings();
    return {mirrored, copies: String(copies)};
  });
  const [bars, setBars] = useState(() => {
    const saved = etchCalibration();
    return {x: String(saved.x), y: String(saved.y)};
  });
  const x = Number(bars.x), y = Number(bars.y);
  const barsWrong = !validBar(x) || !validBar(y);
  const copies = Number(settings.copies);
  const copiesWrong = !Number.isInteger(copies) || copies < 1 || copies > MAX_COPIES;
  const invalid = barsWrong || copiesWrong;

  const sheet = useMemo(
    () => project && !invalid ? placementSheetFor(project, {mirrored: settings.mirrored, copies}, {x, y}) : undefined,
    [project, settings.mirrored, invalid, copies, x, y],
  );
  if (!project) return null;

  const scales = etchScales({x, y});
  const fits = sheet?.fits;
  const short = sheet && fits && sheet.placed < sheet.requested;

  return (
    <Modal title="Print component placement" className="pdf-card etch-card" onClose={onClose}>
      <div className="modal-body">
        <p className="share-note">The outline, reference, pin 1 and polarity marks of every part, as they go on the component side, with the board’s outline to cut along.</p>
        <label className="etch-check">
          <input type="checkbox" checked={settings.mirrored} onChange={e => setSettings(current => ({...current, mirrored: e.target.checked}))}/>
          <span>Toner transfer (mirrored)</span>
        </label>
        <p className="share-note">{settings.mirrored
          ? "Printed mirrored, to iron onto the component side of the board: the legend reads the right way round on the board."
          : "Printed as seen from above the component side, to hold against the board or stick on a label."}</p>
        <label className="pdf-bar-field">
          <span>Copies on a sheet</span>
          <input type="number" inputMode="numeric" min={1} max={MAX_COPIES} step={1} aria-invalid={copiesWrong}
                 value={settings.copies} onChange={e => setSettings(current => ({...current, copies: e.target.value}))}/>
        </label>
        {copiesWrong && <p className="share-note etch-warning">Enter a whole number from 1 to {MAX_COPIES}.</p>}
        {fits === false && <p className="share-note etch-warning">This board doesn’t fit on the paper at this calibration.</p>}
        {short && <p className="share-note etch-warning">Only {sheet.placed} of {sheet.requested} copies fit.</p>}
        <div className="pdf-bar">
          <label className="pdf-bar-field">
            <span>The horizontal {ETCH_BAR_MM} mm bar measured</span>
            <input type="number" inputMode="decimal" min={RANGE.min} max={RANGE.max} step="any" aria-invalid={!validBar(x)}
                   value={bars.x} onChange={e => setBars(current => ({...current, x: e.target.value}))}/>
            <span>mm</span>
          </label>
          <label className="pdf-bar-field">
            <span>The vertical {ETCH_BAR_MM} mm bar measured</span>
            <input type="number" inputMode="decimal" min={RANGE.min} max={RANGE.max} step="any" aria-invalid={!validBar(y)}
                   value={bars.y} onChange={e => setBars(current => ({...current, y: e.target.value}))}/>
            <span>mm</span>
          </label>
          <p>{barsWrong
            ? `Enter lengths from ${RANGE.min} to ${RANGE.max} mm.`
            : scales.x === 1 && scales.y === 1
              ? "Print once, measure each bar with a ruler and enter what you get: the next print corrects for your printer."
              : `Corrected to ${percent(scales.x)} across and ${percent(scales.y)} down. Keep the same printer settings. To recalibrate, first reset both fields to ${ETCH_BAR_MM} mm. Don’t enter measurements from a corrected print.`}</p>
        </div>
        {sheet && sheet.warnings.length > 0 && (
          <>
            <p className="share-note etch-warning">The legend leaves out or cuts short what doesn’t fit on the board. It still prints with the rest:</p>
            <ul className="share-note etch-warning">
              {sheet.warnings.map(warning => <li key={warning}>{warning}</li>)}
            </ul>
          </>
        )}
        {sheet && fits && (
          <div className="etch-preview" aria-label="Preview of the sheet" dangerouslySetInnerHTML={{__html: sheet.svg}}/>
        )}
      </div>
      <div className="modal-footer projects-footer">
        <span className="projects-footer-hint">Choose <strong>Actual size / 100%</strong> in the print dialog, never Fit to page, and no margins or headers.</span>
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn-primary" disabled={!sheet || !fits} onClick={() => {
          if (!sheet) return;
          printComponentPlacement(sheet, {mirrored: settings.mirrored, copies}, {x, y});
          onClose();
        }}>Print</button>
      </div>
    </Modal>
  );
}
