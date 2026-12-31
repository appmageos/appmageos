import test from "node:test";
import assert from "node:assert/strict";
import { pageText } from "../src/client/components/pdf/PdfText.js";

// Where words are on a PDF page. A file's own font often has no space: the space then comes from a font of the computer.

/** Letters are half as wide as the font is high; `space` is that of the computer's font. */
const measured = space => text => [...text].reduce((sum, letter) => sum + (letter === " " ? space : 0.5), 0);
const item = (str, width) => ({ str, width, height: 12, transform: [12, 0, 0, 12, 72, 700], fontName: "own" });
const stops = (str, width, measure) => { const [piece] = pageText({ items: [item(str, width)] }, measure).pieces; return Array.from({ length: str.length + 1 }, (_, index) => Math.round(piece.stopAt(index) * 100) / 100); };

test("words stand where the file has them, whatever the width of the computer's own space", () => {
  // "ab cd" with a space of a quarter: 4 letters of 6 points and one space of 3
  for (const space of [0.25, 0.32, 0.6]) assert.deepEqual(stops("ab cd", 27, measured(space)), [0, 6, 12, 15, 21, 27], String(space));
});

test("a line with stretched spaces, one without any, and a font that is not the file's", () => {
  assert.deepEqual(stops("ab cd", 30, measured(0.25)), [0, 6, 12, 18, 24, 30]);
  assert.deepEqual(stops("abc", 18, measured(0.25)), [0, 6, 12, 18]);
  assert.deepEqual(stops("ab cd", 15, measured(0.5)), [0, 3, 6, 9, 12, 15], "too wide letters: all in proportion");
  assert.deepEqual(stops("ab cd", 10), [0, 2, 4, 6, 8, 10], "nothing to measure with");
});
