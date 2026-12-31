// Render-pass tests. The graph test is pure; the encode test runs the real
// ffmpeg (skipped when it is absent) with generated media, no overlays, and
// checks the output with ffprobe — duration, streams, and that ducking and
// loudness normalization produce a valid file.
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { buildFfmpegArgs } from "../src/server/render/FfmpegGraph.js";
import { runProcess, probeMedia } from "../src/server/render/MediaProbe.js";
import { OfflineRenderer } from "../src/server/render/OfflineRenderer.js";
import { StudioDocument } from "../src/server/engine/StudioDocument.js";
import { compile } from "../src/server/engine/Compiler.js";
import { fadeAt } from "../src/client/preview/curves.js";
import { createDefaultRegistry } from "../src/server/engine/plugins/builtins.js";

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

const plan = () => ({
  documentId: "d", title: "D", locale: "en", format: { id: "wide", width: 640, height: 360 }, fps: 30, duration: 4,
  layers: [
    { clipId: "c1", trackIndex: 0, type: "media", mediaKind: "video", media: "media/v.mp4", at: 0, in: 1, duration: 3, filters: ["fade=t=in:st=0:d=0.4:alpha=1"], handlesScale: false, hasAudio: true, volume: 1 },
    { clipId: "i1", trackIndex: 0, type: "media", mediaKind: "image", media: "media/i.png", at: 3, in: 0, duration: 1, filters: [], handlesScale: false, hasAudio: false, volume: 1 },
    { clipId: "t1", trackIndex: 1, type: "overlay", template: "lower-third", at: 0.5, duration: 2, params: {} },
  ],
  audio: [
    { clipId: "n1", role: "narration", media: "media/n.wav", at: 0.5, in: 0, duration: 2, volume: 1, loop: false, filters: [], duck: null },
    { clipId: "m1", role: "music", media: "media/m.wav", at: 0, in: 0, duration: 4, volume: 0.5, loop: true, filters: [], duck: { under: ["narration", "dialogue"], ratio: 8, threshold: 0.03, attack: 20, release: 400 } },
  ],
  cues: [],
});

