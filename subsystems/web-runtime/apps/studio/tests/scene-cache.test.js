// Scene cache and draft tier. Pure tests for the cut points, the compiler's scenes and the part keys;
// real-ffmpeg tests (skipped without ffmpeg) for reuse after an edit, a shifted scene, one scene alone, the shared
// cache, the post-join check and the draft tier.
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { buildFfmpegArgs } from "../src/server/render/FfmpegGraph.js";
import { planParts, partsOfScene, crosses } from "../src/server/render/ScenePlan.js";
import { checkJoined } from "../src/server/render/JoinCheck.js";
import { runProcess, probeMedia } from "../src/server/render/MediaProbe.js";
import { OfflineRenderer, draftState, DRAFT } from "../src/server/render/OfflineRenderer.js";
import { StudioDocument } from "../src/server/engine/StudioDocument.js";
import { compile, CompileError } from "../src/server/engine/Compiler.js";
import { createDefaultRegistry } from "../src/server/engine/plugins/builtins.js";

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
const media = (id, at, duration, extra = {}) => ({ clipId: id, trackIndex: 0, type: "media", mediaKind: "video", media: `media/${id}.mp4`, at, in: 0, duration, filters: [], handlesScale: false, hasAudio: false, volume: 1, ...extra });

describe("scene parts", () => {
  test("a cut between scenes is a plain part boundary; frames add up to the timeline", () => {
    const plan = { fps: 30, duration: 9, layers: [media("a", 0, 4), media("b", 4, 5)], scenes: [{ id: "one", start: 0 }, { id: "two", start: 4 }] };
    const parts = planParts(plan, { windowSeconds: 10 });
    expect(parts.map(p => [p.scene, p.kind, p.startFrame, p.endFrame])).toEqual([["one", "scene", 0, 120], ["two", "scene", 120, 270]]);
  });

  test("a clip crossing a boundary gets a transition part of about a second each side, so neighbours stay apart", () => {
    const plan = { fps: 30, duration: 12, layers: [media("a", 0, 6.5), media("b", 6, 6, { transitionIn: true })], scenes: [{ id: "one", start: 0 }, { id: "two", start: 6 }] };
    expect(crosses(plan.layers, 6, 1 / 60)).toBe(true);
    const parts = planParts(plan, { windowSeconds: 10 });
    expect(parts.map(p => [p.scene, p.kind, p.start, p.end])).toEqual([["one", "scene", 0, 5], ["one>two", "transition", 5, 7], ["two", "scene", 7, 12]]);
    // neither scene part shows a clip of the other scene
    const shows = (p, l) => l.at < p.end && l.at + l.duration > p.start;
    expect(shows(parts[0], plan.layers[1])).toBe(false);
    expect(shows(parts[2], plan.layers[0])).toBe(false);
    expect(partsOfScene(parts, "two").map(p => p.scene)).toEqual(["one>two", "two"]);
    expect(partsOfScene(parts, "nope")).toEqual([]);
  });

  test("a long scene is windowed from its own start, without a sliver at the end; a lead-in before the first scene is its own part", () => {
    const plan = { fps: 25, duration: 36, layers: [media("a", 0, 3), media("b", 3, 33)], scenes: [{ id: "body", start: 3 }] };
    const parts = planParts(plan, { windowSeconds: 10 });
    expect(parts.map(p => [p.scene, p.start, p.end])).toEqual([[null, 0, 3], ["body", 3, 13], ["body", 13, 23], ["body", 23, 36]]);
    expect(parts.at(-1).endFrame).toBe(900);
    expect(planParts({ ...plan, duration: 40 }, { windowSeconds: 10 }).map(p => p.end)).toEqual([3, 13, 23, 33, 40]);
  });

  test("without scenes the automatic windows are used", () => {
    const parts = planParts({ fps: 30, duration: 25, layers: [media("a", 0, 25)] }, { windowSeconds: 10 });
    expect(parts.map(p => [p.kind, p.start, p.end])).toEqual([["window", 0, 10], ["window", 10, 20], ["window", 20, 25]]);
  });

  // Regression (old code): window graphs numbered layers by their place in the whole timeline, so adding a clip
  // before a scene changed every later scene's ffmpeg arguments and nothing could be reused.
  test("a window's ffmpeg arguments do not depend on clips outside it or on where the scene sits", () => {
    const base = { documentId: "d", format: { id: "w", width: 320, height: 180 }, fps: 30, audio: [], cues: [] };
    const scene = (shift) => [media("x", shift, 3, { media: "media/x.mp4" }), media("y", shift + 1, 1, { media: "media/y.mp4", trackIndex: 1 })];
    const paths = { mediaPath: r => r, overlayPath: () => "" };
    const a = buildFfmpegArgs({ ...base, duration: 3, layers: scene(0) }, { ...paths, out: "o", window: { start: 0, end: 3 }, streams: "v" });
    const b = buildFfmpegArgs({ ...base, duration: 8, layers: [media("intro", 0, 5), ...scene(5)] }, { ...paths, out: "o", window: { start: 5, end: 8 }, streams: "v" });
    expect(b).toEqual(a);
  });
});

