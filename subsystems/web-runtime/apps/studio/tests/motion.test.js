// Motion primitives: easing/keyframe sampling (pure) and a real render that
// measures pixels where transform, keyframes, opacity and camera should put them.
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { easeAt, sampleAt, expressionFor, frameSamples, animates, EASES } from "../src/server/render/Motion.js";
import { runProcess, probeMedia } from "../src/server/render/MediaProbe.js";
import { OfflineRenderer } from "../src/server/render/OfflineRenderer.js";
import { StudioDocument } from "../src/server/engine/StudioDocument.js";
import { compile } from "../src/server/engine/Compiler.js";
import { createDefaultRegistry } from "../src/server/engine/plugins/builtins.js";

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

describe("Motion helpers", () => {
  test("every ease starts at 0 and ends at 1; in-out is symmetric", () => {
    for (const e of EASES) { expect(easeAt(e, 0)).toBeCloseTo(0, 6); expect(easeAt(e, 1)).toBeCloseTo(1, 6); }
    expect(easeAt("in-out", 0.5)).toBeCloseTo(0.5, 6);
    expect(easeAt("back-out", 0.8)).toBeGreaterThan(1); // overshoot
  });
  test("sampling holds before the first key and after the last", () => {
    const keys = [{ t: 1, opacity: 0, ease: "linear" }, { t: 3, opacity: 1, ease: "linear" }];
    expect(sampleAt(keys, k => k.opacity, 0, 9)).toBe(0);
    expect(sampleAt(keys, k => k.opacity, 2, 9)).toBeCloseTo(0.5, 6);
    expect(sampleAt(keys, k => k.opacity, 5, 9)).toBe(1);
    expect(sampleAt([], k => k.opacity, 2, 9)).toBe(9);
  });
  test("expressions collapse to constants; commands only where values change", () => {
    expect(expressionFor([{ t: 0, zoom: 2 }, { t: 1, zoom: 2 }], k => k.zoom, "t", 1)).toBe("2");
    expect(animates([{ t: 0, zoom: 2 }, { t: 1, zoom: 2 }], k => k.zoom)).toBe(false);
    const s = frameSamples([{ t: 0, opacity: 1 }, { t: 0.5, opacity: 0, ease: "linear" }], k => k.opacity, { duration: 2, fps: 10, fallback: 1 });
    expect(s[0]).toEqual({ t: 0, v: 1 });
    expect(s.at(-1)).toEqual({ t: 0.5, v: 0 });
    expect(s.length).toBe(6);
  });
});

describe("compile: resolved motion", () => {
  const state = (clip) => ({
    document: { id: "d", title: "D", fps: 30, formats: [{ id: "wide", width: 1920, height: 1080 }], style: { locale: "en" }, outputs: [] },
    assets: { assets: [{ id: "img", kind: "image", media: "media/a.png", sha256: "x", facts: { width: 100, height: 100 } }] },
    structure: { scenes: [] },
    presentation: { tracks: [{ id: "v", kind: "video", muted: false, effects: [], clips: [{ id: "c", asset: "asset:img", at: 0, duration: 2, effects: [], ...clip }] }],
      captions: { from: "none", template: "captions", burnIn: true }, overrides: {} },
  });
  const registry = createDefaultRegistry();
  test("content is rendered at the largest keyframed box; radius in pixels", () => {
    const plan = compile(state({ transform: { box: { x: 0.1, y: 0.1, w: 0.25, h: 0.25 }, radius: 0.5 },
      keyframes: [{ t: 0, box: { x: 0.1, y: 0.1, w: 0.25, h: 0.25 } }, { t: 1, box: { x: 0.2, y: 0.2, w: 0.5, h: 0.5 } }] }), registry);
    expect(plan.layers[0].motion.content).toEqual({ w: 960, h: 540 });
    expect(plan.layers[0].motion.radius).toBe(270);
  });
  test("plain clips keep the simple path; shape changes and late keyframes are reported", () => {
    expect(compile(state({}), registry).layers[0].motion).toBeUndefined();
    expect(() => compile(state({ keyframes: [{ t: 0, box: { x: 0, y: 0, w: 0.5, h: 0.5 } }, { t: 3, box: { x: 0, y: 0, w: 0.5, h: 0.25 } }] }), registry))
      .toThrow(/change shape[\s\S]*after the clip ends|after the clip ends[\s\S]*change shape/);
  });
});

