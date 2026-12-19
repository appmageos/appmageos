// Dialogue levelling (render/DialogueLevel.js): every voice (a narration line; the person and the Assistant heard in
// a take's voice twin) is measured part by part and brought to one loudness by a static gain before the mix, in the
// render and, through the same gain terms, in the preview's live mix; the QA gate's audio check hears the voices in
// the mix within ±2 LU of each other. Review 2026-12-11: the Assistant's reply sat 4.6 LU under the narrator.
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtemp, rm, mkdir, readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import {
  DIALOGUE, dialogueSources, dialogueSpans, partGain, levelFilters, levelDialogue, cachedMeasure, measureArgs, parseLoudness, dialogueOptions,
} from "../src/server/render/DialogueLevel.js";
import { buildFfmpegArgs } from "../src/server/render/FfmpegGraph.js";
import { OfflineRenderer } from "../src/server/render/OfflineRenderer.js";
import { compile } from "../src/server/engine/Compiler.js";
import { createDefaultRegistry } from "../src/server/engine/plugins/builtins.js";
import { runProcess } from "../src/server/render/MediaProbe.js";
import { clipGainDb } from "../src/client/preview/curves.js";
import { judgedDialogue, dialogueFindings, audio as audioCheck } from "../src/server/qa/checks/audio.js";
import { spanLoudness } from "../src/server/qa/media.js";
import { compilePreview } from "../src/server/services/StudioPreview.js";
import { liveGainDb } from "../src/server/services/PreviewLive.js";

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
const lic = { id: "CC0-1.0" };
const registry = createDefaultRegistry();

/**
 * A quiet narration line (0-4 s), a loud one (5-9 s) and a take's voice twin at 10 s whose sound is a loud line
 * (the person, take 1-4 s) and a quiet one (the Assistant, take 6-10 s), with a music bed under all of it.
 */
const doc = ({ exporter = {}, region = false } = {}) => ({
  document: { id: "d", title: "D", fps: 30, formats: [{ id: "wide", width: 320, height: 180 }], style: { locale: "en" }, outputs: [{ exporter: "mp4", params: exporter }] },
  assets: { assets: [
    { id: "rec", kind: "video", media: "media/r.mkv", facts: { duration: 30, hasAudio: false }, license: lic },
    { id: "vo1", kind: "audio", media: "media/vo1.wav", facts: { duration: 4 }, license: lic, sha256: "vo1" },
    { id: "vo2", kind: "audio", media: "media/vo2.wav", facts: { duration: 4 }, license: lic, sha256: "vo2" },
    { id: "take", kind: "audio", media: "media/take.wav", facts: { duration: 11, take: { markList: [] } }, license: lic, sha256: "take" },
    { id: "bed", kind: "audio", media: "media/bed.wav", facts: { duration: 30 }, license: lic, sha256: "bed" },
  ] },
  structure: { scenes: [] },
  presentation: { tracks: [
    { id: "v", kind: "video", clips: [{ id: "c1", asset: "asset:rec", at: 0, duration: 21, effects: [] }], effects: [] },
    { id: "vo", kind: "audio", role: "narration", clips: [
      { id: "n1", asset: "asset:vo1", at: 0, effects: [] },
      { id: "n2", asset: "asset:vo2", at: 5, effects: [] },
      { id: "t1", asset: "asset:take", at: 10, speech: [[1, 4], [6, 10]], caption: false, effects: [] }], effects: [] },
    { id: "music", kind: "audio", role: "music", clips: [{ id: "m1", asset: "asset:bed", at: 0, duration: 21, effects: [{ plugin: "bed", params: {} }] }], effects: [] },
  ], captions: { from: "none" }, overrides: {}, ...(region ? { regions: [{ id: "quiet", kind: "narration", from: { at: 0 }, to: { at: 4 }, set: { level: -6 } }] } : {}) },
});

