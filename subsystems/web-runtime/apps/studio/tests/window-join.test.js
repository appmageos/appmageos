// A scene longer than 15 s is encoded as 10 s windows and joined. A layer that began before a window is placed at
// `layer.at - start`, written to 3 decimals; ffmpeg's setpts truncates to the frame time base, so -1.667 s (a clip at
// a third of a second) became 9 frames instead of 10 and the window ran one frame early: at every join a moving shot
// repeated a frame and then jumped two (the showcase rewind, 2026-12-11). The offsets are rounded to the time base now.
import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { compile } from "../src/server/engine/Compiler.js";
import { createDefaultRegistry } from "../src/server/engine/plugins/builtins.js";
import { buildFfmpegArgs } from "../src/server/render/FfmpegGraph.js";

let dir;
beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "studio-window-join-"));
  spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=3", "-c:v", "libx264", "-pix_fmt", "yuv420p", path.join(dir, "c.mp4")]);
});
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

/** The frames of a render as grey 64×36 pictures. */
function frames(file) {
  const r = spawnSync("ffmpeg", ["-v", "error", "-i", file, "-vf", "scale=64:36,format=gray", "-f", "rawvideo", "-"], { maxBuffer: 1 << 26 });
  const size = 64 * 36;
  return Array.from({ length: r.stdout.length / size }, (_, k) => r.stdout.subarray(k * size, (k + 1) * size));
}
const diff = (a, b) => a.reduce((n, v, k) => n + Math.abs(v - b[k]), 0) / a.length;

test("two windows joined show the same frames as one render (a clip starting off the 3-decimal grid)", () => {
  const plan = compile({
    document: { id: "d", title: "D", fps: 30, formats: [{ id: "w", width: 320, height: 180 }], style: { locale: "en" }, outputs: [] },
    assets: { assets: [{ id: "c", kind: "video", media: "c.mp4", facts: { duration: 3, width: 320, height: 180 }, license: { id: "own" }, stale: false }] },
    structure: { scenes: [] },
    presentation: { tracks: [{ id: "t", kind: "video", muted: false, effects: [], clips: [{ id: "c", asset: "asset:c", at: 1 / 3, in: 0, out: 2, effects: [],
      camera: [{ t: 0, zoom: 1.5, x: 0.7, y: 0.5, ease: "linear" }, { t: 2, zoom: 1.5, x: 0.3, y: 0.5, ease: "linear" }] }] }], captions: { from: "none" }, overrides: {} },
  }, createDefaultRegistry());
  const render = (out, window) => {
    const args = buildFfmpegArgs(plan, { mediaPath: m => path.join(dir, m), overlayPath: () => "", out: path.join(dir, out), streams: "v", window, exporter: { crf: 10, preset: "ultrafast" } })
      .filter(a => a !== "-progress" && a !== "pipe:1");
    const r = spawnSync("ffmpeg", args, { encoding: "utf8" });
    expect(r.status).toBe(0);
    return frames(path.join(dir, out));
  };
  const whole = render("whole.mp4", null);
  const joined = [...render("p0.mp4", { start: 0, end: 1 }), ...render("p1.mp4", { start: 1, end: plan.duration })];
  expect(joined.length).toBe(whole.length);
  // frame 30 is the second window's first: it must be the same picture as in the single render, not the one before
  for (const k of [28, 29, 30, 31, 32]) expect(diff(joined[k], whole[k])).toBeLessThan(2);
  expect(diff(joined[30], joined[29])).toBeGreaterThan(2);
});
