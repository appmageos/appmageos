// The overlay pass (render/OverlayPass.js): pieces, crop boxes, frame times, and the proof that a cropped overlay
// holding only its drawn frames composites to exactly the same picture as the full-frame overlay with every frame.
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { planPieces, cropBox, framePtsExpression, assembleOverlay, overlayWorkers } from "../src/server/render/OverlayPass.js";
import { buildFfmpegArgs } from "../src/server/render/FfmpegGraph.js";
import { runProcess } from "../src/server/render/MediaProbe.js";

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
const GiB = 2 ** 30;

describe("overlay pieces and workers", () => {
  test("long items are split into frame ranges and dealt to the least loaded worker; every frame is covered once", () => {
    const items = [{ id: "long", frames: 900 }, { id: "a", frames: 75 }, { id: "b", frames: 120 }, { id: "c", frames: 60 }];
    const lanes = planPieces(items, 4);
    expect(lanes.length).toBe(4);
    for (const item of items) {
      const ranges = lanes.flat().filter(p => p.id === item.id).map(p => [p.from, p.to]).sort((x, y) => x[0] - y[0]);
      expect(ranges[0][0]).toBe(0);
      expect(ranges.at(-1)[1]).toBe(item.frames);
      for (let i = 1; i < ranges.length; i++) expect(ranges[i][0]).toBe(ranges[i - 1][1]);
    }
    const loads = lanes.map(l => l.reduce((n, p) => n + p.to - p.from, 0));
    expect(Math.max(...loads) - Math.min(...loads)).toBeLessThan(300);
    // one worker: nothing is split
    expect(planPieces(items, 1)).toEqual([items.map(i => ({ ...i, from: 0, to: i.frames }))].map(l => l.sort((a, b) => b.frames - a.frames)));
  });

  test("workers follow memory and CPUs, never more than the work", () => {
    expect(overlayWorkers({ available: 6 * GiB, total: 8 * GiB, cpus: 12, frames: 10000 })).toBe(6);
    expect(overlayWorkers({ available: 2 * GiB, total: 8 * GiB, cpus: 12, frames: 10000 })).toBe(1);
    expect(overlayWorkers({ available: 30 * GiB, total: 32 * GiB, cpus: 12, frames: 100 })).toBe(2);
  });
});

describe("crop box and frame times", () => {
  test("the box grows by the margin onto even pixels and stays in the frame", () => {
    expect(cropBox([101, 51, 200, 99], { width: 640, height: 360 })).toEqual({ x: 84, y: 34, w: 134, h: 82 });
    expect(cropBox([0, 0, 639, 359], { width: 640, height: 360 })).toEqual({ x: 0, y: 0, w: 640, h: 360 });
    expect(cropBox(null, { width: 640, height: 360 })).toEqual({ x: 0, y: 0, w: 16, h: 16 });
  });

  test("the expression gives every written frame its frame index", () => {
    const written = [0, 1, 2, 7, 8, 20, 29];
    const expr = framePtsExpression(written);
    const value = N => Function("N", "gte", `return ${expr};`)(N, (a, b) => (a >= b ? 1 : 0));
    expect(written.map((_, n) => value(n))).toEqual(written);
    expect(framePtsExpression([0, 1, 2, 3])).toBe("N");
  });
});

