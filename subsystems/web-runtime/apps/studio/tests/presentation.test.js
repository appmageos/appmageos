// Presentation layer: caption styles, two-clip transitions, speed ramps and the brand kit.
import { describe, test, expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createDefaultRegistry } from "../src/server/engine/plugins/builtins.js";
import { loadTemplateLibrary } from "../src/server/engine/plugins/library.js";
import { compile, CompileError } from "../src/server/engine/Compiler.js";
import { styleCues, cueWords, cueReport, CAPTION_STYLES, PAUSE_BREAK } from "../src/server/engine/CaptionStyles.js";
import { transitionSpan, expandTransitions } from "../src/server/engine/Transitions.js";
import { resolveBrand, brandHead } from "../src/server/engine/BrandKit.js";
import { sampleAt } from "../src/server/render/Motion.js";
import { buildFfmpegArgs } from "../src/server/render/FfmpegGraph.js";
import { normalizeRamps, timeMap, setptsExpr, audioPieces, remapTake, outputRanges, rampArgs } from "../src/server/render/SpeedRamp.js";
import { probeMedia, runProcess } from "../src/server/render/MediaProbe.js";
import { rampClipOps } from "../src/server/services/StudioPresentation.js";

const lic = { id: "own" };
const WIDE = { width: 1920, height: 1080 }, VERTICAL = { width: 1080, height: 1920 };

/** Narration words at a steady pace: `text` spoken from `start`, `rate` words per second, optional pauses after given word indexes. */
function spoken(text, { start = 0, rate = 2.6, pauses = {} } = {}) {
  let t = start;
  return text.split(" ").map((w, i) => {
    const d = Math.max(0.18, w.length * 0.055);
    const word = { w, s: +t.toFixed(3), e: +(t + d).toFixed(3) };
    t += 1 / rate + (pauses[i] ?? 0);
    return word;
  });
}
const asCue = words => ({ start: words[0].s, end: words.at(-1).e, text: words.map(w => w.w).join(" "), words: words.map(w => ({ w: w.w, s: +(w.s - words[0].s).toFixed(3), e: +(w.e - words[0].s).toFixed(3) })) });
// The compiler's plain cues (makeCues) put one sentence or ~42 characters in a cue: two sentences become these cues.
const LINE = "AppMageOS is built for the AI-native era, and every app you use answers to one Assistant. Ask it to move your meeting.";