describe.skipIf(!hasFfmpeg)("motion render (real ffmpeg)", () => {
  let dir, frames = {};
  const W = 640, H = 360;
  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "studio-motion-"));
    const gen = (args, out) => runProcess("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args, path.join(dir, out)]);
    await gen(["-f", "lavfi", "-i", `color=c=red:s=${W}x${H}:d=1`, "-frames:v", "1"], "red.png");
    await gen(["-f", "lavfi", "-i", "color=c=lime:s=400x400:d=1", "-frames:v", "1"], "green.png");
    // left half blue, right half yellow
    await gen(["-f", "lavfi", "-i", `color=c=blue:s=${W}x${H}:d=1`, "-f", "lavfi", "-i", `color=c=yellow:s=${W / 2}x${H}:d=1`,
      "-filter_complex", `[0][1]overlay=${W / 2}:0`, "-frames:v", "1"], "halves.png");

    const registry = createDefaultRegistry();
    const doc = await StudioDocument.create(path.join(dir, "m.amstudio"), { title: "M", formats: [{ id: "small", width: W, height: H }] }, { registry });
    for (const [f, id] of [["red.png", "bg"], ["green.png", "pip"], ["halves.png", "halves"]]) {
      const p = await probeMedia(path.join(dir, f));
      await doc.importMedia(path.join(dir, f), { id, kind: p.kind, facts: p.facts, license: { id: "test" }, registry });
    }
    await doc.patch([{ op: "replace", path: "/presentation/tracks", value: [
      { id: "base", kind: "video", clips: [
        { id: "bg", asset: "asset:bg", at: 0, duration: 4 },
      ] },
      { id: "top", kind: "video", clips: [
        // 0–2 s: a square PiP, circular, with a shadow, sliding right (linear) and fading in
        { id: "pip", asset: "asset:pip", at: 0, duration: 2, fit: "cover",
          transform: { box: { x: 0.1, y: 0.2, w: 0.25, h: 0.25 * W / H }, radius: 0.5, shadow: { blur: 0.02, opacity: 0.6, y: 0.01 } },
          keyframes: [
            { t: 0, box: { x: 0.1, y: 0.2, w: 0.25, h: 0.25 * W / H }, opacity: 0 },
            { t: 1, box: { x: 0.6, y: 0.2, w: 0.25, h: 0.25 * W / H }, opacity: 1, ease: "linear" },
          ] },
        // 2–4 s: full-frame halves image with the camera zooming 2× onto the yellow half
        { id: "cam", asset: "asset:halves", at: 2, duration: 2,
          camera: [{ t: 0, zoom: 1, x: 0.5, y: 0.5 }, { t: 1, zoom: 2, x: 0.75, y: 0.5, ease: "out" }] },
      ] },
    ] }], { registry });
    const r = await new OfflineRenderer({ registry, displayFactory: () => { throw new Error("no overlays"); } })
      .render(doc, await doc.state(registry), { exporter: { preset: "veryfast", crf: 10 } });
    const out = path.join(doc.dir, r.file);
    for (const t of [0.5, 1.5, 2.0, 3.5]) {
      const f = path.join(dir, `f${t}.rgb`);
      await runProcess("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-ss", String(t), "-i", out, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", f]);
      frames[t] = await readFile(f);
    }
  }, 120000);
  afterAll(async () => { if (process.env.STUDIO_KEEP_TEST_OUTPUT) console.info(dir); else await rm(dir, { recursive: true, force: true }); });

  const px = (t, x, y) => { const b = frames[t]; const o = (Math.round(y) * W + Math.round(x)) * 3; return [b[o], b[o + 1], b[o + 2]]; };
  const isGreen = ([r, g, b]) => g > 180 && r < 90 && b < 90;
  const isRed = ([r, g, b]) => r > 180 && g < 90 && b < 90;
  const size = 0.25 * W; // 160 px square

  test("keyframed box: at 1.5 s the PiP sits at its final position, fully opaque", () => {
    const x0 = 0.6 * W, y0 = 0.2 * H;
    expect(isGreen(px(1.5, x0 + size / 2, y0 + size / 2))).toBe(true);
    expect(isRed(px(1.5, 0.1 * W + size / 2, y0 + size / 2))).toBe(true); // old position is empty
  });
  test("rounded (circle) corners and a shadow below", () => {
    const x0 = 0.6 * W, y0 = 0.2 * H;
    expect(isGreen(px(1.5, x0 + 4, y0 + 4))).toBe(false);          // corner cut away
    expect(isGreen(px(1.5, x0 + size / 2, y0 + 4))).toBe(true);    // top edge centre kept
    const below = px(1.5, x0 + size / 2, y0 + size + 3), clear = px(1.5, x0 + size / 2, H - 10);
    expect(below[0]).toBeLessThan(clear[0] - 25);                  // darker red just under it (shadow)
    expect(isRed(px(1.5, x0 + size / 2, y0 + size + 40))).toBe(true); // shadow fades out
  });
  test("linear keyframes: halfway in time is halfway in position and opacity", () => {
    const xMid = (0.1 + 0.25) * W, y0 = 0.2 * H;                   // x moves 0.1 → 0.6; at 0.5 s: 0.35
    const c = px(0.5, xMid + size / 2, y0 + size / 2);
    expect(c[1]).toBeGreaterThan(90); expect(c[1]).toBeLessThan(170); // ~50% green over red
    expect(c[0]).toBeGreaterThan(90); expect(c[0]).toBeLessThan(170);
  });
  test("camera: starts wide (both halves), ends zoomed onto the yellow half", () => {
    const left = px(2.0, 20, H / 2), right = px(2.0, W - 20, H / 2);
    expect(left[2]).toBeGreaterThan(180);                          // blue visible at start
    expect(right[0] > 180 && right[1] > 180).toBe(true);           // yellow
    for (const x of [20, W / 2, W - 20]) {
      const p = px(3.5, x, H / 2);
      expect(p[0] > 180 && p[1] > 180 && p[2] < 90).toBe(true);    // all yellow after zoom
    }
  });
});