describe("timeline scenes in the compiler", () => {
  const state = scenes => ({
    document: { id: "d", title: "D", fps: 30, formats: [{ id: "wide", width: 640, height: 360 }], style: { locale: "en" }, outputs: [] },
    assets: { assets: [] }, structure: { scenes: [] },
    presentation: {
      tracks: [{ id: "t", kind: "composition", muted: false, effects: [], clips: [
        { id: "c1", template: "lower-third", params: { text: "One" }, at: 0, duration: 2, effects: [] },
        { id: "c2", template: "lower-third", params: { text: "Two" }, after: { clip: "c1", gap: 0 }, duration: 3, effects: [] },
      ] }],
      captions: { from: "none", template: "captions", burnIn: true }, overrides: {}, scenes,
    },
  });
  test("scenes start at a time or at a clip's resolved start, sorted", () => {
    const plan = compile(state([{ id: "second", start: { clip: "c2", offset: 0 }, shared: true }, { id: "first", at: 0 }]), createDefaultRegistry());
    expect(plan.scenes).toEqual([{ id: "first", start: 0, shared: false }, { id: "second", start: 2, shared: true }]);
  });
  test("an unknown clip or a scene after the end is a problem", () => {
    expect(() => compile(state([{ id: "s", start: { clip: "nope", offset: 0 } }]), createDefaultRegistry())).toThrow(CompileError);
    expect(() => compile(state([{ id: "s", at: 9 }]), createDefaultRegistry())).toThrow(/after the end/);
  });
  test("the draft state scales only the chosen format to 540 on its short side", () => {
    const s = state([]);
    s.document.formats = [{ id: "wide", width: 1920, height: 1080 }, { id: "tall", width: 1080, height: 1920 }];
    expect(draftState(s, "tall").document.formats).toEqual([{ id: "wide", width: 1920, height: 1080 }, { id: "tall", width: 540, height: 960 }]);
    expect(draftState(s).document.formats[0]).toEqual({ id: "wide", width: 960, height: 540 });
    expect(DRAFT.shortSide).toBe(540);
  });
});