describe("FfmpegGraph", () => {
  test("inputs, overlay chain, ducking sidechain and output mapping", () => {
    const args = buildFfmpegArgs(plan(), { mediaPath: r => `/doc/${r}`, overlayPath: l => `/cache/${l.clipId}.mkv`, out: "/out.mp4" });
    const fc = args[args.indexOf("-filter_complex") + 1];
    expect(args).toContain("/doc/media/v.mp4");
    expect(args).toContain("/cache/t1.mkv");
    expect(args.slice(args.indexOf("-stream_loop"), args.indexOf("-stream_loop") + 2)).toEqual(["-stream_loop", "-1"]);
    expect(fc).toContain("overlay=eof_action=pass:enable='between(t,0.5,2.5)'");
    expect(fc).toContain("setpts=round(PTS-STARTPTS+3/TB)");
    expect(fc).toMatch(/\[a0\]asplit=2\[a0s0\]\[a0s1\]/);
    expect(fc).toContain("sidechaincompress=threshold=0.03:ratio=8");
    expect(fc).toMatch(/apad=whole_dur=[\d.]+\[sp0\]/); // a bed outlasting the last line keeps playing
    expect(fc).toMatch(/\[sp0[^\]]*\]sidechaincompress/);
    expect(fc).toContain("loudnorm=I=-14:TP=-1");
    expect(fc).toContain("[la0]"); // video clip's own audio is mixed
    expect(args.at(-1)).toBe("/out.mp4");
  });

  test("every decoded input gets a fixed decoder thread count; generated sources do not", () => {
    const args = buildFfmpegArgs(plan(), { mediaPath: r => `/doc/${r}`, overlayPath: l => `/cache/${l.clipId}.mkv`, out: "/out.mp4", inputThreads: 3 });
    for (const file of ["/doc/media/v.mp4", "/doc/media/i.png", "/cache/t1.mkv"]) {
      const options = args.slice(0, args.indexOf(file) - 1);
      const own = options.slice(options.lastIndexOf("-i") + 1); // this input's own options
      expect(own.slice(own.indexOf("-threads"), own.indexOf("-threads") + 2)).toEqual(["-threads", "3"]);
    }
    expect(args.slice(0, args.indexOf("-filter_complex")).filter(a => a === "-threads").length).toBe(3);
  });

  test("the encode runs in its own memory-capped unit under systemd, directly otherwise", () => {
    const isolated = new OfflineRenderer({ isolate: true }).encodeCommand(["-i", "x"]);
    expect(isolated.program).toBe("systemd-run");
    expect(isolated.args).toContain("--property=OOMScoreAdjust=800");
    expect(isolated.args).toContain(`--property=MemoryMax=${isolated.memoryMax}`);
    expect(isolated.memoryMax).toBeLessThan(os.totalmem());
    expect(isolated.args.slice(-3)).toEqual(["ffmpeg", "-i", "x"]);
    expect(new OfflineRenderer({ isolate: false }).encodeCommand(["-i", "x"])).toEqual({ program: "ffmpeg", args: ["-i", "x"], unit: null });
  });

  test("a window keeps only the layers it shows, offsets earlier ones negatively, and encodes video only", () => {
    const args = buildFfmpegArgs(plan(), { mediaPath: r => `/doc/${r}`, overlayPath: l => `/cache/${l.clipId}.mkv`, out: "/p.mp4", window: { start: 2.6, end: 4 }, streams: "v" });
    const fc = args[args.indexOf("-filter_complex") + 1];
    expect(args).toContain("/doc/media/v.mp4"); // 0-3 overlaps
    expect(args).toContain("/doc/media/i.png"); // 3-4 overlaps
    expect(args).not.toContain("/cache/t1.mkv"); // 0.5-2.5 does not
    expect(args).not.toContain("/doc/media/n.wav");
    expect(args).toContain("color=c=black:s=640x360:r=30:d=1.4");
    expect(fc).toContain("setpts=round(PTS-STARTPTS+-2.6/TB)");
    expect(fc).toContain("enable='between(t,-2.6,0.4)'");
    expect(fc).not.toContain("aout");
    expect(args).toContain("-an");
    expect(args.slice(args.indexOf("-frames:v"), args.indexOf("-frames:v") + 2)).toEqual(["-frames:v", "42"]);
    expect(() => buildFfmpegArgs(plan(), { mediaPath: r => r, overlayPath: l => l, out: "x", window: { start: 0, end: 1 } })).toThrow();
  });

  test("the audio-only pass mixes every clip over the whole timeline without video", () => {
    const args = buildFfmpegArgs(plan(), { mediaPath: r => `/doc/${r}`, overlayPath: l => `/cache/${l.clipId}.mkv`, out: "/a.m4a", streams: "a" });
    const fc = args[args.indexOf("-filter_complex") + 1];
    expect(args).not.toContain("/cache/t1.mkv");
    expect(args).not.toContain("/doc/media/i.png");
    expect(args).toContain("/doc/media/v.mp4"); // its own audio is mixed
    expect(fc).not.toContain("vout");
    expect(fc).toContain("[la0]");
    expect(fc).toContain("loudnorm=I=-14");
    expect(args).toContain("-vn");
  });

  test("windows are frame aligned and short timelines stay one pass", () => {
    const r = new OfflineRenderer({ windowSeconds: 1.5 });
    expect(r.windows({ duration: 2, fps: 30 })).toEqual([{ start: 0, end: 2 }]);
    const w = r.windows({ duration: 4.5, fps: 30 });
    expect(w.length).toBe(3);
    expect(w.at(-1).end).toBe(4.5);
    for (const x of w) expect(Math.abs(x.start * 30 - Math.round(x.start * 30))).toBeLessThan(1e-9);
  });

  test("fit modes: contain letterboxes, cover crops around focus, blur fills behind the fitted media", () => {
    const p = plan();
    p.layers[0].fit = "cover"; p.layers[0].focus = { x: 0.2, y: 0.5 };
    p.layers[1].fit = "blur";
    const fc = buildFfmpegArgs(p, { mediaPath: r => r, overlayPath: l => l.clipId, out: "o.mp4" });
    const graph = fc[fc.indexOf("-filter_complex") + 1];
    expect(graph).toContain("crop=640:360:(iw-640)*0.2:(ih-360)*0.5");
    expect(graph).toMatch(/split=2\[fb1\]\[ff1\]/);
    expect(graph).toContain("gblur=sigma=40");
    p.layers[0].fit = "contain";
    const g2 = (a => a[a.indexOf("-filter_complex") + 1])(buildFfmpegArgs(p, { mediaPath: r => r, overlayPath: l => l.clipId, out: "o.mp4" }));
    expect(g2).toContain("pad=640:360:(ow-iw)/2:(oh-ih)/2:color=black");
  });
});

