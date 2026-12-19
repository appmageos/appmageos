// Caption contrast at the glyph edge (qa/checks/captioncontrast.js): white words straight over a light take fail,
// the same words with a dark outline (the karaoke plate "none") or a plate pass. Synthetic frames: a caption layer
// (RGBA) is composited over a dark or a light picture exactly as the render lays it over the take.
import { test, expect } from "bun:test";
import { glyphEdgeContrast, captionSamples, captioncontrast } from "../src/server/qa/checks/captioncontrast.js";
import { CHECKS } from "../src/server/qa/QaGate.js";

const W = 120, H = 60;
/** A caption layer: three white strokes, with an outline of `outline` px (0 = none) or a plate behind them. */
function captionLayer({ outline = 0, plate = false } = {}) {
  const d = new Uint8Array(W * H * 4);
  const glyph = (x, y) => (y >= 20 && y < 40 && [20, 50, 80].some(s => x >= s && x < s + 8));
  const near = (x, y, r) => { for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) if (glyph(x + dx, y + dy)) return true; return false; };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4;
    if (glyph(x, y)) d.set([255, 255, 255, 255], i);
    else if (outline && near(x, y, outline)) d.set([0, 0, 0, 230], i);
    else if (plate && y >= 12 && y < 48 && x >= 10 && x < 110) d.set([8, 9, 12, 214], i);
  }
  return { width: W, height: H, data: d };
}
const picture = level => ({ width: W, height: H, data: new Uint8Array(W * H * 3).fill(level) });
/** The layer over the picture, alpha-blended (what the render shows). */
function composite(layer, pic) {
  const out = new Uint8Array(W * H * 3);
  for (let k = 0; k < W * H; k++) {
    const a = layer.data[k * 4 + 3] / 255;
    for (let c = 0; c < 3; c++) out[k * 3 + c] = Math.round(layer.data[k * 4 + c] * a + pic.data[k * 3 + c] * (1 - a));
  }
  return { width: W, height: H, data: out };
}

test("white words over a light take fail; an outline or a plate passes; over a dark take all pass", () => {
  const bare = captionLayer(), outlined = captionLayer({ outline: 3 }), plated = captionLayer({ plate: true });
  const light = picture(235), dark = picture(20);
  expect(glyphEdgeContrast(bare, composite(bare, light)).ratio).toBeLessThan(1.5);
  expect(glyphEdgeContrast(outlined, composite(outlined, light)).ratio).toBeGreaterThanOrEqual(4.5);
  expect(glyphEdgeContrast(plated, composite(plated, light)).ratio).toBeGreaterThanOrEqual(4.5);
  expect(glyphEdgeContrast(bare, composite(bare, dark)).ratio).toBeGreaterThanOrEqual(4.5);
  expect(glyphEdgeContrast({ width: W, height: H, data: new Uint8Array(W * H * 4) }, light)).toBe(null);
});

test("the check fails a cue under 4.5:1 with its clip, samples only shown captions, and skips without a render", async () => {
  expect(CHECKS.map(c => c.id)).toContain("captioncontrast");
  const layers = [
    { clipId: "caption-1", trackId: "captions", type: "overlay", template: "caption-karaoke", at: 1, duration: 2, params: { text: "over the window", plate: "none" } },
    { clipId: "caption-2", trackId: "captions", type: "overlay", template: "caption-karaoke", at: 4, duration: 2, params: { text: "over the dark", plate: "none" } },
    { clipId: "caption-3", trackId: "captions", type: "overlay", template: "caption-karaoke", at: 7, duration: 2, params: { text: "turned off" }, off: [[7, 9]] },
  ];
  const plan = { duration: 10, fps: 30, scenes: [], layers };
  expect(captionSamples(plan).map(s => s.layer.clipId)).toEqual(["caption-1", "caption-2"]);
  expect((await captioncontrast.run({ plan, options: {} })).skipped).toMatch(/no render/);
  const bare = captionLayer();
  const captionFrames = async ({ layer }) => ({ overlay: bare, picture: composite(bare, picture(layer.clipId === "caption-1" ? 235 : 20)) });
  const r = await captioncontrast.run({ plan, captionFrames, options: {} });
  expect(r.findings.map(f => [f.severity, f.clip])).toEqual([["fail", "caption-1"]]);
  expect(r.meta.cues).toBe(2);
});
