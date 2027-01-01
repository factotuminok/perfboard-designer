// The one font an etched PCB is lettered in (the etch pattern's TOP/BOTTOM label, the silkscreen's
// refs): single strokes, each drawn with a 0.15 mm pen, as polylines in millimetres. They are paths and
// never `text`, so a printer or a board house draws exactly these lines, whatever fonts the machine
// has, and the same text always gives the same numbers. Pure, like the rest of src/project-file/.

// The pen every stroke is drawn with: a line this wide, round at the ends, is the letter.
export const STROKE_WIDTH_MM = 0.15;

// A point of a stroke, in mm: x to the right from the text's left edge, y down from its top.
export type StrokePoint = [number, number];
// One pen-down stroke: the polyline through its points.
export type Stroke = StrokePoint[];

// A glyph as designed: on a grid of units, 6 high (the capitals' height, so y is 0 at the top and 6 on
// the baseline) and at most 4 wide.
type Design = {width: number; strokes: number[][][]};

const UNIT_MM = 0.25;
// The gap between one glyph and the next.
const GAP_UNITS = 2;
// The height of a capital at size 1.
export const GLYPH_HEIGHT_MM = 6 * UNIT_MM;

const O = [[1, 0], [3, 0], [4, 1], [4, 5], [3, 6], [1, 6], [0, 5], [0, 1], [1, 0]];
const P = [[0, 6], [0, 0], [3, 0], [4, 1], [4, 2], [3, 3], [0, 3]];

const DESIGNS: Record<string, Design> = {
  A: {width: 4, strokes: [[[0, 6], [0, 2], [2, 0], [4, 2], [4, 6]], [[0, 4], [4, 4]]]},
  B: {width: 4, strokes: [[[0, 6], [0, 0], [3, 0], [4, 1], [4, 2], [3, 3], [0, 3]], [[3, 3], [4, 4], [4, 5], [3, 6], [0, 6]]]},
  C: {width: 4, strokes: [[[4, 1], [3, 0], [1, 0], [0, 1], [0, 5], [1, 6], [3, 6], [4, 5]]]},
  D: {width: 4, strokes: [[[0, 0], [0, 6], [2, 6], [4, 4], [4, 2], [2, 0], [0, 0]]]},
  E: {width: 4, strokes: [[[4, 0], [0, 0], [0, 6], [4, 6]], [[0, 3], [3, 3]]]},
  F: {width: 4, strokes: [[[4, 0], [0, 0], [0, 6]], [[0, 3], [3, 3]]]},
  G: {width: 4, strokes: [[[4, 1], [3, 0], [1, 0], [0, 1], [0, 5], [1, 6], [3, 6], [4, 5], [4, 3], [2, 3]]]},
  H: {width: 4, strokes: [[[0, 0], [0, 6]], [[4, 0], [4, 6]], [[0, 3], [4, 3]]]},
  I: {width: 4, strokes: [[[1, 0], [3, 0]], [[2, 0], [2, 6]], [[1, 6], [3, 6]]]},
  J: {width: 4, strokes: [[[4, 0], [4, 5], [3, 6], [1, 6], [0, 5]]]},
  K: {width: 4, strokes: [[[0, 0], [0, 6]], [[4, 0], [0, 3], [4, 6]]]},
  L: {width: 4, strokes: [[[0, 0], [0, 6], [4, 6]]]},
  M: {width: 4, strokes: [[[0, 6], [0, 0], [2, 3], [4, 0], [4, 6]]]},
  N: {width: 4, strokes: [[[0, 6], [0, 0], [4, 6], [4, 0]]]},
  O: {width: 4, strokes: [O]},
  P: {width: 4, strokes: [P]},
  Q: {width: 4, strokes: [O, [[2, 4], [4, 6]]]},
  R: {width: 4, strokes: [P, [[2, 3], [4, 6]]]},
  S: {width: 4, strokes: [[[4, 1], [3, 0], [1, 0], [0, 1], [0, 2], [1, 3], [3, 3], [4, 4], [4, 5], [3, 6], [1, 6], [0, 5]]]},
  T: {width: 4, strokes: [[[0, 0], [4, 0]], [[2, 0], [2, 6]]]},
  U: {width: 4, strokes: [[[0, 0], [0, 5], [1, 6], [3, 6], [4, 5], [4, 0]]]},
  V: {width: 4, strokes: [[[0, 0], [2, 6], [4, 0]]]},
  W: {width: 4, strokes: [[[0, 0], [1, 6], [2, 3], [3, 6], [4, 0]]]},
  X: {width: 4, strokes: [[[0, 0], [4, 6]], [[4, 0], [0, 6]]]},
  Y: {width: 4, strokes: [[[0, 0], [2, 3], [4, 0]], [[2, 3], [2, 6]]]},
  Z: {width: 4, strokes: [[[0, 0], [4, 0], [0, 6], [4, 6]]]},
  "0": {width: 4, strokes: [O, [[1, 5], [3, 1]]]},
  "1": {width: 4, strokes: [[[1, 1], [2, 0], [2, 6]], [[1, 6], [3, 6]]]},
  "2": {width: 4, strokes: [[[0, 1], [1, 0], [3, 0], [4, 1], [4, 2], [0, 6], [4, 6]]]},
  "3": {width: 4, strokes: [[[0, 1], [1, 0], [3, 0], [4, 1], [4, 2], [3, 3], [2, 3]], [[3, 3], [4, 4], [4, 5], [3, 6], [1, 6], [0, 5]]]},
  "4": {width: 4, strokes: [[[3, 6], [3, 0], [0, 4], [4, 4]]]},
  "5": {width: 4, strokes: [[[4, 0], [0, 0], [0, 3], [3, 3], [4, 4], [4, 5], [3, 6], [1, 6], [0, 5]]]},
  "6": {width: 4, strokes: [[[4, 1], [3, 0], [1, 0], [0, 1], [0, 5], [1, 6], [3, 6], [4, 5], [4, 4], [3, 3], [0, 3]]]},
  "7": {width: 4, strokes: [[[0, 0], [4, 0], [1, 6]]]},
  "8": {width: 4, strokes: [[[1, 3], [0, 2], [0, 1], [1, 0], [3, 0], [4, 1], [4, 2], [3, 3], [1, 3], [0, 4], [0, 5], [1, 6], [3, 6], [4, 5], [4, 4], [3, 3]]]},
  "9": {width: 4, strokes: [[[0, 5], [1, 6], [3, 6], [4, 5], [4, 1], [3, 0], [1, 0], [0, 1], [0, 2], [1, 3], [4, 3]]]},
  "+": {width: 4, strokes: [[[0, 3], [4, 3]], [[2, 1], [2, 5]]]},
  "-": {width: 4, strokes: [[[0, 3], [4, 3]]]},
  ".": {width: 1, strokes: [[[0, 5.5], [0, 6]]]},
  "/": {width: 4, strokes: [[[0, 6], [4, 0]]]},
  "(": {width: 2, strokes: [[[2, 0], [1, 1], [1, 5], [2, 6]]]},
  ")": {width: 2, strokes: [[[0, 0], [1, 1], [1, 5], [0, 6]]]},
  "_": {width: 4, strokes: [[[0, 6], [4, 6]]]},
  "\u00b0": {width: 3, strokes: [[[1, 0], [2, 0], [3, 1], [2, 2], [1, 2], [0, 1], [1, 0]]]},
  "\u03a9": {width: 4, strokes: [[[0, 6], [1, 6], [1, 5], [0, 3], [0, 2], [1, 0], [3, 0], [4, 2], [4, 3], [3, 5], [3, 6], [4, 6]]]},
  "\u00b5": {width: 4, strokes: [[[0, 1], [0, 4], [1, 5], [3, 5], [4, 4]], [[4, 1], [4, 6]], [[0, 4], [0, 6]]]},
  " ": {width: 2, strokes: []},
};