describe("render cache key", () => {
  // Regression: a template change used to leave the whole-render key unchanged,
  // so a re-render after fixing a template returned the stale cached video.
  const state = {
    document: { id: "d", title: "D", fps: 30, formats: [{ id: "wide", width: 1920, height: 1080 }], style: { locale: "en" }, outputs: [] },
    assets: { assets: [] }, structure: { scenes: [] },
    presentation: { tracks: [{ id: "t", kind: "composition", muted: false, effects: [], clips: [{ id: "c", template: "lower-third", params: { text: "Hi" }, at: 0, duration: 2, effects: [] }] }],
      captions: { from: "none", template: "captions", burnIn: true }, overrides: {} },
  };
  test("changes when a template's page changes, even if the document does not", () => {
    const a = new OfflineRenderer({ registry: createDefaultRegistry() }).prepare(state);
    const changed = createDefaultRegistry();
    const original = changed.get("lower-third").impl.html;
    changed.get("lower-third").impl.html = args => original(args).replace("bottom:", "top:");
    const b = new OfflineRenderer({ registry: changed }).prepare(state);
    expect(JSON.stringify(b.plan)).toBe(JSON.stringify(a.plan));
    expect(b.overlays[0].key).not.toBe(a.overlays[0].key);
    expect(b.key).not.toBe(a.key);
    expect(new OfflineRenderer({ registry: createDefaultRegistry() }).prepare(state).key).toBe(a.key);
  });
});

