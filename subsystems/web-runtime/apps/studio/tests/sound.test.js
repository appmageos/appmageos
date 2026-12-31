// Sound design (STUDIO-sound): the bed's ducking envelope and section swells, the voice chain and its
// loudness match, sound effects placed from take events / transitions / cards, the licence-clean library, the
// listen-check scanner (clicks, clipping), and a real two-pass master measured with ebur128.
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import {
  BED_DEFAULTS, bedFilters, bedTerms, envelopeDb, speechSpans, sectionMarks, termExpression, voiceFilters, voiceGain,
  clippedRuns, clickFrames, MixScanner, takeClicks, planSfx, cardLayers, overlayTransitionCuts, masterMix, masterArgs, cleanMusicFilters, duckingDepth, rmsWindows,
} from "../src/server/render/AudioDesign.js";
import { builtinSounds, licenseProblems, localSounds, recipeArgs, noteHz, loopHz, CLEAN_LICENSES, renderSound } from "../src/server/render/SoundLibrary.js";
import { buildFfmpegArgs } from "../src/server/render/FfmpegGraph.js";
import { compile } from "../src/server/engine/Compiler.js";
import { createDefaultRegistry } from "../src/server/engine/plugins/builtins.js";
import { runProcess, measureLoudness } from "../src/server/render/MediaProbe.js";
import { decodeMono, scanFile, withoutDucking, classifyClicks } from "../src/server/services/StudioSound.js";

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
const lic = { id: "CC0-1.0" };
const registry = createDefaultRegistry();

/** A document: a 20 s take, two narration lines (2-6 s, 10-14 s), a chapter card at 7-9 s, a looping bed. */
const doc = ({ bed = {}, voice = null } = {}) => ({
  document: { id: "d", title: "D", fps: 30, formats: [{ id: "wide", width: 1920, height: 1080 }], style: { locale: "en" }, outputs: [] },
  assets: { assets: [
    { id: "rec", kind: "video", media: "media/r.mkv", facts: { duration: 30, hasAudio: false }, license: lic },
    { id: "vo1", kind: "audio", media: "media/vo1.wav", facts: { duration: 4 }, license: lic },
    { id: "vo2", kind: "audio", media: "media/vo2.wav", facts: { duration: 4 }, license: lic },
    { id: "bed", kind: "audio", media: "media/bed.flac", facts: { duration: 32 }, license: lic },
  ] },
  structure: { scenes: [] },
  presentation: { tracks: [
    { id: "v", kind: "video", clips: [{ id: "c1", asset: "asset:rec", at: 0, duration: 20, effects: [] }], effects: [] },
    { id: "chapters", kind: "composition", clips: [{ id: "ch1", template: "lower-third", params: { text: "Two" }, at: 7, duration: 2, effects: [] }], effects: [] },
    { id: "n", kind: "audio", role: "narration", clips: [
      { id: "n1", asset: "asset:vo1", at: 2, effects: voice ? [{ plugin: "voice", params: voice }] : [] },
      { id: "n2", asset: "asset:vo2", at: 10, effects: [] }], effects: [] },
    { id: "music", kind: "audio", role: "music", clips: [{ id: "m1", asset: "asset:bed", at: 0, loop: true, effects: [{ plugin: "bed", params: bed }] }], effects: [] },
  ], captions: { from: "none" }, overrides: {} },
});

