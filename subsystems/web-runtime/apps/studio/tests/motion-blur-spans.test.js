// Motion blur only where the camera moves (render/MotionBlur.js motionSpans): the cut into still and moving spans
// never calls a frame still whose shutter sees motion, and the split render is bit-identical to the shutter over the
// whole clip.
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { motionSpans, shutterSlots, constantIntervals, MIN_SPAN } from "../src/server/render/MotionBlur.js";
import { sampleAt } from "../src/client/preview/curves.js";
import { buildFfmpegArgs } from "../src/server/render/FfmpegGraph.js";
import { runProcess } from "../src/server/render/MediaProbe.js";
import { compile } from "../src/server/engine/Compiler.js";
import { createDefaultRegistry } from "../src/server/engine/plugins/builtins.js";

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
const FPS = 30;

/** Every frame whose shutter samples see two different camera values (zoom, x or y). */
function movingFrames(camera, { frames, samples = 8, shutter = 0.5 }) {
  const s = shutterSlots({ samples, shutter });
  const rate = FPS * s.slots, half = (s.samples - 1) / (2 * rate);
  const out = new Set();
  for (let f = 0; f < frames; f++) {
    for (const get of [k => k.zoom, k => k.x, k => k.y]) {
      const fallback = get === undefined ? 0 : 0.5;
      const values = Array.from({ length: s.samples }, (_, j) => sampleAt(camera, get, f / FPS - half + j / rate, fallback));
      if (values.some(v => v !== values[0])) out.add(f);
    }
  }
  return out;
}

const camera = [
  { t: 0, zoom: 1, x: 0.5, y: 0.5 }, { t: 0.5, zoom: 1, x: 0.5, y: 0.5 },
  { t: 1.2, zoom: 1.6, x: 0.35, y: 0.4, ease: "in-out" }, { t: 2, zoom: 1.6, x: 0.35, y: 0.4 },
  { t: 2.01, zoom: 1.62, x: 0.35, y: 0.4, ease: "linear" }, // a move shorter than one frame
  // a fast pan starting 5 ms after frame 69's time: only the second half of that frame's shutter sees it move
  { t: 2.305, zoom: 1.62, x: 0.35, y: 0.4 }, { t: 2.4, zoom: 1.62, x: 0.6, y: 0.4, ease: "linear" },
  { t: 2.6, zoom: 1.62, x: 0.6, y: 0.45, ease: "hold" },     // a jump at 2.6 s
];

describe("still and moving spans", () => {
  test("spans cover every frame once, in order", () => {
    const spans = motionSpans(camera, { fps: FPS, frames: 90, samples: 8, shutter: 0.5 });
    expect(spans[0].from).toBe(0);
    expect(spans.at(-1).to).toBe(90);
    for (let i = 1; i < spans.length; i++) { expect(spans[i].from).toBe(spans[i - 1].to); expect(spans[i].moving).not.toBe(spans[i - 1].moving); }
  });

  test("no frame whose shutter sees motion is called still (a move shorter than a frame, a hold jump)", () => {
    for (const [samples, shutter] of [[8, 0.5], [4, 1], [16, 0.25]]) {
      const spans = motionSpans(camera, { fps: FPS, frames: 90, samples, shutter });
      const still = new Set(spans.filter(s => !s.moving).flatMap(s => Array.from({ length: s.to - s.from }, (_, k) => s.from + k)));
      const moving = movingFrames(camera, { frames: 90, samples, shutter });
      expect(moving.size).toBeGreaterThan(10);
      for (const f of moving) expect(still.has(f)).toBe(false);
      // and the still spans are really there (the cut saves work)
      expect(still.size).toBeGreaterThan(30);
    }
    // the sub-frame move at 2.0-2.01 s, the pan's first frame and the jump at 2.6 s each make their frames move
    const spans = motionSpans(camera, { fps: FPS, frames: 90, samples: 8, shutter: 0.5 });
    const at = f => spans.find(s => f >= s.from && f < s.to).moving;
    expect(at(60)).toBe(true);
    expect(at(78)).toBe(true);
    expect(at(69)).toBe(true);
    expect(at(66)).toBe(false);
    // no span is shorter than MIN_SPAN (a one-frame shutter span shifted every later frame by one in ffmpeg's concat)
    for (const s of spans) expect(s.to - s.from).toBeGreaterThanOrEqual(MIN_SPAN);
  });

  test("constant pieces of one value: holds, equal neighbours, before the first and after the last key", () => {
    expect(constantIntervals(camera, k => k.zoom).map(i => [i.s, i.e, i.v])).toEqual([[-Infinity, 0.5, 1], [1.2, 2, 1.6], [2.01, Infinity, 1.62]]);
    expect(constantIntervals(camera, k => k.x).map(i => [i.s, i.e, i.v])).toEqual([[-Infinity, 0.5, 0.5], [1.2, 2.305, 0.35], [2.4, Infinity, 0.6]]);
    expect(constantIntervals(camera, k => k.y).map(i => [i.s, i.e, i.v])).toEqual([[-Infinity, 0.5, 0.5], [1.2, 2.6, 0.4], [2.6, Infinity, 0.45]]);
  });
});

