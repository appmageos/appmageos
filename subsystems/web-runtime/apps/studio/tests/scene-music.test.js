// A scene can set the music bed under it (`music` on presentation.scenes): a scene that carries its own music (a
// finished video playing, showcase s09d) mutes the global bed, then the bed comes back for the next scene.
import { test, expect } from "bun:test";
import { compile } from "../src/server/engine/Compiler.js";
import { createDefaultRegistry } from "../src/server/engine/plugins/builtins.js";
import { TimelineSceneSchema } from "../src/server/engine/schemas.js";
import { envelopeDb, sceneMusic, SCENE_MUSIC } from "../src/server/render/AudioDesign.js";

const lic = { id: "own" };
const state = music => ({
  document: { id: "d", title: "D", fps: 30, formats: [{ id: "wide", width: 640, height: 360 }], style: { locale: "en" }, outputs: [] },
  assets: { assets: [
    { id: "v", kind: "video", media: "media/v.mp4", facts: { duration: 60 }, license: lic, stale: false },
    { id: "bed", kind: "audio", media: "media/bed.m4a", facts: { duration: 120 }, license: lic, stale: false },
  ] },
  structure: { scenes: [] },
  presentation: {
    tracks: [
      { id: "t", kind: "video", muted: false, effects: [], clips: [
        { id: "a", asset: "asset:v", at: 0, in: 0, out: 10, effects: [] },
        { id: "b", asset: "asset:v", at: 10, in: 10, out: 20, effects: [] },
        { id: "c", asset: "asset:v", at: 20, in: 20, out: 30, effects: [] },
      ] },
      { id: "music", kind: "audio", role: "music", muted: false, effects: [], clips: [{ id: "m", asset: "asset:bed", at: 0, loop: true, effects: [{ plugin: "bed", params: { sections: "none", fadeIn: 0, fadeOut: 0 } }] }] },
    ],
    captions: { from: "none" }, overrides: {},
    scenes: [{ id: "one", at: 0 }, { id: "two", start: { clip: "b" }, ...(music ? { music } : {}) }, { id: "three", start: { clip: "c" } }],
  },
});

/** The bed's gain in dB at timeline time t, read back from the volume expression the plan carries. */
function bedDbAt(plan, t) {
  const bed = plan.audio.find(a => a.clipId === "m");
  const expr = bed.filters.find(f => f.startsWith("volume="));
  if (!expr) return 0;
  const body = /pow\(10,\((.*)\)\/20\)/.exec(expr)[1];
  // evaluate the ffmpeg expression with JavaScript equivalents
  const fn = new Function("t", "PI", "if_", "between", "clip", "cos", `return ${body.replace(/\bif\(/g, "if_(")};`);
  return fn(t - bed.at, Math.PI, (c, a, b) => (c ? a : b), (x, lo, hi) => (x >= lo && x <= hi ? 1 : 0), (x, lo, hi) => Math.min(hi, Math.max(lo, x)), Math.cos);
}

test("a scene that mutes the bed: down for the scene, easing back for the next", () => {
  const registry = createDefaultRegistry();
  const plan = compile(state("mute"), registry);
  expect(plan.scenes.find(s => s.id === "two").music).toBe("mute");
  expect(sceneMusic(plan)).toEqual([{ scene: "two", start: 10, end: 20, db: SCENE_MUSIC.mute, fade: SCENE_MUSIC.fade }]);
  expect(bedDbAt(plan, 5)).toBeCloseTo(0, 3);
  expect(bedDbAt(plan, 15)).toBeCloseTo(-60, 3);
  expect(bedDbAt(plan, 9.7)).toBeLessThan(-5); // easing down before the scene
  expect(bedDbAt(plan, 25)).toBeCloseTo(0, 3);
  expect(plan.audio.find(a => a.clipId === "m").design[0].scenes).toBe(1);
});

test("duck and an explicit level; no setting leaves the bed alone", () => {
  const registry = createDefaultRegistry();
  expect(bedDbAt(compile(state("duck"), registry), 15)).toBeCloseTo(-12, 3);
  expect(bedDbAt(compile(state({ db: -20, fade: 1 }), registry), 15)).toBeCloseTo(-20, 3);
  expect(bedDbAt(compile(state(null), registry), 15)).toBeCloseTo(0, 3);
  expect(() => TimelineSceneSchema.parse({ id: "x", at: 0, music: "loud" })).toThrow();
  expect(TimelineSceneSchema.parse({ id: "x", at: 0, music: { db: -30 } }).music).toEqual({ db: -30, fade: 0.6 });
});
