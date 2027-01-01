import {ETCH_BAR_MM} from "../../board-render";
import type {EtchMethod, EtchSheetKind} from "../../board-render";
import {barScale, printScales, PrintScales} from "./print-board";

// What File › Print Etch Pattern remembers, in this browser's localStorage and never in the project file:
// what the etch pattern's two 100 mm bars measured on the printer's paper (one across, one down), which
// corrects the next print, and the choices made in its dialog.

const CALIBRATION_KEY = "etch_calibration";
const SETTINGS_KEY = "etch_settings";

// What the bars measured, in mm: 100 on an accurate printer.
export interface EtchCalibration {
  x: number;
  y: number;
}

const unmeasured: EtchCalibration = {x: ETCH_BAR_MM, y: ETCH_BAR_MM};

const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

export function etchCalibration(): EtchCalibration {
  try {
    const raw = localStorage.getItem(CALIBRATION_KEY);
    const stored = raw === null ? undefined : JSON.parse(raw) as Partial<Record<keyof EtchCalibration, unknown>>;
    return stored && isNumber(stored.x) && isNumber(stored.y) ? {x: stored.x, y: stored.y} : {...unmeasured};
  } catch (e) {
    console.error("Failed to read the etch calibration from localStorage", e);
    return {...unmeasured};
  }
}

export function saveEtchCalibration(measured: EtchCalibration) {
  try {
    localStorage.setItem(CALIBRATION_KEY, JSON.stringify({x: measured.x, y: measured.y}));
  } catch (e) {
    console.error("Failed to save the etch calibration to localStorage", e);
  }
}

// How much bigger to draw the sheet on each axis for bars that measured `measured` (the saved ones by default);
// 1 for a length no printer would make.
export function etchScales(measured: EtchCalibration = etchCalibration()): PrintScales {
  return printScales({x: barScale(measured.x, ETCH_BAR_MM), y: barScale(measured.y, ETCH_BAR_MM)});
}

// The dialog's choices, as it left them.
export interface EtchSettings {
  method: EtchMethod;
  sides: EtchSheetKind;
  // Both sides of a "both" print on one sheet, not a page each.
  oneSheet: boolean;
  copies: number;
}

export const DEFAULT_ETCH_SETTINGS: EtchSettings = {method: "toner", sides: "both", oneSheet: false, copies: 1};

const METHODS: EtchMethod[] = ["toner", "photo-positive", "photo-negative"];
const SIDES: EtchSheetKind[] = ["bottom", "top", "both"];

export function etchSettings(): EtchSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    const stored = raw === null ? {} : JSON.parse(raw) as Partial<Record<keyof EtchSettings, unknown>>;
    return {
      method: METHODS.find(method => method === stored.method) ?? DEFAULT_ETCH_SETTINGS.method,
      sides: SIDES.find(side => side === stored.sides) ?? DEFAULT_ETCH_SETTINGS.sides,
      oneSheet: stored.oneSheet === true,
      copies: isNumber(stored.copies) && stored.copies >= 1 && stored.copies <= 99 ? Math.floor(stored.copies) : 1,
    };
  } catch (e) {
    console.error("Failed to read the etch settings from localStorage", e);
    return {...DEFAULT_ETCH_SETTINGS};
  }
}

export function saveEtchSettings(settings: EtchSettings) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch (e) {
    console.error("Failed to save the etch settings to localStorage", e);
  }
}
