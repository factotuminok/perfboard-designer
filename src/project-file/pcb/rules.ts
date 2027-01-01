// The design rules of an etched PCB, and what reading them from a file means. All in millimetres, as
// the file keeps them (the board entry's `rules`, project-file.ts), so nothing about them depends on
// the drawing's pixels. Pure, like the rest of src/project-file/.

// A mil is a thousandth of an inch: what home-etch and board-house rules are usually quoted in.
export const MM_PER_MIL = 0.0254;

// Mils as millimetres, to four places (65 mil is 1.651 mm exactly, not 1.6510000000000002).
export function milToMm(mil: number): number {
  return Math.round(mil * 254) / 10000;
}

// Millimetres as mils, to a tenth (0.2032 mm is 8 mil).
export function mmToMil(mm: number): number {
  return Math.round(mm / MM_PER_MIL * 10) / 10;
}

// The rules a board keeps (SavedPcb.rules), in mm.
export interface PcbRules {
  // A signal trace's width.
  trace: number;
  // The narrower trace that runs between two pads, where a signal trace wouldn't fit.
  narrowTrace: number;
  // The least copper to copper distance between different nets.
  clearance: number;
  // A pad's (and a via's) copper diameter.
  padDiameter: number;
  // A pin or via's drill.
  drill: number;
}

// The least a trace may be and the least copper may be apart: 8 mil, what a home etch (toner transfer,
// photoresist) can hold. The reader clamps to it, so no file asks for less.
export const MIN_TRACE_MM = milToMm(8);
export const MIN_CLEARANCE_MM = milToMm(8);

// What a new board has, and what a missing or unreadable rule reads as. A perfboard's pitch is 50 mil
// either side of a hole, and these fit it: a pad's radius, a clearance and half a narrow trace
// (32.5 + 10 + 5 = 47.5 mil) take less than that, so a narrow trace passes between two pads a pitch
// apart.
export const PCB_DEFAULTS: Readonly<PcbRules> = {
  trace: milToMm(16),
  narrowTrace: milToMm(10),
  clearance: milToMm(10),
  padDiameter: milToMm(65),
  drill: 0.8,
};

// The biggest any rule may be; a bigger number is not a rule anyone meant.
const MAX_RULE_MM = 10;
// A pad is at least this wide, so it can hold a drill and a ring of copper.
const MIN_PAD_MM = 0.6;
const MIN_DRILL_MM = 0.2;

const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

// A width or distance that may be no less than `least`: a smaller positive number is raised to it, and
// a number that is zero, negative, too big or not a number at all is the default.
function atLeast(value: unknown, least: number, fallback: number): number {
  if (!isNumber(value) || value <= 0 || value > MAX_RULE_MM) return fallback;
  return Math.max(value, least);
}

// A size in a range, else the default.
function within(value: unknown, least: number, fallback: number): number {
  return isNumber(value) && value >= least && value <= MAX_RULE_MM ? value : fallback;
}

// The rules of a board entry's `rules` (anything a file might hold): each one read on its own, so one
// bad rule doesn't cost the others. A trace or clearance under 8 mil reads as 8 mil; a rule that is
// out of range or not a number reads as PCB_DEFAULTS'; a drill that isn't smaller than the pad
// reads as the default drill.
export function readPcbRules(value: unknown): PcbRules {
  const rules = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const padDiameter = within(rules.padDiameter, MIN_PAD_MM, PCB_DEFAULTS.padDiameter);
  const drill = within(rules.drill, MIN_DRILL_MM, PCB_DEFAULTS.drill);
  return {
    trace: atLeast(rules.trace, MIN_TRACE_MM, PCB_DEFAULTS.trace),
    narrowTrace: atLeast(rules.narrowTrace, MIN_TRACE_MM, PCB_DEFAULTS.narrowTrace),
    clearance: atLeast(rules.clearance, MIN_CLEARANCE_MM, PCB_DEFAULTS.clearance),
    padDiameter,
    drill: drill < padDiameter ? drill : PCB_DEFAULTS.drill,
  };
}

// A trace's own width (SavedWire.widthMm): no less than 8 mil, at most MAX_RULE_MM; undefined when the
// file gives none a trace could have.
export function readTraceWidth(value: unknown): number | undefined {
  return isNumber(value) && value > 0 && value <= MAX_RULE_MM ? Math.max(value, MIN_TRACE_MM) : undefined;
}
