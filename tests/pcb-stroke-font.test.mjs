import assert from "node:assert/strict";
import {after, test} from "node:test";
import {createServer} from "vite";

const vite = await createServer({configFile: false, server: {middlewareMode: true, hmr: false, watch: {ignored: "**/*"}}, optimizeDeps: {disabled: true}});
after(() => vite.close());
const {GLYPH_HEIGHT_MM, GLYPHS, glyphChar, mirrorStrokes, STROKE_WIDTH_MM, strokePathData, textStrokes, textWidth} =
  await vite.ssrLoadModule("/src/project-file/pcb/stroke-font.ts");

// Every character the issue names, as text: A-Z, 0-9 and + - . / ( ) _ ° Ω µ.
const CHARS = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+-./()_", "\u00b0", "\u03a9", "\u00b5"];

test("The font has the glyphs it says, each a set of polylines in mm inside its own cell, drawn with a 0.15 mm pen", () => {
  assert.equal(STROKE_WIDTH_MM, 0.15);
  for (const char of CHARS) {
    const glyph = GLYPHS[char];
    assert.ok(glyph, `a glyph for ${JSON.stringify(char)}`);
    assert.ok(glyph.strokes.length > 0, `${char} has strokes`);
    assert.ok(glyph.advance > glyph.width && glyph.width > 0, `${char}: a cell, then a gap before the next glyph`);
    for (const stroke of glyph.strokes) {
      assert.ok(stroke.length >= 2, `${char}: a stroke is a line, so at least two points`);
      for (const [x, y] of stroke) {
        assert.ok(Number.isFinite(x) && Number.isFinite(y));
        assert.ok(x >= 0 && x <= glyph.width, `${char}: x ${x} is within 0 to ${glyph.width}`);
        assert.ok(y >= 0 && y <= GLYPH_HEIGHT_MM, `${char}: y ${y} is within 0 to ${GLYPH_HEIGHT_MM}`);
      }
      assert.ok(stroke.some(([x, y], i) => i && (x !== stroke[0][0] || y !== stroke[0][1])), `${char}: a stroke that goes somewhere`);
    }
  }
  // A space has a width and no stroke.
  assert.deepEqual(GLYPHS[" "].strokes, []);
  // A capital is 1.5 mm tall, with a 0.15 mm pen: a stroke is a tenth of the letter.
  assert.equal(GLYPH_HEIGHT_MM, 1.5);
  // Letters are the capitals' (so lower case is no other glyph), and the ohm and micro signs' lookalikes are the font's own.
  assert.equal(glyphChar("r"), "R");
  assert.equal(glyphChar("\u2126"), "\u03a9");
  assert.equal(glyphChar("\u03bc"), "\u00b5");
  assert.equal(glyphChar("\u00b5"), "\u00b5");
  assert.equal(glyphChar("~"), undefined);
});

test("The same text always gives the same strokes and the same path data; no text element is ever made", () => {
  for (const text of ["R12", "TOP", "10K\u03a9 (1%)", "C1 100 \u00b5F", "GND-5V_3.3V/2", "+12V", "45\u00b0", ""]) {
    const a = textStrokes(text, 1.5);
    const b = textStrokes(text, 1.5);
    assert.deepEqual(a, b);
    assert.equal(JSON.stringify(a), JSON.stringify(b));
    assert.equal(strokePathData(a, 1.25, 3), strokePathData(b, 1.25, 3));
    assert.match(strokePathData(a), /^(M-?[\d.]+ -?[\d.]+(L-?[\d.]+ -?[\d.]+)*)*$/, "move and line commands, no text");
  }
  // Strokes are what the glyphs hold, moved along by the glyphs before them.
  const [first] = textStrokes("I");
  assert.deepEqual(first, GLYPHS.I.strokes[0]);
  const second = textStrokes("II")[3];
  assert.deepEqual(second, GLYPHS.I.strokes[0].map(([x, y]) => [x + GLYPHS.I.advance, y]));
  // A size scales every number.
  assert.deepEqual(textStrokes("R1", 2), textStrokes("R1").map(stroke => stroke.map(([x, y]) => [x * 2, y * 2])));
  // A label is moved by path data's offset, and a number is short.
  assert.equal(strokePathData([[[0, 0], [1 / 3, 2]]], 10, 0), "M10 0L10.333333 2");
  assert.equal(strokePathData(textStrokes("")), "");
});

test("A text is as wide as its glyphs' advances together, at any size", () => {
  const advance = char => GLYPHS[char].advance;
  assert.equal(textWidth("R12"), advance("R") + advance("1") + advance("2"));
  assert.equal(textWidth("R12", 2), 2 * textWidth("R12"));
  assert.equal(textWidth(""), 0);
  assert.equal(textWidth("r12"), textWidth("R12"));
  // A character the font has no glyph for takes a space's width and draws nothing.
  assert.equal(textWidth("~"), advance(" "));
  assert.deepEqual(textStrokes("~"), []);
  assert.deepEqual(textStrokes("A~"), textStrokes("A"));
  for (const char of CHARS) {
    const [stroke] = textStrokes(char);
    assert.equal(textWidth(char), GLYPHS[char].advance);
    assert.ok(Math.max(...textStrokes(char).flat().map(([x]) => x)) <= textWidth(char));
    assert.ok(stroke.length >= 2);
  }
});

test("Mirroring maps each x to its place in a mirror held to the text's own box and leaves y alone", () => {
  for (const text of ["TOP", "BOTTOM", "R12", "1.27 mm".toUpperCase()]) {
    const width = textWidth(text);
    const strokes = textStrokes(text);
    const mirrored = mirrorStrokes(strokes, width);
    assert.equal(mirrored.length, strokes.length);
    strokes.forEach((stroke, i) => stroke.forEach(([x, y], j) => {
      assert.equal(mirrored[i][j][0], width - x, "x goes to −x about the middle of the box");
      assert.equal(mirrored[i][j][1], y, "y stays");
    }));
    // The box maps onto itself: what's left of the middle is right of it, and twice is no mirror at all.
    const xs = strokes.flat().map(([x]) => x), mirroredXs = mirrored.flat().map(([x]) => x);
    assert.equal(Math.min(...mirroredXs), width - Math.max(...xs));
    assert.equal(Math.max(...mirroredXs), width - Math.min(...xs));
    assert.deepEqual(mirrorStrokes(mirrored, width), strokes);
    // It reads as it does in a mirror: the order of the strokes and of each one's points is kept.
    assert.deepEqual(mirrored.map(stroke => stroke.length), strokes.map(stroke => stroke.length));
  }
  // The input isn't changed.
  const strokes = textStrokes("R");
  const copy = JSON.stringify(strokes);
  mirrorStrokes(strokes, textWidth("R"));
  assert.equal(JSON.stringify(strokes), copy);
});
