// 2026-12-17: in Arabic the timeline's clips and the scrubber's marks counted from the right, while the pointer and the
// scroll position counted from the left, so a click went to the mirrored time. Time runs left to right in every language.
import { test, expect } from "bun:test";
import { readFile } from "node:fs/promises";
import { PreviewChrome } from "../src/client/preview/PreviewChrome.js";

const source = path => readFile(new URL(`../src/client/${path}`, import.meta.url), "utf8");

test("the timeline and the scrubber keep one left-to-right time axis; names keep their own direction", async () => {
  expect(await source("timeline/TimelineView.js")).toMatch(/<div class="tl-scroll" data-tl-scroll dir="ltr"/u);
  expect(await source("preview/PreviewChrome.js")).toMatch(/<div class="pc-scrub" data-pc-scrub dir="ltr"/u);
  expect(await source("timeline/timeline.css")).toMatch(/\.tl-label, \.tl-band span \{ unicode-bidi: plaintext; \}/u);
});

test("a popup opens at its button in every language", () => {
  const popup = { style: {} };
  const box = (right, top, bottom) => ({ getBoundingClientRect: () => ({ right, top, bottom, height: bottom - top }) });
  PreviewChrome.prototype.place.call({ root: box(1000, 0, 600) }, popup, box(900, 560, 590));
  expect(popup.style).toEqual({ right: "100px", insetBlockEnd: "48px", maxBlockSize: "544px" });
});