describe("caption styles", () => {
  const words = spoken(LINE);
  const plain = [asCue(words.slice(0, 7)), asCue(words.slice(7, 17)), asCue(words.slice(17))];

  test("bold social cues hold one to three words and fit a vertical frame", () => {
    const cues = styleCues(plain, "bold", VERTICAL);
    expect(cues.length).toBeGreaterThan(plain.length * 2);
    for (const c of cues) {
      expect(c.words.length).toBeGreaterThanOrEqual(1);
      expect(c.words.length).toBeLessThanOrEqual(3);
      expect(c.text.length).toBeLessThanOrEqual(CAPTION_STYLES.bold.chars.vertical + 8);
    }
  });

  test("an overflowing cue breaks at its last comma, never leaving a clause's tail at the start of the next cue", () => {
    // Seen live on a test laptop (STUDIO-reel): the clean style showed "…so the viewer always sees where the action"
    // and then "is, without a single manual keyframe."
    const said = spoken("Studio follows every click and keystroke, so the viewer always sees where the action is, without a single manual keyframe.");
    for (const style of ["clean", "karaoke", "minimal"]) {
      for (const frame of [WIDE, VERTICAL]) {
        const cues = styleCues([asCue(said)], style, frame);
        for (const c of cues.slice(1)) expect(c.words[0].w).not.toMatch(/[,;:]$/);
        expect(cues.map(c => c.text).join(" ")).toBe(said.map(w => w.w).join(" "));
      }
    }
    expect(styleCues([asCue(said)], "clean", WIDE).map(c => c.text)).toEqual([
      "Studio follows every click and keystroke,", "so the viewer always sees where the action is, without a single manual keyframe."]);
  });

  test("a sentence's last word is never left alone in a cue, even when the cue before is at its word limit", () => {
    // Seen live on a test laptop (STUDIO-reel): karaoke showed "Every shot in it was recorded and rendered on a real
    // AppMageOS" (12 words, the limit) and then "laptop." on its own.
    const said = spoken("This is the Studio readiness reel. Every shot in it was recorded and rendered on a real AppMageOS laptop.");
    for (const style of ["clean", "karaoke", "minimal"]) {
      for (const frame of [WIDE, VERTICAL]) {
        const cues = styleCues([asCue(said)], style, frame);
        for (const c of cues) expect(`${style} ${c.text}`).not.toMatch(new RegExp(`^${style} \\S+$`));
        expect(cues.map(c => c.text).join(" ")).toBe(said.map(w => w.w).join(" "));
        for (const c of cues) expect(c.words.length).toBeLessThanOrEqual(CAPTION_STYLES[style].maxWords);
      }
    }
  });

  test("a vertical frame gets shorter cues than a wide one", () => {
    const wide = styleCues(plain, "karaoke", WIDE), vertical = styleCues(plain, "karaoke", VERTICAL);
    expect(Math.max(...vertical.map(c => c.text.length))).toBeLessThanOrEqual(CAPTION_STYLES.karaoke.chars.vertical + 8);
    expect(vertical.length).toBeGreaterThan(wide.length);
  });

  test("continuous speech never leaves a flicker gap between cues, and cues never overlap", () => {
    for (const style of Object.keys(CAPTION_STYLES)) {
      const cues = styleCues(plain, style, WIDE);
      for (let i = 1; i < cues.length; i++) {
        const gap = cues[i].start - cues[i - 1].end;
        expect(gap).toBeGreaterThanOrEqual(-1e-9);
        expect(gap === 0 || gap >= CAPTION_STYLES[style].closeGap).toBe(true);
      }
      expect(cueReport(cues).flickerGaps).toBe(0);
    }
  });

  test("each cue appears just before its first word and lasts its minimum", () => {
    const short = [asCue(spoken("Yes."))];
    const [c] = styleCues(short, "clean", WIDE);
    expect(c.start).toBeCloseTo(Math.max(0, short[0].start - CAPTION_STYLES.clean.lead), 3);
    expect(c.end - c.start).toBeGreaterThanOrEqual(CAPTION_STYLES.clean.minDuration - 1e-9);
    const later = styleCues([asCue(spoken("Then we wait.", { start: 5 }))], "karaoke", WIDE)[0];
    expect(later.start).toBeCloseTo(5 - CAPTION_STYLES.karaoke.lead, 3);
    // the first word lights up after the cue is on screen, at its spoken time
    expect(later.words[0].s).toBeCloseTo(CAPTION_STYLES.karaoke.lead, 3);
  });

  test("a long pause starts a new cue even inside a sentence", () => {
    const w = spoken("Open the settings and then wait for the update", { pauses: { 3: PAUSE_BREAK + 0.4 } });
    const cues = styleCues([asCue(w)], "clean", WIDE);
    expect(cues.map(c => c.text)).toEqual(["Open the settings and", "then wait for the update"]);
  });

  test("word timings stay inside their cue and keep their order", () => {
    for (const style of Object.keys(CAPTION_STYLES)) {
      for (const c of styleCues(plain, style, VERTICAL)) {
        let last = -1;
        for (const w of c.words) {
          expect(w.s).toBeGreaterThanOrEqual(last);
          expect(w.e).toBeLessThanOrEqual(c.end - c.start + 1e-6);
          last = w.s;
        }
      }
    }
  });

  test("a transcript without timings is spread by length with pauses after punctuation", () => {
    const words = cueWords({ start: 2, end: 6, text: "Short, then a considerably longer word." });
    expect(words[0].s).toBe(2);
    expect(words.at(-1).e).toBeLessThanOrEqual(6);
    const gapAfterComma = words[1].s - words[0].e;
    const gapPlain = words[2].s - words[1].e;
    expect(gapAfterComma).toBeGreaterThan(gapPlain);
    expect(words[4].e - words[4].s).toBeGreaterThan(words[2].e - words[2].s); // "considerably" outlasts "a"
  });

  test("the compiler burns in the style's template with re-cut cues; the SRT keeps the plain cues", () => {
    const registry = createDefaultRegistry();
    const state = {
      document: { id: "d", title: "D", fps: 30, formats: [{ id: "vertical", width: 1080, height: 1920 }], style: { locale: "en" }, outputs: [] },
      assets: { assets: [{ id: "vo", kind: "audio", media: "media/vo.wav", facts: { duration: 9, text: LINE, words }, license: lic }] },
      structure: { scenes: [] },
      presentation: { tracks: [{ id: "n", kind: "audio", role: "narration", clips: [{ id: "n1", asset: "asset:vo", at: 0, effects: [] }], effects: [] }],
        captions: { from: "narration", template: "captions", style: "bold", burnIn: true }, overrides: {} },
    };
    registry.register({ id: "caption-bold", kind: "template", title: "t", description: "t" }, (createDefaultRegistry().get("captions").params), { defaultDuration: 1, html: () => "" });
    const plan = compile(state, registry);
    const caps = plan.layers.filter(l => l.trackId === "captions");
    expect(caps.every(l => l.template === "caption-bold")).toBe(true);
    expect(caps.every(l => l.params.words.length <= 3)).toBe(true);
    expect(plan.cues.length).toBeLessThan(caps.length);
  });
});