describe("which clips are voices", () => {
  test("narration lines are levelled whole; a take's twin per voice part; music and loops never", () => {
    const plan = compile(doc(), registry);
    const src = dialogueSources(plan);
    expect(src.map(s => [s.entry.clipId, s.whole, s.parts])).toEqual([
      ["n1", true, [{ s: 0, e: 4 }]],
      ["n2", true, [{ s: 0, e: 4 }]],
      ["t1", false, [{ s: 1, e: 4 }, { s: 6, e: 10 }]],
    ]);
    expect(dialogueSpans(plan).map(s => [s.start, s.end, s.clip])).toEqual([[0, 4, "n1"], [5, 9, "n2"], [11, 14, "t1"], [16, 20, "t1"]]);
  });

  test("one speaker's sentences (spans under `join` s apart) are one part; a take layer with heard voices counts too", () => {
    const plan = { audio: [{ clipId: "a", role: "dialogue", at: 0, duration: 20, volume: 1, speech: [{ start: 1, end: 3 }, { start: 3.5, end: 5 }, { start: 8, end: 9 }] },
      { clipId: "m", role: "narration", music: true, at: 0, duration: 5 }],
    layers: [{ type: "media", clipId: "v", take: true, hasAudio: true, volume: 1, at: 30, duration: 10, speech: [{ start: 32, end: 35 }] },
      { type: "media", clipId: "silent", take: true, hasAudio: true, volume: 0, at: 30, duration: 10, speech: [{ start: 32, end: 35 }] },
      { type: "media", clipId: "broll", hasAudio: true, volume: 1, at: 40, duration: 5 }] };
    expect(dialogueSources(plan).map(s => [s.entry.clipId, s.kind, s.parts])).toEqual([
      ["a", "audio", [{ s: 1, e: 5 }, { s: 8, e: 9 }]],
      ["v", "layer", [{ s: 2, e: 5 }]],
    ]);
  });

  test("the compiler marks where the level goes: after the clip's own effects, before regions' and the sound design's gain", () => {
    const plan = compile(doc({ region: true }), registry);
    const n1 = plan.audio.find(a => a.clipId === "n1");
    expect(n1.levelAt).toBe(0);
    expect(plan.audio.find(a => a.clipId === "t1").take).toBe(true);
  });
});

