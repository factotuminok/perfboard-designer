import {useMemo, useState} from "react";
import {etchSides, ETCH_BAR_MM} from "../../board-render";
import type {EtchMethod, EtchSheetKind} from "../../board-render";
import {etchCalibration, etchScales, etchSettings, EtchSettings} from "../../features/project/etch-calibration";
import {pcbProject} from "../../features/project/pcb-build";
import {etchSheetsFor, printEtchPattern} from "../../features/project/print-etch";
import {SegmentedControl} from "../components/SegmentedControl";
import {Modal} from "../components/Modal";

// File › Print Etch Pattern: the open PCB's copper as true-size pages to print for a home etch. What it asks is
// how the board will be etched (toner transfer, or photoresist exposed through a positive or a negative),
// which sides and how many of them, and what the printer did to the two 100 mm bars last time, so this
// time's come out true. The choices and the measurements stay in this browser (etch-calibration.ts).

const METHODS: {value: EtchMethod; label: string}[] = [
  {value: "toner", label: "Toner transfer"},
  {value: "photo-positive", label: "Photo positive"},
  {value: "photo-negative", label: "Photo negative"},
];

const METHOD_HINTS: Record<EtchMethod, string> = {
  "toner": "Print on glossy paper or transfer film, copper is black. Toner goes face down on the copper.",
  "photo-positive": "Print on transparency film, copper is black: positive-acting resist is exposed where there is no copper.",
  "photo-negative": "Print on transparency film, copper is clear in a black field: negative-acting resist stays where it is exposed.",
};

const RANGE = {min: ETCH_BAR_MM * 0.8, max: ETCH_BAR_MM * 1.2};
const MAX_COPIES = 99;
const validBar = (value: number) => value >= RANGE.min && value <= RANGE.max;
const percent = (scale: number) => `${Math.round(scale * 1000) / 10}%`;

export function EtchPrintDialog({onClose}: {onClose: () => void}) {
  const [project] = useState(pcbProject);
  const sides = useMemo(() => project ? etchSides(project) : [], [project]);
  const [settings, setSettings] = useState<Omit<EtchSettings, "copies"> & {copies: string}>(() => {
    const {copies, ...stored} = etchSettings();
    return sides.length < 2 ? {method: stored.method, sides: "bottom", oneSheet: false, copies: String(copies)}
      : {...stored, copies: String(copies)};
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
  const change = (next: Partial<typeof settings>) => setSettings(current => ({...current, ...next}));

  const sheets = useMemo(
    () => project && !invalid ? etchSheetsFor(project, {...settings, copies}, {x, y}) : [],
    [project, settings, invalid, copies, x, y],
  );
  if (!project) return null;

  const scales = etchScales({x, y});
  const sideOptions: {value: EtchSheetKind; label: string}[] = [
    {value: "bottom", label: "Bottom"},
    ...(sides.includes("top") ? [{value: "top" as const, label: "Top"}, {value: "both" as const, label: "Both"}] : []),
  ];
  const first = sheets[0];
  const fits = first?.fits;
  const separate = fits && settings.oneSheet && settings.sides === "both" && sheets.length > 1;
  const short = fits && first.placed < first.requested;

  return (
    <Modal title="Print etch pattern" className="pdf-card etch-card" onClose={onClose}>
      <div className="modal-body">
        <div className="pdf-paper">
          <span>How you etch</span>
          <SegmentedControl id="etchMethodSwitch" options={METHODS} value={settings.method} onChange={method => change({method})}/>
        </div>
        <p className="share-note">{METHOD_HINTS[settings.method]}</p>
        <div className="pdf-paper">
          <span>Sides</span>
          <SegmentedControl id="etchSidesSwitch" options={sideOptions} value={settings.sides} onChange={value => change({sides: value})}/>
        </div>
        {settings.sides === "both" && (
          <>
            <label className="etch-check">
              <input type="checkbox" checked={settings.oneSheet} onChange={e => change({oneSheet: e.target.checked})}/>
              <span>Both on one sheet, to fold</span>
            </label>
            <p className="share-note">Hold the prints up to a light and line up the registration marks, not the edges of the paper or film.</p>
          </>
        )}
        {sides.length < 2 && <p className="share-note">This board has copper on its bottom only.</p>}
        <label className="pdf-bar-field">
          <span>Copies of each side on a sheet</span>
          <input type="number" inputMode="numeric" min={1} max={MAX_COPIES} step={1} aria-invalid={copiesWrong}
                 value={settings.copies} onChange={e => change({copies: e.target.value})}/>
        </label>
        {copiesWrong && <p className="share-note etch-warning">Enter a whole number from 1 to {MAX_COPIES}.</p>}
        {separate && <p className="share-note etch-warning">The two sides don’t fit side by side. They’ll print on separate sheets.</p>}
        {fits === false && <p className="share-note etch-warning">This board doesn’t fit on the paper at this calibration, even on a sheet of its own.</p>}
        {short && <p className="share-note etch-warning">Only {first.placed} of {first.requested} copies per side fit.</p>}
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
        {fits && (
          <div className="etch-preview" aria-label="Preview of the first sheet" dangerouslySetInnerHTML={{__html: first.svg}}/>
        )}
      </div>
      <div className="modal-footer projects-footer">
        <span className="projects-footer-hint">Choose <strong>Actual size / 100%</strong> in the print dialog, never Fit to page, and no margins or headers.</span>
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn-primary" disabled={!fits} onClick={() => {
          printEtchPattern(sheets, {...settings, copies}, {x, y});
          onClose();
        }}>Print</button>
      </div>
    </Modal>
  );
}
