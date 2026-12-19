// STUDIO-capture: `studio frames` at the very end returned a path ffmpeg never wrote (t10.710.png for a render
// whose audio ran past its last picture). Frames are clamped to the last real frame and always exist.
import { test, expect } from "bun:test";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { runProcess } from "../src/server/render/MediaProbe.js";
import { clampFrameTime, grabFrames, lastVideoFrame } from "../src/server/render/FrameGrab.js";

test("times clamp to inside the last frame, never past it", () => {
  const end = { last: 10.6667, period: 1 / 30 };
  expect(clampFrameTime(10.71, end)).toBeLessThan(10.6667);
  expect(clampFrameTime(10.71, end)).toBeGreaterThan(10.6667 - 1 / 30);
  expect(clampFrameTime(-1, end)).toBe(0);
  expect(clampFrameTime(4.5, end)).toBe(4.5);
});

test("a frame asked for in the last frame interval (audio longer than the picture) is a real file", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "frame-grab-"));
  try {
    const file = path.join(dir, "render.mp4");
    // 10.7 s of picture at 30 fps, 10.75 s of sound: the old clamp (duration - 1/fps = 10.7167) wrote nothing.
    const made = await runProcess("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=160x90:r=30:d=10.7",
      "-f", "lavfi", "-i", "sine=d=10.75", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", file]);
    expect(made.code).toBe(0);
    const end = await lastVideoFrame(file);
    expect(end.last).toBeCloseTo(10.6667, 2);
    const { frames } = await grabFrames(file, [2, 10.71, 10.75, 99], dir);
    expect(frames).toHaveLength(4);
    for (const f of frames) {
      expect((await stat(f.path)).size).toBeGreaterThan(0);
      expect(f.at).toBeLessThanOrEqual(end.last);
    }
    expect(frames[0]).toEqual({ at: 2, path: path.join(dir, "t2.000.png") });
    expect(frames[1].asked).toBe(10.71);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