describe.skipIf(!hasFfmpeg)("scene cache (real ffmpeg)", () => {
  let dir, shared;
  const registry = createDefaultRegistry();
  const noOverlays = () => { throw new Error("no overlays expected"); };
  const frames = async file => Number((await runProcess("ffprobe", ["-v", "error", "-count_packets", "-select_streams", "v:0", "-show_entries", "stream=nb_read_packets", "-of", "csv=p=0", file])).stdout.trim());

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "studio-scenes-"));
    shared = path.join(dir, "shared-cache");
    const gen = (args, out) => runProcess("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args, path.join(dir, out)]);
    await gen(["-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=6", "-f", "lavfi", "-i", "sine=f=440:d=6", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest"], "v.mp4");
    await gen(["-f", "lavfi", "-i", "mandelbrot=s=1280x720:r=30", "-t", "6", "-c:v", "libx264", "-pix_fmt", "yuv420p"], "w.mp4");
    await gen(["-f", "lavfi", "-i", "sine=f=220:d=8"], "n.wav");
  }, 60000);
  afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

  async function makeDoc(name) {
    const doc = await StudioDocument.create(path.join(dir, `${name}.amstudio`), { title: name, formats: [{ id: "small", width: 640, height: 360 }] }, { registry });
    for (const [f, id] of [["v.mp4", "rec"], ["w.mp4", "fractal"], ["n.wav", "vo"]]) {
      const p = await probeMedia(path.join(dir, f));
      await doc.importMedia(path.join(dir, f), { id, kind: p.kind, facts: p.facts, license: { id: "test" }, registry });
    }
    // three scenes: a cut into "middle", a crossfade-style overlap into "end"
    await doc.patch([
      { op: "replace", path: "/presentation/tracks", value: [
        { id: "v", kind: "video", clips: [
          { id: "c1", asset: "asset:rec", at: 0, in: 0, out: 3 },
          { id: "c2", asset: "asset:fractal", at: 3, in: 0, out: 3, effects: [{ plugin: "fade", params: { in: 0.3, out: 0 } }] },
          { id: "c3", asset: "asset:rec", at: 6, in: 2, out: 5.5 },
        ] },
        { id: "v2", kind: "video", clips: [{ id: "c4", asset: "asset:fractal", at: 5.5, in: 3, out: 6.5, transform: { box: { x: 0.5, y: 0.5, w: 0.5, h: 0.5 } } }] },
        { id: "n", kind: "audio", role: "narration", clips: [{ id: "n1", asset: "asset:vo", at: 0.5 }] },
      ] },
      { op: "add", path: "/presentation/scenes", value: [{ id: "intro", at: 0, shared: true }, { id: "middle", start: { clip: "c2" } }, { id: "end", start: { clip: "c3" } }] },
    ], { registry });
    return doc;
  }

  test("an edit to one scene re-encodes only that scene's parts (and a transition it reaches into); the joined file passes its check", async () => {
    const doc = await makeDoc("edit");
    const renderer = new OfflineRenderer({ registry, displayFactory: noOverlays, sharedSceneDir: shared });
    const first = await renderer.render(doc, await doc.state(registry), { exporter: { preset: "veryfast" } });
    // intro | middle | middle>end (c4 crosses 6 s) | end
    expect(first.scenes.map(s => s.id)).toEqual(["intro", "middle", "middle>end", "end"]);
    expect(first).toMatchObject({ scenesRendered: 4, scenesReused: 0, audioReused: false, draft: false });
    expect(first.check).toMatchObject({ frames: 285, joinsDecoded: 3 });
    expect(Math.abs(first.check.audioOffset)).toBeLessThan(0.034);
    expect(await frames(path.join(doc.dir, first.file))).toBe(285);
    expect((await readdir(shared)).length).toBe(1); // the shared intro

    // edit the intro only: a cut separates it from "middle", so nothing else is encoded
    await doc.patch([{ op: "replace", path: "/presentation/tracks/0/clips/0/in", value: 0.5 }, { op: "replace", path: "/presentation/tracks/0/clips/0/out", value: 3.5 }], { registry });
    const intro = await renderer.render(doc, await doc.state(registry), { exporter: { preset: "veryfast" } });
    expect(intro).toMatchObject({ cached: false, scenesRendered: 1, scenesReused: 3 });
    expect(intro.scenes.find(s => s.id === "intro")).toMatchObject({ rendered: 1, reused: 0 });

    // edit the middle scene (its fade): its part and the transition it runs into are encoded, intro and end reused
    await doc.patch([{ op: "replace", path: "/presentation/tracks/0/clips/1/effects/0/params/in", value: 0.8 }], { registry });
    const second = await renderer.render(doc, await doc.state(registry), { exporter: { preset: "veryfast" } });
    expect(second).toMatchObject({ cached: false, scenesRendered: 2, scenesReused: 2, audioReused: true });
    expect(second.scenes.find(s => s.id === "middle")).toMatchObject({ rendered: 1, reused: 0 });
    expect(second.scenes.find(s => s.id === "end")).toMatchObject({ rendered: 0, reused: 1 });

    // byte-for-byte reuse is the same picture as a forced full render
    const fresh = await renderer.render(doc, await doc.state(registry), { exporter: { preset: "veryfast" }, force: true });
    expect(fresh.scenesRendered).toBe(4);
    const psnr = await runProcess("ffmpeg", ["-hide_banner", "-nostats", "-i", path.join(doc.dir, second.file), "-i", path.join(doc.dir, fresh.file), "-lavfi", "psnr", "-f", "null", "-"]);
    expect(Number(/average:([\d.]+|inf)/.exec(psnr.stderr)?.[1].replace("inf", "99"))).toBeGreaterThan(60);

    // a longer intro moves every later scene: they are still reused where they now sit
    await doc.patch([{ op: "replace", path: "/presentation/tracks/0/clips/0/out", value: 4.5 }, { op: "replace", path: "/presentation/tracks/0/clips/1/at", value: 4 },
      { op: "replace", path: "/presentation/tracks/0/clips/2/at", value: 7 }, { op: "replace", path: "/presentation/tracks/1/clips/0/at", value: 6.5 }], { registry });
    const moved = await renderer.render(doc, await doc.state(registry), { exporter: { preset: "veryfast" } });
    expect(moved.scenes.find(s => s.id === "end")).toMatchObject({ reused: 1 });
    expect(moved.scenes.find(s => s.id === "middle")).toMatchObject({ reused: 1 });
    expect(moved.scenes.find(s => s.id === "intro")).toMatchObject({ rendered: 1 });
    expect(moved.check.frames).toBe(315);

    const stats = await renderer.sceneCache(doc).stats();
    expect(stats.document.scenes.files).toBeGreaterThanOrEqual(4);
    expect(stats.shared.scenes.files).toBe(3); // intro as first rendered, edited, and lengthened
  }, 180000);

  test("a shared scene is reused by another document", async () => {
    const other = await makeDoc("other");
    const renderer = new OfflineRenderer({ registry, displayFactory: noOverlays, sharedSceneDir: shared });
    const r = await renderer.render(other, await other.state(registry), { exporter: { preset: "veryfast" } });
    expect(r.scenes.find(s => s.id === "intro")).toMatchObject({ reused: 1, shared: true });
  }, 120000);

  test("one scene alone: its parts with the transition, the whole mix cut to it, kept apart from full renders", async () => {
    const doc = await makeDoc("alone");
    const renderer = new OfflineRenderer({ registry, displayFactory: noOverlays });
    const r = await renderer.render(doc, await doc.state(registry), { exporter: { preset: "veryfast" }, scene: "end" });
    expect(r.file.startsWith(path.join("renders", "scenes"))).toBe(true);
    expect(r.range).toEqual({ start: 5, end: 9.5 });
    expect(r.check.frames).toBe(135);
    expect(Math.abs(r.measured.duration - 4.5)).toBeLessThan(0.1);
    expect(r.measured.hasAudio).toBe(true);
    await expect(renderer.render(doc, await doc.state(registry), { scene: "nope" })).rejects.toThrow(/no scene 'nope'/);
    // the full render afterwards reuses those parts
    const full = await renderer.render(doc, await doc.state(registry), { exporter: { preset: "veryfast" } });
    expect(full.scenesReused).toBe(2);
    expect((await readdir(path.join(doc.dir, "renders"))).filter(n => /join|partial/.test(n))).toEqual([]);
    const cleared = await renderer.sceneCache(doc).clear({ kinds: ["scenes", "audio"] });
    expect(cleared.files).toBeGreaterThanOrEqual(5);
    expect((await renderer.sceneCache(doc).stats()).document.scenes.files).toBe(0);
  }, 180000);

  test("draft: 540p from proxies made once, watermarked, same timeline and the final audio mix", async () => {
    const doc = await makeDoc("draft");
    const renderer = new OfflineRenderer({ registry, displayFactory: noOverlays });
    const final = await renderer.render(doc, await doc.state(registry), { exporter: { preset: "veryfast" } });
    const draft = await renderer.render(doc, await doc.state(registry), { exporter: { preset: "veryfast" }, draft: true });
    expect(draft).toMatchObject({ draft: true, audioReused: true, proxiesMade: 2 });
    expect(draft.file).toContain("-draft-");
    expect(draft.measured).toMatchObject({ width: 640, height: 360 }); // already under 540 on its short side
    expect(draft.check.frames).toBe(final.check.frames);
    const proxies = await readdir(path.join(doc.dir, "renders", "cache", "proxies"));
    expect(proxies.length).toBe(2);
    expect((await probeMedia(path.join(doc.dir, "renders", "cache", "proxies", proxies[0]))).facts).toMatchObject({ width: 960, height: 540, hasAudio: false });
    const again = await renderer.render(doc, await doc.state(registry), { exporter: { preset: "veryfast" }, draft: true, force: false });
    expect(again.cached).toBe(true);
    // the draft graph carries the label
    const args = buildFfmpegArgs({ documentId: "d", format: { id: "w", width: 960, height: 540 }, fps: 30, duration: 1, layers: [], audio: [], cues: [] }, { mediaPath: r => r, overlayPath: () => "", out: "o", window: { start: 0, end: 1 }, streams: "v", watermark: DRAFT.watermark });
    expect(args[args.indexOf("-filter_complex") + 1]).toContain("drawtext=text='DRAFT'");
  }, 180000);

  test("encoder settings: screen-content tune and high profile by default, the draft tier no longer at CRF 28", () => {
    const plan = { documentId: "d", format: { id: "w", width: 960, height: 540 }, fps: 30, duration: 1, layers: [], audio: [], cues: [] };
    const at = (args, flag) => args[args.indexOf(flag) + 1];
    const base = buildFfmpegArgs(plan, { mediaPath: r => r, overlayPath: () => "", out: "o", window: { start: 0, end: 1 }, streams: "v" });
    expect(at(base, "-tune")).toBe("animation");
    expect(at(base, "-profile:v")).toBe("high");
    const plain = buildFfmpegArgs(plan, { mediaPath: r => r, overlayPath: () => "", out: "o", window: { start: 0, end: 1 }, streams: "v", exporter: { tune: "none", crf: 16 } });
    expect(plain).not.toContain("-tune");
    expect(at(plain, "-crf")).toBe("16");
    // 28 left dark UI recordings at ~90 kbps (review 2026-12-09); the draft and its proxies stay at or under 20
    expect(DRAFT.exporter.crf).toBeLessThanOrEqual(20);
    expect(DRAFT.proxy.crf).toBeLessThanOrEqual(DRAFT.exporter.crf);
  });

  test("the post-join check catches a join with missing frames or audio off the picture", async () => {
    const bad = path.join(dir, "bad.mp4");
    await runProcess("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=2", "-f", "lavfi", "-i", "sine=d=2",
      "-filter_complex", "[1:a]adelay=300:all=1[a]", "-map", "0:v", "-map", "[a]", "-c:v", "libx264", "-c:a", "aac", bad]);
    const shifted = path.join(dir, "shifted.mp4");
    await runProcess("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", bad, "-itsoffset", "0.5", "-i", bad, "-map", "0:v", "-map", "1:a", "-c", "copy", shifted]);
    const r = await checkJoined({ file: shifted, fps: 30, frames: 75, joins: [1] });
    expect(r.ok).toBe(false);
    expect(r.problems.some(p => /has 60 frames, the timeline 75/.test(p))).toBe(true);
    expect(r.problems.some(p => /audio starts 0\.[45]\d* s off/.test(p))).toBe(true);
    expect((await checkJoined({ file: bad, fps: 30, frames: 60, joins: [1] })).ok).toBe(true);
  }, 60000);
});