// A glyph as it's drawn at size 1, in mm.
export interface StrokeGlyph {
  // The cell the strokes are within: from 0 to `width` across, 0 to GLYPH_HEIGHT_MM down.
  width: number;
  // How far on the next glyph starts: the cell and the gap after it.
  advance: number;
  strokes: readonly Stroke[];
}

export const GLYPHS: Readonly<Record<string, StrokeGlyph>> = Object.fromEntries(Object.entries(DESIGNS).map(([char, {width, strokes}]) => [char, {
  width: width * UNIT_MM,
  advance: (width + GAP_UNITS) * UNIT_MM,
  strokes: strokes.map(stroke => stroke.map(([x, y]): StrokePoint => [x * UNIT_MM, y * UNIT_MM])),
}]));

// Letters are capitals, and the Greek letters a unit or a resistor takes are the ones the font has.
const ALIASES: Record<string, string> = {"\u2126": "\u03a9", "\u03bc": "\u00b5"};

// The font's character for a character of text: a capital for a letter, the font's own Ω and µ for
// their lookalikes, else the character; undefined when the font has none (which is then only a space).
export function glyphChar(char: string): string | undefined {
  const mapped = ALIASES[char] ?? (char >= "a" && char <= "z" ? char.toUpperCase() : char);
  return GLYPHS[mapped] ? mapped : undefined;
}

const glyphOf = (char: string): StrokeGlyph => GLYPHS[glyphChar(char) ?? " "];

// How wide text is at a size (1 is a capital 1.5 mm high): its glyphs' advances added up, the gap after
// the last one included.
export function textWidth(text: string, size = 1): number {
  let width = 0;
  for (const char of text) width += glyphOf(char).advance;
  return width * size;
}

// The strokes that letter `text`, at a size, with the text's top-left corner at the origin (y down).
// Always the same numbers for the same text.
export function textStrokes(text: string, size = 1): Stroke[] {
  const strokes: Stroke[] = [];
  let x = 0;
  for (const char of text) {
    const glyph = glyphOf(char);
    for (const stroke of glyph.strokes) strokes.push(stroke.map(([px, py]): StrokePoint => [(x + px) * size, py * size]));
    x += glyph.advance;
  }
  return strokes;
}

// The strokes as the text looks in a mirror held against its right and left edges: each x becomes
// `width - x` (a point at −x about the middle of the text's own box, which is `width` across, textWidth()),
// each y stays. For the etch pattern's top copper, printed face down.
export function mirrorStrokes(strokes: readonly Stroke[], width: number): Stroke[] {
  return strokes.map(stroke => stroke.map(([x, y]): StrokePoint => [width - x, y]));
}

// Strokes as SVG path data, moved by (dx, dy), each number to six places without trailing zeros: one
// `M…L…` per stroke. Never a `<text>`.
export function strokePathData(strokes: readonly Stroke[], dx = 0, dy = 0): string {
  const n = (value: number) => String(Math.round(value * 1e6) / 1e6);
  return strokes.map(stroke => stroke.map(([x, y], i) => `${i ? "L" : "M"}${n(x + dx)} ${n(y + dy)}`).join("")).join("");
}
