// Render settings (render/RenderSettings.js: the best output by default, each choice can be turned
// off): motion blur on, envelope ducking (measured better than the sidechain: no pumping), two-pass master; per
// render (exporter) and per document (presentation.render), the render's wins.
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDefaultRegistry } from "../src/server/engine/plugins/builtins.js";
import { compile } from "../src/server/engine/Compiler.js";
import { PresentationSchema } from "../src/server/engine/schemas.js";
import { OfflineRenderer } from "../src/server/render/OfflineRenderer.js";
import { buildFfmpegArgs } from "../src/server/render/FfmpegGraph.js";
import { RENDER_SETTINGS, DUCK_ENVELOPE_DB, applyRenderSettings, withDocumentSettings, changedSettings, renderSettings } from "../src/server/render/RenderSettings.js";

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
const registry = createDefaultRegistry();
const lic = { id: "own" };
const state = ({ render, music = {} } = {}) => ({
  document: { id: "d", title: "D", fps: 30, formats: [{ id: "wide", width: 320, height: 180 }], style: { locale: "en" }, outputs: [] },
  assets: { assets: [
    { id: "rec", kind: "video", media: "media/r.mp4", facts: { duration: 10, hasAudio: false }, license: lic },
    { id: "vo", kind: "audio", media: "media/vo.wav", facts: { duration: 4 }, license: lic },
    { id: "music", kind: "audio", media: "media/m.wav", facts: { duration: 60 }, license: lic },
  ] },
  structure: { scenes: [] },
  presentation: { tracks: [
    { id: "v", kind: "video", clips: [{ id: "c1", asset: "asset:rec", at: 0, in: 0, out: 8, effects: [{ plugin: "motion-blur", params: {} }],
      camera: [{ t: 0, zoom: 1, x: 0.5, y: 0.5 }, { t: 2, zoom: 1.5, x: 0.4, y: 0.4 }] }], effects: [] },
    { id: "n", kind: "audio", role: "narration", clips: [{ id: "n1", asset: "asset:vo", at: 2, effects: [] }], effects: [] },
    { id: "m", kind: "audio", role: "music", clips: [{ id: "m1", asset: "asset:music", at: 0, duration: 8, effects: [{ plugin: "duck", params: {} }], ...music }], effects: [] },
  ], captions: { from: "none" }, overrides: {}, ...(render ? { render } : {}) },
});
const renderer = new OfflineRenderer({ registry, isolate: false });
const planOf = (exporter = {}, s = state()) => renderer.prepare(s, { exporter }).plan;
const graphOf = (plan, exporter = {}) => buildFfmpegArgs(plan, { mediaPath: r => `/doc/${r}`, overlayPath: () => "", out: "/o.mp4", exporter }).join(" ");

describe("defaults are the best output", () => {
  test("motion blur on, envelope ducking, two-pass master", () => {
    expect(RENDER_SETTINGS).toEqual({ motionBlur: true, ducking: "envelope", master: "two-pass" });
    const p = registry.parseParams("mp4", {});
    expect(renderSettings(p)).toEqual(RENDER_SETTINGS);
  });

  test("by default a duck clip goes down by the envelope, not a compressor (it pumped in word gaps)", () => {
    const plan = planOf();
    const m = plan.audio.find(a => a.clipId === "m1");
    expect(m.duck).toBeNull();
    expect(m.ducking).toBe("envelope");
    expect(m.envelope).toEqual([expect.objectContaining({ kind: "duck", db: -DUCK_ENVELOPE_DB, s: 2, e: 6 })]);
    const g = graphOf(plan);
    expect(g).not.toContain("sidechaincompress");
    expect(g).toContain("volume='pow(10,");
    expect(g).toContain("tmix="); // motion blur rendered
  });

  test("each can be turned off: sidechain ducking, no motion blur, no master", () => {
    const side = planOf({ ducking: "sidechain" });
    expect(side.audio.find(a => a.clipId === "m1").duck).toMatchObject({ ratio: 8 });
    expect(graphOf(side)).toContain("sidechaincompress");
    const sharp = planOf({ motionBlur: false });
    expect(sharp.layers.find(l => l.clipId === "c1").motionBlur).toBeUndefined();
    expect(graphOf(sharp)).not.toContain("tmix=");
    expect(graphOf(planOf(), { master: "two-pass" })).toContain("loudnorm=");
    expect(graphOf(planOf(), { master: "off" })).not.toContain("loudnorm=");
  });

  test("a setting is part of the plan, so parts and mixes made under another are never reused", () => {
    expect(renderer.prepare(state(), { exporter: { motionBlur: false } }).key).not.toBe(renderer.prepare(state(), { exporter: {} }).key);
    expect(JSON.stringify(planOf({ ducking: "sidechain" }).audio)).not.toBe(JSON.stringify(planOf().audio));
  });
});