describe.skipIf(!hasFfmpeg)("cropped, held overlay composites exactly like the full one (real ffmpeg)", () => {
  let dir;
  const W = 320, H = 180, F = 30, FRAMES = 60;
  // a translucent box that moves (frames 0-9), holds (10-39), moves again (41-49) and holds to the end
  const n = "round(t*30)"; // drawbox has no frame number in ffmpeg 6
  const x = `if(lt(${n},10),${n}*4,if(lt(${n},40),40,if(lt(${n},50),40+(${n}-40)*3,70)))`;
  const written0 = [...Array.from({ length: 11 }, (_, i) => i), 29];
  const written1 = [30, ...Array.from({ length: 10 }, (_, i) => 41 + i), 59];
  const ff = async args => {
    const r = await runProcess("ffmpeg", ["-hide_banner", "-nostdin", "-loglevel", "error", "-y", ...args]);
    if (r.code !== 0) throw new Error(r.stderr);
    return r;
  };
  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "studio-overlay-pass-"));
    await ff(["-f", "lavfi", "-i", `color=c=black@0:s=${W}x${H}:r=${F}:d=${FRAMES / F},format=rgba,drawbox=x='${x}':y=80:w=40:h=40:c=red@0.6:t=fill,drawbox=x='${x}+6':y=90:w=12:h=12:c=white@0.9:t=fill`,
      "-frames:v", String(FRAMES), "-c:v", "ffv1", "-level", "3", "-pix_fmt", "bgra", path.join(dir, "full.mkv")]);
    const pick = list => `select='${list.map(n => `eq(n,${n})`).join("+")}'`;
    await ff(["-i", path.join(dir, "full.mkv"), "-vf", pick(written0), "-fps_mode", "passthrough", "-c:v", "ffv1", "-level", "3", "-pix_fmt", "bgra", path.join(dir, "p0.mkv")]);
    await ff(["-i", path.join(dir, "full.mkv"), "-vf", pick(written1), "-fps_mode", "passthrough", "-c:v", "ffv1", "-level", "3", "-pix_fmt", "bgra", path.join(dir, "p1.mkv")]);
    await ff(["-f", "lavfi", "-i", `testsrc2=s=${W}x${H}:r=${F}:d=4`, "-c:v", "libx264", "-pix_fmt", "yuv420p", path.join(dir, "base.mp4")]);
  }, 60000);
  afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

  test("frame for frame, bit for bit", async () => {
    const out = path.join(dir, "ov.nut");
    const side = await assembleOverlay({ pieces: [
      { out: path.join(dir, "p1.mkv"), start: 30, end: 60, written: written1, box: [43, 80, 109, 119] },
      { out: path.join(dir, "p0.mkv"), start: 0, end: 30, written: written0, box: [0, 80, 79, 119] },
    ], width: W, height: H, fps: F, frames: FRAMES, out });
    expect(side).toMatchObject({ x: 0, y: 64, w: 126, h: 72, frames: FRAMES, written: written0.length + written1.length });
    expect(JSON.parse(await readFile(`${out}.json`, "utf8"))).toEqual(side);

    const plan = { documentId: "d", format: { id: "w", width: W, height: H }, fps: F, duration: 3, audio: [], cues: [], layers: [
      { clipId: "base", type: "media", mediaKind: "video", media: "base.mp4", at: 0, in: 0, duration: 3, filters: [], hasAudio: false, volume: 1 },
      { clipId: "ov", type: "overlay", template: "t", at: 0.5, duration: FRAMES / F, params: {} },
    ] };
    const md5 = async (overlayPath, overlayBox) => {
      const args = buildFfmpegArgs(plan, { mediaPath: m => path.join(dir, m), overlayPath, overlayBox, out: "-", streams: "v", exporter: { preset: "ultrafast", crf: 0, profile: "high444", tune: "none" } })
        .filter(a => a !== "pipe:1" && a !== "-progress");
      // decoded frames, not encoded packets: compare the pictures themselves
    for (const opt of ["-c:v", "-preset", "-crf", "-tune", "-profile:v"]) { const k = args.indexOf(opt); if (k >= 0) args.splice(k, 2); }
    args.splice(args.length - 1, 1, "-c:v", "rawvideo", "-f", "framemd5", "-");
      const r = await runProcess("ffmpeg", args);
      if (r.code !== 0) throw new Error(r.stderr);
      return r.stdout.split("\n").filter(l => l && !l.startsWith("#"));
    };
    const old = await md5(() => path.join(dir, "full.mkv"), null);
    const now = await md5(() => out, () => side);
    expect(old.length).toBe(90);
    expect(now).toEqual(old);
  }, 60000);
});