describe.skipIf(!hasFfmpeg)("encode pass (real ffmpeg)", () => {
  let dir;
  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "studio-render-"));
    const gen = (args, out) => runProcess("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args, path.join(dir, out)]);
    await gen(["-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=5", "-f", "lavfi", "-i", "sine=f=440:d=5", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest"], "v.mp4");
    await gen(["-f", "lavfi", "-i", "testsrc=s=800x800:d=1", "-frames:v", "1"], "i.png");
    await gen(["-f", "lavfi", "-i", "sine=f=220:d=2"], "n.wav");
    await gen(["-f", "lavfi", "-i", "sine=f=660:d=1.5"], "m.wav");
  }, 60000); // four ffmpeg runs; the 5 s default hook limit was exceeded under host load
  afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

  test("the mix keeps its timeline when the first sound starts late (audio stays with the picture)", async () => {
    const p = { ...plan(), duration: 5, layers: [], cues: [],
      audio: [{ clipId: "n1", role: "narration", media: "media/n.wav", at: 2, in: 0, duration: 2, volume: 1, loop: false, filters: [], duck: null }] };
    const out = path.join(dir, "late.m4a");
    const args = buildFfmpegArgs(p, { mediaPath: m => path.join(dir, path.basename(m)), overlayPath: () => "", out, streams: "a" });
    await runProcess("ffmpeg", args.filter(a => !["-progress", "pipe:1"].includes(a)));
    const probe = await runProcess("ffprobe", ["-v", "error", "-show_entries", "stream=start_time,duration", "-of", "json", out]);
    const stream = JSON.parse(probe.stdout).streams[0];
    expect(Number(stream.start_time)).toBeLessThan(0.05); // was 1.98: the mix began at the first sound
    expect(Number(stream.duration)).toBeGreaterThan(4.9);
    const sd = await runProcess("ffmpeg", ["-hide_banner", "-i", out, "-af", "silencedetect=n=-40dB:d=0.3", "-f", "null", "-"]).catch(e => e);
    const end = Number(String(sd.stderr ?? sd.message).match(/silence_end: ([\d.]+)/)?.[1]);
    expect(end).toBeGreaterThan(1.9);
    expect(end).toBeLessThan(2.1);
  });

  test("a video's own sound fades with its picture, in the file and in the preview", async () => {
    const take = path.join(dir, "tone.mp4"), out = path.join(dir, "faded.m4a");
    spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=blue:s=64x36:r=30:d=4", "-f", "lavfi", "-i", "sine=frequency=440:duration=4", "-shortest", "-c:v", "libx264", "-c:a", "aac", take]);
    const clip = (effects) => compile({
      document: { id: "d", title: "D", fps: 30, formats: [{ id: "wide", width: 64, height: 36 }], style: {}, outputs: [] }, structure: { scenes: [] },
      assets: { assets: [{ id: "take", kind: "video", media: "tone.mp4", facts: { duration: 4, hasAudio: true }, license: { id: "own" } }] },
      presentation: { captions: { from: "none" }, overrides: {}, tracks: [{ id: "v", kind: "video", effects: [], clips: [{ id: "c", asset: "asset:take", at: 0, in: 0, out: 4, effects }] }] },
    }, createDefaultRegistry());
    const faded = clip([{ plugin: "fade", params: { in: 1, out: 2 } }]);
    const args = buildFfmpegArgs(faded, { mediaPath: () => take, overlayPath: () => "", out, streams: "a" });
    const done = spawnSync("ffmpeg", args);
    expect(done.stderr.toString()).toBe("");
    const loud = (at) => Number(/mean_volume: (-?[\d.]+)/.exec(spawnSync("ffmpeg", ["-hide_banner", "-ss", String(at), "-t", "0.1", "-i", out, "-af", "volumedetect", "-f", "null", "-"]).stderr.toString())[1]);
    const middle = loud(1.5);
    expect(loud(0.05)).toBeLessThan(middle - 15);
    expect(loud(3.85)).toBeLessThan(middle - 15);
    expect(Math.abs(loud(3) - (middle - 6))).toBeLessThan(1.5); // half way down
    const own = faded.layers[0].soundFilters; // what the preview's gain follows
    expect([0, 0.5, 1.5, 3, 4].map(t => fadeAt(own, t))).toEqual([0, 0.5, 1, 0.5, 0]);
    expect(clip([]).layers[0].soundFilters).toBeUndefined();
  });

  test("probe facts", async () => {
    const v = await probeMedia(path.join(dir, "v.mp4"));
    expect(v).toMatchObject({ kind: "video", facts: { width: 1280, height: 720, hasAudio: true } });
    expect(v.facts.duration).toBeCloseTo(5, 0);
    expect((await probeMedia(path.join(dir, "i.png"))).kind).toBe("image");
    expect((await probeMedia(path.join(dir, "n.wav"))).kind).toBe("audio");
  });

  test("full renderer without overlays produces an exact-length A/V file, then reuses its cache", async () => {
    const registry = createDefaultRegistry();
    const doc = await StudioDocument.create(path.join(dir, "e2e.amstudio"), { title: "E2E", formats: [{ id: "small", width: 640, height: 360 }] }, { registry });
    const lic = { id: "test" };
    const imp = async (f, id) => {
      const p = await probeMedia(path.join(dir, f));
      return doc.importMedia(path.join(dir, f), { id, kind: p.kind, facts: p.facts, license: lic, registry });
    };
    await imp("v.mp4", "rec"); await imp("i.png", "still"); await imp("n.wav", "vo"); await imp("m.wav", "music");
    await doc.patch([{ op: "replace", path: "/presentation/tracks", value: [
      { id: "v", kind: "video", clips: [
        { id: "c1", asset: "asset:rec", at: 0, in: 1, out: 4, effects: [{ plugin: "fade", params: { in: 0.3, out: 0.3 } }] },
        { id: "c2", asset: "asset:still", at: 3, duration: 1.5, effects: [{ plugin: "ken-burns", params: {} }] },
      ] },
      { id: "n", kind: "audio", role: "narration", clips: [{ id: "n1", asset: "asset:vo", at: 0.5 }] },
      { id: "m", kind: "audio", role: "music", clips: [{ id: "m1", asset: "asset:music", at: 0, loop: true, volume: 0.4, effects: [{ plugin: "duck", params: {} }] }] },
    ] }], { registry });

    const renderer = new OfflineRenderer({ registry, displayFactory: () => { throw new Error("no overlays expected"); } });
    const phases = [];
    const state = await doc.state(registry);
    const r = await renderer.render(doc, state, { exporter: { preset: "veryfast" }, onProgress: p => phases.push(p.phase) });
    expect(r.cached).toBe(false);
    expect(phases.at(-1)).toBe("done");
    const out = await probeMedia(path.join(doc.dir, r.file));
    expect(out.kind).toBe("video");
    expect(out.facts).toMatchObject({ width: 640, height: 360, hasAudio: true });
    expect(out.facts.duration).toBeGreaterThan(4.4);
    expect(out.facts.duration).toBeLessThan(4.6);
    // The record carries the file's own probed facts, so a check reads the real length.
    expect(r.measured).toMatchObject({ width: 640, height: 360, hasAudio: true });
    expect(Math.abs(r.measured.duration - out.facts.duration)).toBeLessThan(0.01);
    expect(r.warnings.filter(w => w.startsWith("video:"))).toEqual([]);
    const again = await renderer.render(doc, state, { exporter: { preset: "veryfast" } });
    expect(again).toMatchObject({ cached: true, file: r.file });
    // The file is named <project>-<format>-<key>.mp4, so a player (Media) reads its title from the MP4 title tag:
    // the project's own title, not the hash (2026-12-10).
    const titleOf = async (f) => JSON.parse((await runProcess("ffprobe", ["-v", "error", "-show_entries", "format_tags=title", "-of", "json", f])).stdout).format?.tags?.title;
    expect(await titleOf(path.join(doc.dir, r.file))).toBe("E2E");
    expect(r.file).toMatch(/-small-[0-9a-f]{16}\.mp4$/);
    const draft = await renderer.render(doc, state, { draft: true, exporter: { preset: "veryfast" } });
    expect(await titleOf(path.join(doc.dir, draft.file))).toBe("E2E (draft)");

    // Vertical cut of the same timeline: blur fill by default, the still cropped to cover.
    await doc.patch([
      { op: "add", path: "/document/formats/-", value: { id: "tall", width: 360, height: 640 } },
      { op: "replace", path: "/presentation/overrides", value: { tall: { fit: "blur", clips: { c2: { fit: "cover", focus: { x: 0.5, y: 0.5 } } } } } },
    ], { registry });
    const tall = await renderer.render(doc, await doc.state(registry), { formatId: "tall", exporter: { preset: "veryfast" } });
    const probed = await probeMedia(path.join(doc.dir, tall.file));
    expect(probed.facts).toMatchObject({ width: 360, height: 640, hasAudio: true });
    expect(probed.facts.duration).toBeGreaterThan(4.4);
  }, 60000);

  test("a windowed render matches the single-pass render frame for frame, with the same length and audio", async () => {
    const registry = createDefaultRegistry();
    const doc = await StudioDocument.create(path.join(dir, "win.amstudio"), { title: "Win", formats: [{ id: "small", width: 640, height: 360 }] }, { registry });
    const p = await probeMedia(path.join(dir, "v.mp4"));
    await doc.importMedia(path.join(dir, "v.mp4"), { id: "rec", kind: p.kind, facts: p.facts, license: { id: "test" }, registry });
    const q = await probeMedia(path.join(dir, "n.wav"));
    await doc.importMedia(path.join(dir, "n.wav"), { id: "vo", kind: q.kind, facts: q.facts, license: { id: "test" }, registry });
    await doc.patch([{ op: "replace", path: "/presentation/tracks", value: [
      { id: "v", kind: "video", clips: [
        { id: "c1", asset: "asset:rec", at: 0, in: 0, out: 2.5, effects: [{ plugin: "fade", params: { in: 0.3, out: 0.3 } }] },
        { id: "c2", asset: "asset:rec", at: 2.5, in: 1, out: 4.5, camera: [{ t: 0, zoom: 1, x: 0.5, y: 0.5 }, { t: 2, zoom: 2, x: 0.3, y: 0.3, ease: "in-out" }] },
      ] },
      { id: "n", kind: "audio", role: "narration", clips: [{ id: "n1", asset: "asset:vo", at: 1 }] },
    ] }], { registry });
    const state = await doc.state(registry);
    const noOverlays = () => { throw new Error("no overlays expected"); };
    const single = await new OfflineRenderer({ registry, displayFactory: noOverlays, windowSeconds: 100 }).render(doc, state, { exporter: { preset: "veryfast", crf: 12 }, force: true });
    const singleFile = path.join(dir, "single.mp4");
    await runProcess("cp", [path.join(doc.dir, single.file), singleFile]);
    const windowed = await new OfflineRenderer({ registry, displayFactory: noOverlays, windowSeconds: 1.2 }).render(doc, state, { exporter: { preset: "veryfast", crf: 12 }, force: true });
    const file = path.join(doc.dir, windowed.file);
    const facts = (await probeMedia(file)).facts;
    expect(facts).toMatchObject({ width: 640, height: 360, hasAudio: true });
    expect(Math.abs(facts.duration - 6)).toBeLessThan(0.1); // 2.5 s + 3.5 s
    const frames = await runProcess("ffprobe", ["-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", file]);
    expect(Number(frames.stdout.trim())).toBe(180);
    const psnr = await runProcess("ffmpeg", ["-hide_banner", "-nostats", "-i", file, "-i", singleFile, "-lavfi", "psnr", "-f", "null", "-"]);
    const avg = Number(/average:([\d.]+|inf)/.exec(psnr.stderr)?.[1].replace("inf", "99"));
    expect(avg).toBeGreaterThan(35);
    expect((await import("node:fs/promises")).readdir(doc.dir + "/renders").then(f => f.filter(n => /part|audio\.m4a|parts\.txt/.test(n)))).resolves.toEqual([]);
  }, 120000);
});

test("the render key covers the renderer's own code", async () => {
  const { engineVersion } = await import("../src/server/render/OfflineRenderer.js");
  const v = await engineVersion();
  expect(v).toMatch(/^[0-9a-f]{12}$/);
  expect(await engineVersion()).toBe(v);
});