describe("document settings", () => {
  test("presentation.render is valid and optional", () => {
    expect(PresentationSchema.safeParse({ tracks: [], render: { motionBlur: false, ducking: "sidechain", master: "off" } }).success).toBe(true);
    expect(PresentationSchema.safeParse({ tracks: [], render: { motionBlur: "no" } }).success).toBe(false);
    expect(PresentationSchema.safeParse({ tracks: [] }).success).toBe(true);
  });
  test("the document's settings apply; a render's own exporter wins", () => {
    const s = state({ render: { motionBlur: false, ducking: "sidechain" } });
    expect(withDocumentSettings(s, {})).toEqual({ motionBlur: false, ducking: "sidechain" });
    expect(withDocumentSettings(s, { motionBlur: true })).toEqual({ motionBlur: true, ducking: "sidechain" });
    expect(registry.parseParams("mp4", withDocumentSettings(s, {}))).toMatchObject({ motionBlur: false, ducking: "sidechain", master: "two-pass" });
  });
  test("only changed settings key the preview's plan", () => {
    expect(changedSettings(registry.parseParams("mp4", {}))).toEqual({});
    expect(changedSettings({ ducking: "sidechain", motionBlur: true })).toEqual({ ducking: "sidechain" });
  });
  test("applying settings to a compiled plan matches prepare()", () => {
    const plan = applyRenderSettings(compile(state(), registry), {});
    expect(plan.audio.find(a => a.clipId === "m1").envelope).toEqual(planOf().audio.find(a => a.clipId === "m1").envelope);
  });
});

describe.skipIf(!hasFfmpeg)("ducking, measured (real ffmpeg)", () => {
  // speech-like: a tone gated into syllables (a word gap every 500 ms) from 2 s to 6 s, over a steady music tone
  let dir;
  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "duck-test-"));
    await import("node:fs/promises").then(fs => fs.mkdir(path.join(dir, "media")));
    spawnSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "sine=f=180:d=4,volume='0.7*gt(sin(2*PI*t*2)+0.2,0)':eval=frame", "-ac", "1", "-ar", "48000", path.join(dir, "media/vo.wav")]);
    spawnSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "sine=f=440:d=60", "-ac", "2", "-ar", "48000", path.join(dir, "media/m.wav")]);
  }, 60000);
  afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

  // the music's level (dB) per 50 ms window over the speech, from the mix minus the speech alone
  const musicLevels = async (plan, name) => {
    const render = async (p, n) => {
      const out = path.join(dir, `${n}.f32`);
      const args = buildFfmpegArgs({ ...p, layers: [] }, { mediaPath: r => path.join(dir, r), overlayPath: () => "", out: path.join(dir, `${n}.wav`), streams: "a", premaster: true });
      expect(spawnSync("ffmpeg", args).status).toBe(0);
      spawnSync("ffmpeg", ["-loglevel", "error", "-y", "-i", path.join(dir, `${n}.wav`), "-ac", "1", "-ar", "8000", "-f", "f32le", out]);
      const b = await readFile(out);
      return new Float32Array(b.buffer, b.byteOffset, b.length / 4);
    };
    const mix = await render(plan, name), speech = await render({ ...plan, audio: plan.audio.filter(a => a.role !== "music") }, `${name}-speech`);
    const out = [];
    for (let i = 2.5 * 8000; i + 400 <= 5.8 * 8000; i += 400) {
      let a = 0, s = 0;
      for (let k = i; k < i + 400; k++) { const m = mix[k] - speech[k]; a += m * m; s += speech[k] * speech[k]; }
      out.push({ music: 10 * Math.log10(a / 400 + 1e-12), speech: 10 * Math.log10(s / 400 + 1e-12) });
    }
    return out;
  };
  const gapRise = levels => {
    const mean = xs => xs.reduce((a, b) => a + b, 0) / xs.length;
    return mean(levels.filter(l => l.speech < -60).map(l => l.music)) - mean(levels.filter(l => l.speech > -30).map(l => l.music));
  };

  test("the envelope holds the music steady through word gaps; the sidechain swells in them", async () => {
    const env = gapRise(await musicLevels(planOf(), "env"));
    const side = gapRise(await musicLevels(planOf({ ducking: "sidechain" }), "side"));
    expect(Math.abs(env)).toBeLessThan(0.5);
    expect(side).toBeGreaterThan(2);
  }, 120000);
});