describe("music bed", () => {
  test("the compiler turns the bed processor into a ducking envelope from where the narration is", () => {
    const plan = compile(doc(), registry); // the old code has no `bed` plugin and throws here
    const m = plan.audio.find(a => a.clipId === "m1");
    expect(m.duration).toBe(20);
    expect(m.design).toEqual([{ plugin: "bed", ducks: 2, swells: 1 }]);
    const vol = m.filters.find(f => f.startsWith("volume="));
    expect(vol).toContain("eval=frame");
    expect(m.filters[0]).toBe("asetnsamples=n=8:p=0");
    expect(m.filters.some(f => f.startsWith("afade=t=out:st=17:d=3"))).toBe(true);
  });

  test("the envelope is exactly -duckDb under speech, 0 between, smooth, and down before the first word", () => {
    const plan = compile(doc(), registry);
    const sections = sectionMarks(plan);
    expect(sections).toEqual([{ start: 7, end: 9, clip: "ch1" }]);
    const terms = bedTerms({ at: 0, duration: 20, speech: speechSpans(plan.audio.filter(a => a.role !== "music")), sections, params: {} });
    expect(envelopeDb(terms, 4)).toBeCloseTo(-12, 6);
    expect(envelopeDb(terms, 12)).toBeCloseTo(-12, 6);
    expect(envelopeDb(terms, 2)).toBeCloseTo(-12, 6);           // already down when the line starts (attack before it)
    expect(envelopeDb(terms, 2 - BED_DEFAULTS.attack)).toBeCloseTo(0, 6);
    expect(envelopeDb(terms, 8)).toBeCloseTo(4, 6);             // swell on the chapter card
    expect(envelopeDb(terms, 18)).toBeCloseTo(0, 6);
    // smooth: about the raised cosine's peak slope (12 dB over 0.35 s: ~0.54 dB per 10 ms), never a jump
    let worst = 0;
    for (let t = 0.01; t < 20; t += 0.01) worst = Math.max(worst, Math.abs(envelopeDb(terms, t) - envelopeDb(terms, t - 0.01)));
    expect(worst).toBeLessThan(0.8); // where the release and the card swell overlap it is a little steeper than one ramp
  });

  test("short gaps stay ducked; the expression matches the JS envelope", () => {
    const spans = speechSpans([{ role: "narration", at: 1, duration: 2 }, { role: "narration", at: 3.6, duration: 2 }, { role: "music", at: 0, duration: 9 }]);
    expect(spans).toEqual([{ start: 1, end: 5.6 }]);
    const term = { kind: "duck", db: -12, s: 1, e: 5.6, a: 0.35, r: 0.9 };
    const expr = termExpression(term).replace(/PI/g, "Math.PI").replace(/cos/g, "Math.cos").replace(/^if\(/, "iff(");
    const clip = (x, a, b) => Math.min(b, Math.max(a, x));
    const between = (x, a, b) => x >= a && x <= b, iff = (c, a, b) => (c ? a : b);
    for (const t of [0.5, 0.8, 1, 3, 5.6, 6, 6.4, 7]) {
      const v = Function("t", "clip", "between", "iff", `return ${expr};`)(t, clip, between, iff);
      expect(v).toBeCloseTo(envelopeDb([term], t), 9);
    }
  });

  test("breath mode dips before the card then swells; sections fall back to scene starts", () => {
    const terms = bedTerms({ at: 0, duration: 20, speech: [], sections: [{ start: 7, end: 9 }], params: { sections: "breath" } });
    expect(envelopeDb(terms, 7)).toBeCloseTo(-14, 6);
    expect(envelopeDb(terms, 8.5)).toBeCloseTo(4, 6);
    expect(sectionMarks({ layers: [], scenes: [{ id: "a", start: 0 }, { id: "b", start: 12 }] })).toEqual([{ start: 12, end: 12, clip: null }]);
    expect(bedFilters({ terms: [], duration: 2, params: { fadeIn: 1.5, fadeOut: 3 } })).toEqual(["afade=t=in:st=0:d=1:curve=hsin", "afade=t=out:st=1:d=1:curve=hsin"]);
  });

  test("until ends a looping bed at a chapter's last clip instead of filling the timeline", () => {
    const s = doc();
    s.presentation.tracks[3].clips[0].until = { clip: "ch1", offset: 0 };
    const m = compile(s, registry).audio.find(a => a.clipId === "m1");
    expect(m.duration).toBe(9);
    expect(m.filters.some(f => f.startsWith("afade=t=out:st=6:d=3"))).toBe(true);
  });
});

describe("voice", () => {
  test("the voice processor chains gain, high-pass, presence, de-esser and compression", () => {
    const plan = compile(doc({ voice: { gainDb: 3.5 } }), registry);
    const n1 = plan.audio.find(a => a.clipId === "n1");
    expect(n1.filters).toEqual(voiceFilters({ gainDb: 3.5 }));
    expect(n1.filters[0]).toBe("volume=3.5dB");
    expect(n1.filters.some(f => f.startsWith("highpass=f=80"))).toBe(true);
    expect(n1.filters.some(f => f.startsWith("deesser="))).toBe(true);
    expect(n1.filters.some(f => f.startsWith("acompressor="))).toBe(true);
  });

  test("loudness match holds back a line that would peak over -1 dBTP; clipped recordings are found", () => {
    expect(voiceGain({ integrated: -24, truePeak: -10 })).toMatchObject({ gainDb: 6, capped: false });
    expect(voiceGain({ integrated: -24, truePeak: -4 })).toMatchObject({ gainDb: 3, capped: true, expected: { integrated: -21, truePeak: -1 } });
    expect(voiceGain({ integrated: null })).toMatchObject({ gainDb: 0, silent: true });
    const s = new Float32Array(1000).map((_, i) => 0.5 * Math.sin(i / 10));
    expect(clippedRuns(s)).toBe(0);
    s.fill(1, 100, 110); s.fill(-1, 400, 402);
    expect(clippedRuns(s)).toBe(1);
  });
});

describe("sound effects", () => {
  test("clicks come from button presses inside the clip, spaced; else from the shot list's cursor marks", () => {
    const events = [
      { type: "button", state: "pressed", v: 1.0 }, { type: "button", state: "released", v: 1.1 },
      { type: "button", state: "pressed", v: 1.05 }, { type: "button", state: "pressed", v: 3.2 }, { type: "button", state: "pressed", v: 9 },
    ];
    expect(takeClicks(events, { clipIn: 0.5, duration: 5 })).toEqual([0.5, 2.7]);
    const marks = [{ type: "director", kind: "cursor", v: 2, data: { action: "click" } }, { type: "director", kind: "cursor", v: 4, data: { action: "hover" } }];
    expect(takeClicks(marks, { clipIn: 0, duration: 10 })).toEqual([2]);
  });

  test("placement anchors to the clips (with), whooshes peak on the cut, pops skip crowded cards", () => {
    const placed = planSfx({
      clicks: [{ clip: "c1", offsets: [0.5, 2.7] }],
      transitions: [{ to: "c2", cut: 10, toAt: 10 }],
      cards: [{ clip: "ch1", at: 7 }, { clip: "lt", at: 7.3 }, { clip: "end", at: 18 }],
    });
    expect(placed.map(p => p.id)).toEqual(["sfx-auto-click-1", "sfx-auto-click-2", "sfx-auto-transition-1", "sfx-auto-card-1", "sfx-auto-card-2"]);
    expect(placed[0]).toMatchObject({ asset: "asset:sfx-click-soft", with: { clip: "c1", offset: 0.5 }, volume: 0.3 });
    expect(placed[2]).toMatchObject({ asset: "asset:sfx-whoosh-soft", with: { clip: "c2", offset: -0.4 } });
    expect(placed.filter(p => p.kind === "card").map(p => p.with.clip)).toEqual(["ch1", "end"]);
    const cards = cardLayers({ layers: [
      { type: "overlay", clipId: "ch1", trackId: "chapters", template: "brand-chapter" }, { type: "overlay", clipId: "caption-1", trackId: "captions", template: "captions" },
      { type: "overlay", clipId: "c1-cursor", trackId: "cursor" }, { type: "overlay", clipId: "b", trackId: "gfx", template: "speed-badge" }, { type: "media", clipId: "c1" },
    ] });
    expect(cards.map(c => c.clipId)).toEqual(["ch1"]);
  });

  test("placed effects compile on the sfx-auto track at their anchored times", () => {
    const s = doc();
    s.assets.assets.push({ id: "sfx-click-soft", kind: "audio", media: "media/click.flac", facts: { duration: 0.07 }, license: lic });
    const clips = planSfx({ clicks: [{ clip: "c1", offsets: [1.25] }] }).map(({ kind, ...c }) => ({ ...c, effects: [] }));
    s.presentation.tracks.push({ id: "sfx-auto", kind: "audio", role: "sfx", clips, effects: [] });
    const a = compile(s, registry).audio.find(x => x.clipId === "sfx-auto-click-1");
    expect(a).toMatchObject({ at: 1.25, role: "sfx", volume: 0.3 });
  });
});

describe("library and licences", () => {
  test("every built-in sound is CC0, self-synthesised, with a source and a recipe; nothing is downloaded", async () => {
    const sounds = await builtinSounds();
    expect(sounds.map(s => s.id).sort()).toEqual(["calm-pad", "click-soft", "click-tap", "phone-ring", "pop-soft", "soft-pulse", "whoosh-soft"]);
    for (const s of sounds) {
      expect(licenseProblems(s)).toEqual([]);
      expect(s.license.id).toBe("CC0-1.0");
      expect(s.license.source).toMatch(/self-synthesised/);
      const args = recipeArgs(s, "/tmp/x.flac").join(" ");
      expect(args).not.toMatch(/https?:|-i \/|\.mp3|\.wav/); // made from lavfi sources only
    }
  });

  test("bed frequencies are whole cycles per loop, so loops are seamless", async () => {
    expect(noteHz("A4")).toBeCloseTo(440, 9);
    expect(noteHz("C4")).toBeCloseTo(261.6256, 3);
    const f = loopHz(noteHz("E4"), 32);
    expect(Math.abs(f * 32 - Math.round(f * 32))).toBeLessThan(1e-9);
    // resampling, filtering and echo run over two loops and the second is cut out sample-exact (a seam click otherwise)
    const bed = (await builtinSounds()).find(s => s.id === "calm-pad");
    const chain = recipeArgs(bed, "o.flac")[recipeArgs(bed, "o.flac").indexOf("-af") + 1];
    expect(chain.indexOf("aresample=48000")).toBeLessThan(chain.indexOf("atrim=start_sample=1536000:end_sample=3072000"));
    expect(chain.indexOf("aecho")).toBeLessThan(chain.indexOf("atrim"));
  });

  test("the local library accepts only clean licences and says why it rejects the rest", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "studio-lib-"));
    try {
      const dir = path.join(root, "sound-library");
      await mkdir(dir, { recursive: true });
      for (const f of ["a.flac", "b.mp3", "c.mp3", "d.mp3"]) await writeFile(path.join(dir, f), "x");
      await writeFile(path.join(dir, "manifest.json"), JSON.stringify({ sounds: [
        { id: "mine", file: "a.flac", kind: "music", license: { id: "CC0-1.0", source: "freesound.org/s/1 (CC0)" } },
        { id: "by-no-credit", file: "b.mp3", license: { id: "CC-BY-4.0", source: "x" } },
        { id: "pixabay", file: "c.mp3", license: { id: "Pixabay", source: "pixabay.com" } },
        { id: "escape", file: "../../etc/passwd", license: { id: "CC0-1.0", source: "x" } },
        { id: "no-source", file: "d.mp3", license: { id: "CC0-1.0" } },
      ] }));
      const lib = await localSounds(root);
      expect(lib.sounds.map(s => s.id)).toEqual(["mine"]);
      expect(lib.rejected.map(r => r.id)).toEqual(["by-no-credit", "pixabay", "escape", "no-source"]);
      expect(lib.rejected[1].problems[0]).toMatch(/not one Studio uses/);
      expect(CLEAN_LICENSES).not.toContain("Pixabay");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test("music cleaning adds headroom, de-clicks and limits true peaks", () => {
    const f = cleanMusicFilters();
    expect(f[0]).toBe("volume=-6dB");
    expect(f).toContain("adeclick=w=55:o=75");
    expect(f.join(",")).toMatch(/aresample=192000,alimiter=limit=0\.7079:.*latency=1,aresample=48000/);
  });
});

describe("listen-check", () => {
  test("the scanner finds a click (second-difference crest > 9, peak > 0.02) and not a clean tone", () => {
    const rate = 48000;
    const s = new Float32Array(rate).map((_, i) => 0.2 * Math.sin((2 * Math.PI * 220 * i) / rate));
    expect(clickFrames(s, rate)).toEqual([]);
    s[24010] += 0.3;
    const clicks = clickFrames(s, rate);
    expect(clicks).toHaveLength(1);
    expect(clicks[0]).toBeCloseTo(0.5, 1);
    // streamed in odd chunks: the same answer
    const scan = new MixScanner(rate);
    for (let i = 0; i < s.length; i += 777) scan.push(s.subarray(i, i + 777));
    expect(scan.result().clicks).toEqual(clicks);
    // a step far below hearing (codec noise on a smooth pad) is not a click
    const t = new Float32Array(rate).map((_, i) => 0.2 * Math.sin((2 * Math.PI * 110 * i) / rate));
    t[12000] += 0.002;
    expect(clickFrames(t, rate)).toEqual([]);
  });

  test("mix clicks are sorted: on a sound effect or in speech is expected, elsewhere is a fault", () => {
    const plan = { audio: [{ role: "sfx", at: 5, duration: 0.07 }, { role: "narration", at: 8, duration: 3 }, { role: "music", at: 0, duration: 20 }] };
    expect(classifyClicks([5.03, 9.5, 14.2], plan)).toEqual({ sfx: [5.03], speech: [9.5], other: [14.2] });
  });

  test("ducking depth compares the bed's RMS under speech with between lines", () => {
    const rms = Array.from({ length: 300 }, (_, i) => (i >= 80 && i < 160 ? -36 : -24));
    const d = duckingDepth(rms, { window: 0.1, speech: [{ start: 8, end: 16 }], sections: [], duration: 30 });
    expect(d.depthDb).toBeCloseTo(12, 6);
    expect(rmsWindows(new Float32Array(800).fill(0.5), 8000)).toEqual([20 * Math.log10(0.5)]);
  });
});

describe("master", () => {
  test("the audio pass can write an unmastered float mix (no loudnorm) for the two-pass master", () => {
    const plan = compile(doc(), registry);
    const p = buildFfmpegArgs(plan, { mediaPath: r => r, overlayPath: () => "", out: "mix.wav", streams: "a", premaster: true });
    const graph = p[p.indexOf("-filter_complex") + 1];
    expect(graph).not.toContain("loudnorm");
    expect(p).toContain("pcm_f32le");
    const single = buildFfmpegArgs(plan, { mediaPath: r => r, overlayPath: () => "", out: "mix.m4a", streams: "a" });
    expect(single[single.indexOf("-filter_complex") + 1]).toContain("loudnorm=I=-14:TP=-1");
  });

  test("masterMix: measure, one gain to the target, limit under the true-peak ceiling, correct once", async () => {
    const runs = [];
    const measures = [{ integrated: -20.5, truePeak: -6 }, { integrated: -14.8, truePeak: -1.6 }, { integrated: -14.05, truePeak: -1.5 }];
    const removed = [];
    const r = await masterMix({ run: async a => runs.push(a), measure: async () => measures.shift(), mixArgs: out => ["mix", out], out: "/x/a.m4a", remove: async f => removed.push(f) });
    expect(runs[0]).toEqual(["mix", "/x/a.m4a.premaster.wav"]);
    expect(runs[1].join(" ")).toContain("volume=6.5dB");
    expect(runs[2].join(" ")).toContain("volume=7.3dB");
    expect(r).toMatchObject({ gainDb: 7.3, passes: 2, master: { integrated: -14.05 } });
    expect(removed).toEqual(["/x/a.m4a.premaster.wav"]);
    expect(masterArgs({ input: "i.wav", out: "o.m4a", gainDb: 0, truePeakDb: -1 }).join(" ")).toMatch(/alimiter=limit=0\.8414/);
  });

  test.skipIf(!hasFfmpeg)("real mix: voice + ducked bed + effects master to -14 LUFS, <= -1 dBTP, and the bed ducks ~12 dB", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "studio-sound-"));
    try {
      const run = async (prog, args) => { const r = await runProcess(prog, args); if (r.code !== 0) throw new Error(r.stderr); return r; };
      const sounds = await builtinSounds();
      const bed = await renderSound(sounds.find(s => s.id === "calm-pad"), { cacheDir: dir, run: runProcess });
      const click = await renderSound(sounds.find(s => s.id === "click-soft"), { cacheDir: dir, run: runProcess });
      // a speech stand-in: band-limited noise in syllables
      for (const n of ["vo1", "vo2"]) {
        await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "anoisesrc=d=4:c=pink:a=0.3:seed=3", "-af",
          "highpass=f=200,lowpass=f=3500,asetnsamples=n=8:p=0,volume='0.3+0.7*abs(sin(2*PI*2.5*t))':eval=frame,afade=t=in:d=0.05,afade=t=out:st=3.9:d=0.1", "-ar", "48000", "-ac", "1", path.join(dir, `${n}.wav`)]);
      }
      const s = doc();
      s.assets.assets.find(a => a.id === "bed").facts.duration = 32;
      s.assets.assets.push({ id: "sfx-click-soft", kind: "audio", media: "media/click.flac", facts: { duration: 0.07 }, license: lic });
      s.presentation.tracks.splice(0, 2, { id: "chapters", kind: "composition", clips: [{ id: "ch1", template: "lower-third", params: { text: "Two" }, at: 7, duration: 2, effects: [] }], effects: [] });
      s.presentation.duration = 20;
      s.presentation.tracks.push({ id: "sfx-auto", kind: "audio", role: "sfx", clips: [{ id: "k1", asset: "asset:sfx-click-soft", at: 7, volume: 0.3, effects: [] }], effects: [] });
      const files = { "media/bed.flac": bed, "media/vo1.wav": path.join(dir, "vo1.wav"), "media/vo2.wav": path.join(dir, "vo2.wav"), "media/click.flac": click };
      const plan = compile(s, registry);
      const out = path.join(dir, "mix.m4a");
      const res = await masterMix({ run: args => run("ffmpeg", args), measure: f => measureLoudness(f), out, remove: f => rm(f, { force: true }),
        mixArgs: o => buildFfmpegArgs(plan, { mediaPath: r => files[r], overlayPath: () => "", out: o, streams: "a", premaster: true }) });
      const final = await measureLoudness(out);
      expect(Math.abs(final.integrated - -14)).toBeLessThanOrEqual(0.5);
      expect(final.truePeak).toBeLessThanOrEqual(-1);
      expect(res.passes).toBeGreaterThanOrEqual(1);
      // the bed alone, as soundCheck renders it, with and without ducking
      const stemRms = async (p, name) => {
        const stem = path.join(dir, name);
        await run("ffmpeg", buildFfmpegArgs({ ...p, audio: p.audio.filter(a => a.role === "music"), layers: [] }, { mediaPath: r => files[r], overlayPath: () => "", out: stem, streams: "a", premaster: true }));
        const rms = [];
        let acc = 0, n = 0;
        await decodeMono(stem, { rate: 8000, onSamples: x => { for (const v of x) { acc += v * v; if (++n === 800) { rms.push(20 * Math.log10(Math.sqrt(acc / n))); acc = 0; n = 0; } } } });
        return rms;
      };
      const wet = await stemRms(plan, "wet.wav");
      const dry = await stemRms(compile(withoutDucking(s), registry), "dry.wav");
      const depth = duckingDepth(wet, { dry, window: 0.1, speech: speechSpans(plan.audio), sections: sectionMarks(plan), duration: 20 });
      expect(Math.abs(depth.depthDb - 12)).toBeLessThan(0.5);
      expect(Math.abs(depth.betweenChange)).toBeLessThan(0.5);
      // The click sound is in the mix, begins at its 7 s to the sample, and changes nothing before.
      const samples = async (state, name) => {
        const file = path.join(dir, name), all = [];
        await run("ffmpeg", buildFfmpegArgs(compile(state, registry), { mediaPath: r => files[r], overlayPath: () => "", out: file, streams: "a", premaster: true }));
        await decodeMono(file, { rate: 48000, onSamples: x => { for (const v of x) all.push(v); } });
        return all;
      };
      const silent = { ...s, presentation: { ...s.presentation, tracks: s.presentation.tracks.filter(t => t.id !== "sfx-auto") } };
      const withClick = await samples(s, "with.wav"), without = await samples(silent, "without.wav");
      const differs = withClick.flatMap((v, i) => (Math.abs(v - without[i]) > 1e-4 ? [i] : []));
      expect(differs[0]).toBe(7 * 48000);
      expect(differs.at(-1)).toBeLessThan(7.07 * 48000);
      // No clipping, and no click but that sound's own start (the encoder spreads it into the 10 ms before).
      const scan = await scanFile(out);
      expect(scan.clippedRuns).toBe(0);
      expect(classifyClicks(scan.clicks, plan)).toMatchObject({ speech: [], other: [] });
      expect(scan.clicks.every(t => t >= 6.98 && t <= 7)).toBe(true);
      expect(scan.peakDb).toBeLessThan(-1);
    } finally { await rm(dir, { recursive: true, force: true }); }
  }, 120000);
});



// 2026-12-09 transitions sample: a logo wipe or light sweep hides a cut, so it gets a whoosh on its midpoint, not a card pop.
test("overlay transitions get a whoosh on the cut they hide, not a pop", () => {
  const plan = { layers: [
    { type: "overlay", clipId: "wipe", template: "logo-wipe", at: 10, duration: 1.2 },
    { type: "overlay", clipId: "sweep", template: "light-sweep", at: 20, duration: 1 },
    { type: "overlay", clipId: "ch", template: "brand-chapter", at: 30, duration: 3 },
  ] };
  expect(cardLayers(plan).map(l => l.clipId)).toEqual(["ch"]);
  const cuts = overlayTransitionCuts(plan);
  expect(cuts).toEqual([{ to: "wipe", cut: 10.6, toAt: 10 }, { to: "sweep", cut: 20.5, toAt: 20 }]);
  const placed = planSfx({ transitions: cuts });
  expect(placed.map(p => [p.with.clip, p.with.offset, p.asset])).toEqual([["wipe", 0.2, "asset:sfx-whoosh-soft"], ["sweep", 0.1, "asset:sfx-whoosh-soft"]]);
});