describe("the gain", () => {
  test("to the target, capped at +12 dB, held back under the true-peak ceiling", () => {
    expect(partGain({ integrated: -21.4, truePeak: -5.2 })).toEqual({ db: 3.4, reason: null });
    expect(partGain({ integrated: -40, truePeak: -30 })).toEqual({ db: 12, reason: "capped" });
    expect(partGain({ integrated: -24, truePeak: -3 })).toEqual({ db: 2, reason: "peak" }); // +6 would peak at +3 dBTP
    expect(partGain({ integrated: null, truePeak: null })).toEqual({ db: 0, reason: "silent" });
    expect(partGain({ integrated: -10, truePeak: -1 })).toEqual({ db: -8, reason: null });
    expect(dialogueOptions({ dialogueLufs: null }).lufs).toBe(null);
    expect(dialogueOptions({ dialogueMaxGainDb: 6 }).maxGainDb).toBe(6);
  });

  test("a whole clip gets a plain gain; voice parts a ramped envelope that is flat inside each part and 0 between", async () => {
    const plan = compile(doc(), registry);
    const loud = { n1: -30, n2: -12 };
    await levelDialogue(plan, { measure: async (src, part) => ({ integrated: src.entry.clipId === "t1" ? (part.s < 5 ? -16 : -24) : loud[src.entry.clipId], truePeak: -20 }) });
    const n1 = plan.audio.find(a => a.clipId === "n1"), t1 = plan.audio.find(a => a.clipId === "t1");
    expect(levelFilters(n1.level)).toEqual(["volume=12dB"]);
    expect(levelFilters(plan.audio.find(a => a.clipId === "n2").level)).toEqual(["volume=-6dB"]);
    expect(clipGainDb({ level: t1.level }, 2)).toBeCloseTo(-2, 6);
    expect(clipGainDb({ level: t1.level }, 8)).toBeCloseTo(6, 6);
    expect(clipGainDb({ level: t1.level }, 5.5)).toBeCloseTo(0, 6); // between the person and the Assistant: as recorded
    expect(levelFilters(t1.level)[1]).toMatch(/^volume='pow\(10,\(.*\)\/20\)':eval=frame$/);
    // the render places it in the voice's chain; the preview plays the same terms on top of the bed envelope
    const args = buildFfmpegArgs(plan, { mediaPath: r => r, overlayPath: () => "", out: "o.wav", streams: "a", premaster: true }).join(" ");
    expect(args).toMatch(/asetpts=PTS-STARTPTS,volume=12dB,adelay=0:all=1\[a0\]/);
    expect(args).toMatch(/asetpts=PTS-STARTPTS,asetnsamples=n=64:p=0,volume='pow/);
    expect(clipGainDb({ env: [{ kind: "level", db: -3, s: -1e6, e: 1e6, a: 1, r: 1 }], level: n1.level }, 1)).toBeCloseTo(9, 6);
  });

  test("a region's deliberate level is applied after the dialogue level, so levelling never undoes it", async () => {
    const plan = compile(doc({ region: true }), registry);
    const n1 = plan.audio.find(a => a.clipId === "n1");
    expect(n1.filters.some(f => f.includes("volume='pow"))).toBe(true); // the region's gain is in the clip's filters
    await levelDialogue(plan, { measure: async () => ({ integrated: -24, truePeak: -20 }) });
    const args = buildFfmpegArgs(plan, { mediaPath: r => r, overlayPath: () => "", out: "o.wav", streams: "a", premaster: true }).join(" ");
    const chain = args.split(";\n").find(l => l.endsWith("[a0]"));
    expect(chain.indexOf("volume=6dB")).toBeGreaterThan(0);
    expect(chain.indexOf("volume=6dB")).toBeLessThan(chain.indexOf("volume='pow")); // measured without it, applied before it
    const own = measureArgs(dialogueSources(plan)[0], { s: 0, e: 4 }, "f.wav").join(" ");
    expect(own).not.toContain("volume='pow");
  });

  test("off when the exporter says so; the live mix's master gain follows the dialogue target", async () => {
    const plan = compile(doc(), registry);
    const report = await levelDialogue(plan, { measure: async () => { throw new Error("not measured when off"); }, options: { lufs: null } });
    expect(report).toEqual([]);
    expect(plan.audio.some(a => a.level)).toBe(false);
    expect(liveGainDb({})).toBe(4);
    expect(liveGainDb({ loudnessLufs: -14, dialogueLufs: -20 })).toBe(6);
  });

  test("ebur128's summary is read, and a part is measured once per content", async () => {
    expect(parseLoudness("x\n  Summary:\n  Integrated loudness:\n    I:         -21.4 LUFS\n  True peak:\n    Peak:       -5.2 dBFS")).toEqual({ integrated: -21.4, truePeak: -5.2 });
    expect(parseLoudness("Summary:\n I: -70.0 LUFS\n Peak: -inf dBFS")).toEqual({ integrated: -70, truePeak: null });
    const plan = compile(doc(), registry);
    let runs = 0;
    const cache = new Map();
    const measure = cachedMeasure({ cache, content: rel => `sha:${rel}`, mediaPath: rel => rel, run: async () => { runs++; return { code: 0, stderr: "Summary: I: -20.0 LUFS Peak: -6.0 dBFS" }; } });
    await levelDialogue(plan, { measure });
    expect(runs).toBe(4);
    await levelDialogue(compile(doc(), registry), { measure });
    expect(runs).toBe(4);
    expect(cache.size).toBe(4);
  });
});

describe.skipIf(!hasFfmpeg)("in a real mix", () => {
  let dir;
  const media = rel => path.join(dir, rel);
  const run = (cmd, args, o) => runProcess(cmd, args, o);
  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "studio-dialogue-"));
    await mkdir(path.join(dir, "media"), { recursive: true });
    // voice-like sources: a 300 Hz tone with a syllable-rate tremolo, at very different levels
    const tone = (amp, gate = "1") => `aevalsrc='(${gate})*${amp}*(0.6+0.4*sin(2*PI*4*t))*sin(2*PI*300*t)':s=48000`;
    const make = (name, expr, seconds) => spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", expr, "-t", String(seconds), "-ac", "1", media(`media/${name}`)]);
    make("vo1.wav", tone(0.1), 4);                                          // a quiet narrator
    make("vo2.wav", tone(0.4), 4);                                          // a loud one
    make("take.wav", tone(1, "if(between(t,1,4),0.35,if(between(t,6,10),0.12,0))"), 11); // the person loud, the Assistant quiet
    make("bed.wav", "anoisesrc=color=pink:amplitude=0.01:r=48000", 30);
  });
  afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

  const mixOf = async (plan, name) => {
    const out = path.join(dir, name);
    const res = await runProcess("ffmpeg", buildFfmpegArgs(plan, { mediaPath: media, overlayPath: () => "", out, streams: "a", premaster: true }));
    expect(res.code).toBe(0);
    return out;
  };
  const voices = async (plan, file) => {
    const spans = judgedDialogue(plan, { min: 1.5 });
    return Promise.all(spans.map(async s => ({ ...s, lufs: await spanLoudness(file, s.start, s.end - s.start, { run }) })));
  };

  test("without levelling the voices are far apart (the old mix), and the QA check says which", async () => {
    const plan = compile(doc(), registry);
    const heard = await voices(plan, await mixOf(plan, "raw.wav"));
    const spread = Math.max(...heard.map(v => v.lufs)) - Math.min(...heard.map(v => v.lufs));
    expect(spread).toBeGreaterThan(10);
    const d = dialogueFindings(heard, plan);
    expect(d.findings.length).toBeGreaterThan(0);
  });

  test("levelled, every voice in the mix is within ±1 LU of the target and the QA check passes", async () => {
    const plan = compile(doc(), registry);
    const cache = new Map();
    const report = await levelDialogue(plan, { measure: cachedMeasure({ cache, content: rel => rel, mediaPath: media, run: args => runProcess("ffmpeg", args) }) });
    expect(report.length).toBe(4);
    expect(report.every(r => Number.isFinite(r.lufs) && r.gainDb !== 0)).toBe(true);
    const mix = await mixOf(plan, "levelled.wav");
    const heard = await voices(plan, mix);
    expect(heard.length).toBe(4);
    // the bed (ducked 12 dB under the voices) adds a little; every voice lands on the target
    for (const v of heard) expect(Math.abs(v.lufs - DIALOGUE.lufs)).toBeLessThan(1);
    expect(dialogueFindings(heard, plan).findings).toEqual([]);
    // and the audio check reports the voices it judged
    const result = await audioCheck.run({ plan, state: doc(), speech: new Map(), media: { mix }, run, options: { audio: { target: -18, tolerance: 3 } } });
    expect(result.meta.dialogue.parts).toBe(4);
    expect(result.findings.filter(f => /voice/.test(f.message))).toEqual([]);
  });

  test("the renderer caches measurements per document and the live preview's plan carries the same gains", async () => {
    const state = { ...doc(), errors: [], revision: "r1" };
    const docDir = { dir, resolveMedia: media, state: async () => state };
    const renderer = new OfflineRenderer({ registry });
    const plan = compile(state, registry);
    await renderer.levelDialogue(docDir, state, plan, {});
    const cached = JSON.parse(await readFile(path.join(dir, "renders", "cache", "dialogue-loudness.json"), "utf8"));
    expect(Object.keys(cached).length).toBe(4);
    const service = { open: async () => docDir, registry, renderer };
    const c = await compilePreview(service, Error, { project: "p", format: "wide" });
    const levels = Object.fromEntries(c.plan.audio.filter(a => a.level).map(a => [a.clipId, a.level.map(t => t.db)]));
    expect(levels).toEqual(Object.fromEntries(plan.audio.filter(a => a.level).map(a => [a.clipId, a.level.map(t => t.db)])));
    expect(Object.keys(levels).sort()).toEqual(["n1", "n2", "t1"]);
  });
});