describe("transitions", () => {
  const video = (clipId, at, inPoint, duration, sourceDuration, extra = {}) => ({ clipId, trackId: "v", trackIndex: 0, type: "media", mediaKind: "video", media: `media/${clipId}.mp4`,
    at, in: inPoint, duration, sourceDuration, filters: [], handlesScale: false, fit: "contain", focus: { x: 0.5, y: 0.5 }, hasAudio: true, volume: 1, ...extra });

  test("clips meeting at a cut transition around it, using the media beyond their in/out points", () => {
    const A = video("a", 0, 1, 4, 10), B = video("b", 4, 2, 5, 10);
    expect(transitionSpan(A, B, 0.6)).toMatchObject({ start: 3.7, end: 4.3, cut: 4, shortened: false });
    // the incoming clip starts at its very first frame: the outgoing side takes the whole span
    expect(transitionSpan(A, video("b", 4, 0, 5, 10), 0.6)).toMatchObject({ start: 4, end: 4.6, shortened: false });
    // neither has media to spare: shortened to what exists, reported
    expect(transitionSpan(video("a", 0, 0, 4, 4.1), video("b", 4, 0.1, 5, 10), 0.6)).toMatchObject({ start: 3.9, end: 4.1, shortened: true });
    expect(transitionSpan(video("a", 0, 0, 4, 4), video("b", 4, 0, 5, 5), 0.6).problem).toMatch(/no media around the cut/);
    expect(transitionSpan(A, video("b", 6, 0, 5, 10), 0.6).problem).toMatch(/gap of 2 s/);
  });

  test("overlapping clips transition over the overlap from the incoming clip's start", () => {
    expect(transitionSpan(video("a", 0, 0, 5, 5), video("b", 4.5, 0, 5, 5), 0.8)).toMatchObject({ start: 4.5, end: 5, shortened: true });
  });

  test("the clips themselves are unchanged; a push covers the frame between its two layers at every moment", () => {
    const A = video("a", 0, 1, 4, 10), B = video("b", 4, 2, 5, 10, { transitionIn: { plugin: "push", style: "push", params: { duration: 0.6, direction: "left", ease: "in-out" } } });
    const { layers, transitions, problems } = expandTransitions([A, B], { format: { id: "wide", width: 1920, height: 1080 }, fps: 30 });
    expect(problems).toEqual([]);
    expect(layers[0]).toEqual(A);
    const { transitionIn, ...bWithout } = B; void transitionIn;
    expect(layers[1]).toEqual(bWithout);
    const tail = layers.find(l => l.clipId === "a~out"), head = layers.find(l => l.clipId === "b~in");
    expect(tail).toMatchObject({ at: 3.7, duration: 0.6, in: 4.7, hasAudio: false });
    expect(head).toMatchObject({ at: 3.7, duration: 0.6, in: 1.7, hasAudio: false });
    expect(head.trackIndex).toBeGreaterThan(tail.trackIndex);
    for (const t of [0, 0.1, 0.3, 0.45, 0.6]) {
      const tx = sampleAt(tail.motion.keyframes, k => k.box?.x, t, 0), hx = sampleAt(head.motion.keyframes, k => k.box?.x, t, 0);
      expect(hx - tx).toBeCloseTo(1, 6); // edge to edge: nothing of the layers underneath shows
    }
    expect(transitions).toEqual([{ plugin: "push", style: "push", from: "a", to: "b", start: 3.7, end: 4.3, cut: 4, duration: 0.6 }]);
  });

  test("a dissolve between two moving shots keeps both cameras moving to the end of the span (no stall, no pop)", () => {
    // camera keys every 0.25 s, panning left at 0.1 of the frame a second (the showcase rewind, 2026-12-11)
    const pan = (x0, n) => Array.from({ length: n + 1 }, (_, k) => ({ t: k * 0.25, zoom: 1.4, x: x0 - k * 0.025, y: 0.5, ease: "linear" }));
    const moving = cam => ({ motion: { box: { x: 0, y: 0, w: 1, h: 1 }, keyframes: [], camera: cam } });
    const A = video("a", 0, 1, 2, 10, moving(pan(0.6, 8)));
    const B = video("b", 1.7, 2, 2, 10, { ...moving(pan(0.6, 8)), transitionIn: { plugin: "crossfade", style: "crossfade", params: { duration: 0.3, ease: "linear" } } });
    const { layers, problems } = expandTransitions([A, B], { format: { id: "w", ...WIDE }, fps: 30 });
    expect(problems).toEqual([]);
    const out = layers.find(l => l.clipId === "a~out"), inn = layers.find(l => l.clipId === "b~in");
    for (const t of [0, 0.1, 0.2, 0.29, 0.3]) {
      expect(sampleAt(out.motion.camera, k => k.x, t, 0.5)).toBeCloseTo(0.6 - (1.7 + t) * 0.1, 6);
      expect(sampleAt(inn.motion.camera, k => k.x, t, 0.5)).toBeCloseTo(0.6 - t * 0.1, 6);
    }
  });

  test("a crossfade is half way at the middle of its span; a match cut switches at the cut", () => {
    const A = video("a", 0, 1, 4, 10);
    const fade = expandTransitions([A, video("b", 4, 2, 5, 10, { transitionIn: { plugin: "crossfade", style: "crossfade", params: { duration: 1, ease: "linear" } } })], { format: { id: "w", ...WIDE }, fps: 30 });
    const head = fade.layers.find(l => l.clipId === "b~in");
    expect(sampleAt(head.motion.keyframes, k => k.opacity, 0.5, 1)).toBeCloseTo(0.5, 6);
    const match = expandTransitions([A, video("b", 4, 2, 5, 10, { transitionIn: { plugin: "match-cut", style: "match", params: { duration: 0.6, zoom: 2, from: { x: 0.2, y: 0.3 }, to: { x: 0.7, y: 0.6 } } } })], { format: { id: "w", ...WIDE }, fps: 30 });
    const out = match.layers.find(l => l.clipId === "a~out"), inn = match.layers.find(l => l.clipId === "b~in");
    expect(out.at + out.duration).toBeCloseTo(4, 6);
    expect(inn.at).toBeCloseTo(4, 6);
    expect(sampleAt(out.motion.camera, k => k.zoom, out.duration, 1)).toBeCloseTo(2, 6);
    expect(sampleAt(inn.motion.camera, k => k.zoom, 0, 1)).toBeCloseTo(2, 6);
    expect(sampleAt(inn.motion.camera, k => k.x, 0, 0.5)).toBeCloseTo(0.7, 6);
  });

  test("clips with a box or keyframes are refused with a reason", () => {
    const A = video("a", 0, 1, 4, 10, { motion: { box: { x: 0.5, y: 0.5, w: 0.4, h: 0.4 }, keyframes: [], camera: [], radius: 0, shadow: null } });
    const r = expandTransitions([A, video("b", 4, 2, 5, 10, { transitionIn: { plugin: "push", style: "push", params: { duration: 0.5 } } })], { format: { id: "w", ...WIDE }, fps: 30 });
    expect(r.problems[0]).toMatch(/full-frame/);
  });

  const docState = transitionIn => ({
    document: { id: "t", title: "T", fps: 30, formats: [{ id: "wide", width: 640, height: 360 }], style: { locale: "en" }, outputs: [] },
    assets: { assets: [
      { id: "ta", kind: "video", media: "media/a.mp4", facts: { duration: 20, hasAudio: false }, license: lic },
      { id: "tb", kind: "video", media: "media/b.mp4", facts: { duration: 20, hasAudio: false }, license: lic },
    ] },
    structure: { scenes: [] },
    presentation: { tracks: [{ id: "v", kind: "video", clips: [
      { id: "a", asset: "asset:ta", at: 0, in: 2, out: 8, effects: [] },
      { id: "b", asset: "asset:tb", after: { clip: "a" }, in: 3, out: 9, effects: [], ...(transitionIn ? { transitionIn } : {}) },
    ], effects: [] }], scenes: [{ id: "one", at: 0 }, { id: "two", start: { clip: "b" } }], captions: { from: "none" }, overrides: {} },
  });

  test("adding a transition leaves every part outside its span with identical encode arguments (scene cache reuse)", () => {
    const registry = createDefaultRegistry();
    const before = compile(docState(null), registry), after = compile(docState({ plugin: "slide", params: { duration: 0.8 } }), registry);
    expect(after.transitions[0]).toMatchObject({ from: "a", to: "b", start: 5.6, end: 6.4 });
    expect(after.duration).toBe(before.duration);
    const opts = w => ({ mediaPath: m => `/m/${m}`, overlayPath: () => "", out: "/tmp/x.mp4", window: w, streams: "v" });
    for (const w of [{ start: 0, end: 5 }, { start: 7, end: 12 }]) expect(buildFfmpegArgs(after, opts(w))).toEqual(buildFfmpegArgs(before, opts(w)));
    expect(buildFfmpegArgs(after, opts({ start: 5, end: 7 }))).not.toEqual(buildFfmpegArgs(before, opts({ start: 5, end: 7 })));
  });

  test("a transition that cannot run is a compile problem naming the clip", () => {
    const s = docState({ plugin: "push", params: {} });
    s.presentation.tracks[0].clips[1].after = { clip: "a", gap: 3 };
    expect(() => compile(s, createDefaultRegistry())).toThrow(CompileError);
    try { compile(s, createDefaultRegistry()); } catch (e) { expect(e.problems.join()).toMatch(/clip b: push does not meet a/); }
  });
});