describe.skipIf(!hasFfmpeg)("the split shutter renders the same frames as the shutter over the whole clip (real ffmpeg)", () => {
  let dir;
  const registry = createDefaultRegistry();
  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "studio-blur-spans-"));
    await runProcess("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=4", "-c:v", "libx264", "-qp", "0", "-pix_fmt", "yuv420p", path.join(dir, "v.mp4")]);
  }, 30000);
  afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

  const planWith = effects => compile({
    document: { schemaVersion: 1, id: "d", title: "D", fps: FPS, formats: [{ id: "w", width: 320, height: 180 }], style: { locale: "en" }, outputs: [], links: {}, createdAt: "x", updatedAt: "x", kind: "video" },
    assets: { assets: [{ id: "v", kind: "video", media: "media/v.mp4", facts: { duration: 4, width: 320, height: 180 }, license: { id: "own" }, stale: false }] },
    structure: { scenes: [] },
    presentation: { tracks: [{ id: "t", kind: "video", muted: false, effects: [], clips: [{ id: "c", asset: "asset:v", at: 0, duration: 3, params: {}, effects, camera }] }],
      scenes: [], captions: { from: "none" }, overrides: {} },
  }, registry, { formatId: "w" });

  const frames = async (plan, blurSpans) => {
    const args = buildFfmpegArgs(plan, { mediaPath: () => path.join(dir, "v.mp4"), overlayPath: () => "", blurSpans, out: "-", streams: "v",
      exporter: { preset: "ultrafast", crf: 0, profile: "high444", tune: "none" } }).filter(a => a !== "pipe:1" && a !== "-progress");
    // decoded frames, not encoded packets: compare the pictures themselves
    for (const opt of ["-c:v", "-preset", "-crf", "-tune", "-profile:v"]) { const k = args.indexOf(opt); if (k >= 0) args.splice(k, 2); }
    args.splice(args.length - 1, 1, "-c:v", "rawvideo", "-f", "framemd5", "-");
    const r = await runProcess("ffmpeg", args);
    if (r.code !== 0) throw new Error(r.stderr.slice(-800));
    return { lines: r.stdout.split("\n").filter(l => l && !l.startsWith("#")), graph: args[args.indexOf("-filter_complex") + 1] };
  };

  test("frame for frame, bit for bit; and the blur is really there", async () => {
    const blurred = planWith([{ plugin: "motion-blur", params: {} }]);
    const whole = await frames(blurred, false);
    const split = await frames(blurred, true);
    expect(split.graph).toContain("concat=n=");
    expect(whole.graph).not.toContain("concat=n=");
    expect(whole.lines.length).toBe(90);
    expect(split.lines).toEqual(whole.lines);
    // sensitive: without the shutter the moving frames differ, the still ones match
    const plain = await frames(planWith([]), true);
    const differ = plain.lines.filter((l, i) => l !== whole.lines[i]).length;
    expect(differ).toBeGreaterThan(10);
    expect(differ).toBeLessThan(60);
  }, 120000);
});
