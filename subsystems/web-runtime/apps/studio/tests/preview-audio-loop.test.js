// "from after s05 the background music stops". The plan's bed loops for the whole film (the render
// loops it), but the live preview seeked a 181.97 s bed to `in + (t - at)` and played silence past its end.
import { test, expect } from "bun:test";
import { readFile } from "node:fs/promises";
import { mediaTimeAt } from "../src/client/preview/curves.js";

test("regression: a looping bed wraps at its file's end; a one-shot clip does not", () => {
  const bed = { in: 0, loop: true };
  expect(mediaTimeAt(bed, 10, 181.97)).toBe(10);
  expect(mediaTimeAt(bed, 200, 181.97)).toBeCloseTo(18.03, 6);
  expect(mediaTimeAt(bed, 1000, 181.97)).toBeCloseTo(1000 - 5 * 181.97, 6);
  expect(mediaTimeAt({ in: 2 }, 200, 181.97)).toBe(202);
  expect(mediaTimeAt(bed, 200, NaN)).toBe(200); // length not known yet: as before until it loads
  expect(mediaTimeAt(bed, -1, 181.97)).toBe(0);
});

test("the live mixer places every sound clip through mediaTimeAt and loops the element", async () => {
  const src = await readFile(new URL("../src/client/preview/PreviewEngine.js", import.meta.url), "utf8");
  expect(src).toMatch(/const target = mediaTimeAt\(c, local, s\.el\.duration\)/);
  expect(src).toMatch(/s\.el\.loop = Boolean\(c\.loop\)/);
});