describe("speed ramps", () => {
  const ramps = normalizeRamps([{ from: 10, to: 30, rate: 5, ease: 1 }, { from: 40, to: 46, rate: 3, ease: 0.5 }], { duration: 60 });
  const tm = timeMap(ramps);

  test("output length of a ramp is L - (1 - 1/rate)(L - ease)", () => {
    expect(tm.map(10)).toBeCloseTo(10, 9);
    expect(tm.map(30) - tm.map(10)).toBeCloseTo(20 - (1 - 1 / 5) * (20 - 1), 9);
    expect(tm.map(60)).toBeCloseTo(60 - 0.8 * 19 - (2 / 3) * 5.5, 9);
  });

  test("speed eases in and out: 1 at the edges, the full rate on the plateau, continuous", () => {
    expect(tm.speed(10.0001)).toBeCloseTo(1, 3);
    expect(tm.speed(29.9999)).toBeCloseTo(1, 3);
    expect(tm.speed(20)).toBeCloseTo(5, 9);
    let prev = tm.speed(9.9);
    for (let t = 9.9; t < 31; t += 0.01) {
      const s = tm.speed(t);
      expect(Math.abs(s - prev)).toBeLessThan(0.1); // no jump between neighbouring frames
      prev = s;
    }
  });

  test("the time map is strictly increasing and agrees with its own derivative", () => {
    let prev = -1;
    for (let t = 0; t <= 60; t += 0.05) {
      const v = tm.map(t);
      expect(v).toBeGreaterThan(prev);
      prev = v;
      const h = 1e-4, slope = (tm.map(t + h) - tm.map(Math.max(0, t - h))) / (t + h - Math.max(0, t - h));
      expect(slope).toBeCloseTo(1 / tm.speed(t), 2);
    }
    expect(tm.invert(tm.map(23.4))).toBeCloseTo(23.4, 6);
  });

  test("the ffmpeg setpts expression computes the same map", () => {
    const expr = setptsExpr(ramps).replace(/\/TB$/, "");
    const fn = new Function("T", "IF", "gt", "lte", "min", "sin", `return ${expr.replace(/\bif\(/g, "IF(")};`);
    const IF = (c, a, b) => (c ? a : b), gt = (a, b) => (a > b ? 1 : 0), lte = (a, b) => (a <= b ? 1 : 0);
    for (let t = 0; t <= 60; t += 0.37) expect(fn(t, IF, gt, lte, Math.min, Math.sin)).toBeCloseTo(tm.map(t), 6);
  });

  test("audio pieces tile the take and stretch each ramp to exactly its output length", () => {
    const pieces = audioPieces(ramps, 60, tm.map);
    expect(pieces[0]).toMatchObject({ from: 0, to: 10, ramp: false });
    expect(pieces.at(-1).to).toBe(60);
    for (const p of pieces.filter(x => x.ramp)) expect((p.to - p.from) / p.tempo).toBeCloseTo(tm.map(p.to) - tm.map(p.from), 9);
  });

  test("marks move with the picture and each ramp is marked on the timeline", () => {
    const take = remapTake({ markList: [{ kind: "mark", label: "typed", v: 30 }, { kind: "say", label: "hi", v: 50, data: { text: "hi", heardAt: 50.5 } }] }, ramps);
    const typed = take.markList.find(m => m.label === "typed"), hi = take.markList.find(m => m.label === "hi");
    expect(typed.v).toBeCloseTo(tm.map(30), 3);
    expect(hi.data.heardAt).toBeCloseTo(tm.map(50.5), 3);
    expect(take.markList.filter(m => m.kind === "ramp").map(m => m.label)).toEqual(["ramp-1-start", "ramp-1-end", "ramp-2-start", "ramp-2-end"]);
    expect(outputRanges(ramps)[1]).toMatchObject({ rate: 3, sourceFrom: 40, sourceTo: 46 });
  });

  test("a ramp moves the clip's sound twin with it (a voice copy left on the raw take would drift)", () => {
    const mark = { mark: "start", offset: 0.2 };
    const state = { presentation: { tracks: [
      { id: "video", clips: [{ id: "b0b.take", asset: "asset:b0b", in: mark, out: { mark: "done", offset: -0.5 } }] },
      { id: "vo", clips: [
        { id: "b0b.take-voice", asset: "asset:b0b", with: { clip: "b0b.take" }, in: mark, out: { mark: "done", offset: -0.5 } },
        { id: "b0b.vo-voice", asset: "asset:b0b-voice", with: { clip: "b0b.take", offset: 0.2 } },
        { id: "b0b.other", asset: "asset:b0b", with: { clip: "b0b.take" }, in: 3, out: 9 },
        { id: "b0b.take-voice-after", asset: "asset:b0b", with: { clip: "b0b.take", mark: "hangup" }, in: { mark: "hangup" }, out: { mark: "done", offset: -0.5 } },
        { id: "b0b.offset", asset: "asset:b0b", with: { clip: "b0b.take", offset: 4 }, in: { mark: "x" }, out: { mark: "y" } },
      ] },
    ] } };
    const ops = rampClipOps(state, { clipId: "b0b.take", assetId: "b0b", newId: "b0b-ramp-take", map: tm.map });
    const switched = ops.filter(o => o.path.endsWith("/asset")).map(o => o.path);
    // the voice copy and a mark-placed piece of it switch; a numeric piece or one offset by seconds does not
    expect(switched).toEqual(["/presentation/tracks/0/clips/0/asset", "/presentation/tracks/1/clips/0/asset", "/presentation/tracks/1/clips/3/asset"]);
    expect(ops.every(o => o.value === "asset:b0b-ramp-take" || !o.path.endsWith("/asset"))).toBe(true);
    // seconds move through the time map, marks stay
    const numeric = { ...state, presentation: { tracks: [{ id: "v", clips: [{ id: "c", asset: "asset:x", in: 5, out: 50 }] }, { id: "vo", clips: [{ id: "t", asset: "asset:x", with: { clip: "c" }, in: 5, out: 50 }] }] } };
    const o2 = rampClipOps(numeric, { clipId: "c", assetId: "x", newId: "y", map: tm.map });
    expect(o2.find(o => o.path === "/presentation/tracks/1/clips/0/out").value).toBeCloseTo(tm.map(50), 3);
  });

  // b0b on a test laptop 2026-12-11: a highlight in the clip's seconds stayed where it was, past the shortened clip
  test("a ramp moves the times in the clip's own seconds: highlights, redactions, camera keys", () => {
    const clip = { id: "c", asset: "asset:x", in: { mark: "start" }, out: { mark: "done" },
      effects: [{ plugin: "highlight", params: { marks: [{ from: 30, to: 32.4, style: "lift" }] } }, { plugin: "redact", params: { regions: [{ x: 0, y: 0, w: 1, h: 1, from: 10, to: 40 }] } }],
      camera: [{ t: 30, zoom: 2 }] };
    const ops = rampClipOps({ presentation: { tracks: [{ id: "v", clips: [clip] }] } }, { clipId: "c", assetId: "x", newId: "y", map: tm.map, srcIn: 2 });
    const at = t => tm.map(2 + t) - tm.map(2);
    const effects = ops.find(o => o.path.endsWith("/effects")).value;
    expect(effects[0].params.marks[0].from).toBeCloseTo(at(30), 2);
    expect(effects[0].params.marks[0].to).toBeCloseTo(at(30) + 2.4, 2); // a highlight keeps its reading time
    expect(effects[1].params.regions[0].to).toBeCloseTo(at(40), 2);
    expect(ops.find(o => o.path.endsWith("/camera")).value[0].t).toBeCloseTo(at(30), 2);
    expect(at(30)).toBeLessThan(30); // the test's ramp does shorten that span
  });

  // breath check 2026-12-11: a ramped take clip's `speech` stayed on the take's clock, so the bed ducked under the
  // wrong seconds and the host heard b0b's and s07's ramped voice clips talk to their very end
  test("a ramp moves the clip's speech spans onto the ramped copy's clock", () => {
    const clip = { id: "c", asset: "asset:x", in: { mark: "start" }, out: { mark: "done" }, speech: [[3, 4], [30, 32]] };
    const voice = { id: "v", asset: "asset:x", with: { clip: "c" }, in: { mark: "start" }, out: { mark: "done" }, speech: [[30, 32]] };
    const ops = rampClipOps({ presentation: { tracks: [{ id: "v", clips: [clip] }, { id: "vo", clips: [voice] }] } }, { clipId: "c", assetId: "x", newId: "y", map: tm.map });
    const spans = ops.filter(o => o.path.endsWith("/speech")).map(o => o.value);
    expect(spans).toHaveLength(2);
    expect(spans[0][1][0]).toBeCloseTo(tm.map(30), 3);
    expect(spans[0][1][1]).toBeCloseTo(tm.map(32), 3);
    expect(spans[1][0][0]).toBeCloseTo(tm.map(30), 3);
    expect(tm.map(30)).toBeLessThan(30); // the test's ramp does move them
  });

  // s09d c-ask 2026-12-11: after the ramp a highlight started at 6.96 s on a 6.5 s clip, and Studio refused the whole
  // timeline. One that no longer has its reading time before the ramped clip ends is left out, with a warning.
  test("a ramp leaves out a highlight past the ramped clip's end, and says so", () => {
    const clip = { id: "c", asset: "asset:x", in: { mark: "start" }, out: { mark: "done" },
      effects: [{ plugin: "highlight", params: { marks: [{ from: 1, to: 3.4, style: "lift", tag: "early" }, { from: 39.5, style: "underline", tag: "You asked" }] } }] };
    const at = t => tm.map(2 + t) - tm.map(2);
    const ops = rampClipOps({ presentation: { tracks: [{ id: "v", clips: [clip] }] } }, { clipId: "c", assetId: "x", newId: "y", map: tm.map, srcIn: 2, srcDuration: 40 });
    const marks = ops.find(o => o.path.endsWith("/effects")).value[0].params.marks;
    expect(marks.map(m => m.tag)).toEqual(["early"]);
    expect(ops.dropped).toHaveLength(1);
    expect(ops.dropped[0]).toMatch(/You asked .*past the ramped clip's end/);
    expect(at(39.5)).toBeGreaterThan(at(40) - 0.8);
    // without a known length nothing is left out (as before)
    const kept = rampClipOps({ presentation: { tracks: [{ id: "v", clips: [clip] }] } }, { clipId: "c", assetId: "x", newId: "y", map: tm.map, srcIn: 2 });
    expect(kept.find(o => o.path.endsWith("/effects")).value[0].params.marks).toHaveLength(2);
  });

  // s09d c-ask on a test laptop, 2026-12-11: the clip's only mark was left out, and `marks: []` failed the schema, so the
  // whole ramp patch was refused after its encode. An effect with nothing left goes; the other effects stay.
  test("a ramp drops a highlight effect left with no marks, and keeps the rest", () => {
    const clip = { id: "c", asset: "asset:x", in: { mark: "start" }, out: { mark: "done" },
      effects: [{ plugin: "highlight", params: { marks: [{ from: 39.5, style: "underline", tag: "You asked" }] } }, { plugin: "redact", params: { regions: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.1 }] } }] };
    const ops = rampClipOps({ presentation: { tracks: [{ id: "v", clips: [clip] }] } }, { clipId: "c", assetId: "x", newId: "y", map: tm.map, srcIn: 2, srcDuration: 40 });
    const effects = ops.find(o => o.path.endsWith("/effects")).value;
    expect(effects.map(e => e.plugin)).toEqual(["redact"]);
    expect(ops.dropped).toHaveLength(1);
  });

  test("bad ramps are refused with every problem", () => {
    expect(() => normalizeRamps([{ from: 5, to: 4, rate: 2 }, { from: 1, to: 3, rate: 30 }, { from: 50, to: 70 }], { duration: 60 })).toThrow(/not a forward range.*rate 30.*outside the take/);
    expect(() => normalizeRamps([{ from: 1, to: 5 }, { from: 4, to: 8 }], { duration: 60 })).toThrow(/overlap/);
    expect(normalizeRamps([{ from: 1, to: 2, ease: 5 }])[0].ease).toBe(0.5);
  });

  const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
  test.if(hasFfmpeg)("a ramped copy has the predicted length, picture and sound", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "ramp-"));
    try {
      const src = path.join(dir, "src.mp4"), out = path.join(dir, "out.mp4");
      const gen = await runProcess("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=8", "-f", "lavfi", "-i", "sine=f=440:d=8",
        "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest", src]);
      expect(gen.code).toBe(0);
      const r = normalizeRamps([{ from: 2, to: 6, rate: 4, ease: 0.5 }], { duration: 8 });
      for (const audio of ["mute", "duck"]) {
        const run = await runProcess("ffmpeg", rampArgs({ input: src, output: out, ramps: r, duration: 8, fps: 30, audio, preset: "ultrafast" }));
        expect(run.code).toBe(0);
        const probed = await probeMedia(out);
        expect(probed.facts.duration).toBeCloseTo(timeMap(r).map(8), 1);
        expect(probed.facts.hasAudio).toBe(true);
      }
    } finally { await rm(dir, { recursive: true, force: true }); }
  }, 60000);
});

describe("brand kit", () => {
  test("defaults to the AppMageOS kit taken from the OS theme; overrides are checked", () => {
    const k = resolveBrand({});
    expect(k).toMatchObject({ id: "appmageos", colors: { accent: "#8b5cf6", ink: "#08090c" }, fonts: { display: "Outfit", text: "Inter" } });
    const problems = [];
    const custom = resolveBrand({ brand: { colors: { accent: "#ff5500", accent2: "javascript:1" }, logo: "asset:nope" } }, { problems });
    expect(custom.colors.accent).toBe("#ff5500");
    expect(problems.join()).toMatch(/accent2.*not a CSS colour.*logo/);
    resolveBrand({ brandKit: "acme" }, { problems });
    expect(problems.at(-1)).toMatch(/brand kit 'acme' does not exist/);
    const logo = resolveBrand({ brand: { logo: "asset:mark" } }, { assets: new Map([["mark", { id: "mark", kind: "image", media: "media/m.png", facts: {} }]]) });
    expect(logo.logo.src).toBe("../media/m.png");
  });

  test("brand templates get the kit as CSS variables and fonts; other templates are unchanged", async () => {
    const registry = createDefaultRegistry();
    const { loaded, errors } = await loadTemplateLibrary(registry);
    expect(errors).toEqual([]);
    for (const id of ["brand-title", "brand-chapter", "brand-lower-third", "brand-end-card", "speed-badge", "caption-clean", "caption-karaoke", "caption-bold", "caption-minimal"]) expect(loaded).toContain(id);
    const page = { width: 1920, height: 1080, duration: 3, locale: "en", fps: 30 };
    const branded = registry.get("brand-chapter").impl.html({ ...page, params: registry.parseParams("brand-chapter", { title: "Talk to it", number: "02" }), brand: resolveBrand({ brand: { colors: { accent: "#123456" } } }) });
    expect(branded).toContain("--brand-accent: #123456;");
    expect(branded).toContain('font-family: "Outfit"');
    expect(branded.indexOf("__STUDIO_BRAND__")).toBeLessThan(branded.indexOf("window.__studio"));
    expect(registry.get("chapter").impl.html({ ...page, params: registry.parseParams("chapter", { title: "x" }) })).not.toContain("__STUDIO_BRAND__");
    expect(brandHead(resolveBrand({}))).toContain("--brand-gradient: linear-gradient");
  });

  test("colour and font variables never share a name, so text drawn in --brand-text is the kit's text colour", async () => {
    // Seen live on a test laptop (STUDIO-reel): --brand-text was declared as the colour and again as the font stack,
    // so every chapter title, lower third and end-card headline came out black on the dark card.
    const head = brandHead(resolveBrand({}));
    const names = [...head.matchAll(/(--brand-[\w-]+)\s*:/g)].map(m => m[1]);
    expect(names.filter((n, i) => names.indexOf(n) !== i)).toEqual([]);
    expect(head).toMatch(/--brand-text: #f1f5f9;/);
    expect(head).toMatch(/--brand-font-text: "Inter"/);
    const problems = [];
    resolveBrand({ brand: { colors: { gradient: "#fff", "font-text": "#fff" } } }, { problems });
    expect(problems.length).toBe(2);
    const registry = createDefaultRegistry();
    await loadTemplateLibrary(registry);
    const fontVars = new Set(["--brand-font-display", "--brand-font-text", "--brand-font-mono"]);
    for (const t of registry.list("template").filter(t => registry.get(t.id).impl.brand)) {
      const html = await Bun.file(new URL(`../src/server/library/templates/${t.id}.html`, import.meta.url)).text();
      for (const [, prop, value] of html.matchAll(/(?<![-\w])((?:-webkit-text-stroke|color|background(?:-color)?|font(?:-family)?))\s*:([^;}]*)/g)) {
        for (const [, v] of value.matchAll(/var\((--brand-[\w-]+)\)/g)) {
          if (prop.startsWith("font")) expect(`${t.id} ${prop}: ${v}`).toBe(`${t.id} ${prop}: ${fontVars.has(v) ? v : "a --brand-font-* stack"}`);
          else expect(`${t.id} ${prop}: ${v}`).not.toMatch(/--brand-font-/);
        }
      }
    }
  });

  test("a document's brand overrides reach the plan, and a bad kit is a compile problem", () => {
    const registry = createDefaultRegistry();
    const s = {
      document: { id: "b", title: "B", fps: 30, formats: [{ id: "wide", width: 640, height: 360 }], style: { locale: "en", brand: { colors: { accent: "#00aa88" } } }, outputs: [] },
      assets: { assets: [] }, structure: { scenes: [] },
      presentation: { tracks: [{ id: "o", kind: "composition", clips: [{ id: "t", template: "title-card", params: { title: "X" }, at: 0, duration: 2, effects: [] }], effects: [] }], captions: { from: "none" }, overrides: {} },
    };
    expect(compile(s, registry).brand.colors.accent).toBe("#00aa88");
    s.document.style.brandKit = "nope";
    expect(() => compile(s, registry)).toThrow(/brand kit 'nope'/);
  });
});
