// The parity check (render/ParityCheck.js) without WebKit: sample times, the frame comparison (real ffmpeg), the
// sound offset, and the verdict: a differing frame fails loudly, a frame nobody could compare is not a pass.
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { paritySamples, compareFrame, bestLag, parityVerdict, meanLuma, serveFolder, renderOnlyEffects, expectedAt, onlyApproximateAt, PARITY } from "../src/server/render/ParityCheck.js";

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

describe("samples", () => {
  const plan = { fps: 30, duration: 20, scenes: [{ id: "a", start: 0 }, { id: "b", start: 8 }],
    layers: [{ at: 0, duration: 8 }, { at: 8, duration: 12 }, { at: 3, duration: 2 }] };
  test("every scene's middle, frame-aligned, never on a cut or a layer's first/last frame", () => {
    const s = paritySamples(plan, { count: 10 });
    expect(s.length).toBe(10);
    expect(s.map(x => x.scene)).toContain("a");
    expect(s.map(x => x.scene)).toContain("b");
    for (const x of s) {
      expect(Number.isInteger(x.frame)).toBe(true);
      expect(x.t).toBeCloseTo(x.frame / 30, 5);
      for (const cut of [0, 239, 240, 89, 90, 149, 150]) expect(x.frame).not.toBe(cut);
    }
    expect(s.map(x => x.frame)).toEqual([...s.map(x => x.frame)].sort((a, b) => a - b));
  });
});

describe("verdict", () => {
  test("one frame under the SSIM limit fails, named by time and scene", () => {
    const v = parityVerdict({ frames: [{ t: 1, scene: "a", settled: true, ssim: 0.99 }, { t: 2, scene: "b", settled: true, ssim: 0.8 }], audio: null });
    expect(v.pass).toBe(false);
    expect(v.status).toBe("fail");
    expect(v.failures).toEqual([`2s (b): picture differs, SSIM 0.8 < ${PARITY.ssim}`]);
  });
  test("sound apart by more than a frame, or louder, fails", () => {
    const v = parityVerdict({ frames: [], audio: { offsetMs: 40, loudnessDeltaDb: 0.1 } });
    expect(v.pass).toBe(false);
    expect(v.failures[0]).toMatch(/40 ms apart/);
    expect(parityVerdict({ frames: [], audio: { offsetMs: 0, loudnessDeltaDb: 1 } }).failures[0]).toMatch(/loudness 1 dB/);
  });
  test("no frame compared (a VM paints no video) is inconclusive, never a pass", () => {
    const v = parityVerdict({ frames: [{ t: 1, settled: true, compared: false, ssim: null }], audio: { offsetMs: 0, loudnessDeltaDb: 0 } });
    expect(v.pass).toBeNull();
    expect(v.status).toBe("inconclusive");
  });
});

describe("expected differences (render-only effects)", () => {
  const plan = { fps: 30, duration: 10, layers: [
    { clipId: "c1", type: "media", at: 0, duration: 6, motionBlur: { samples: 8, shutter: 0.5 },
      motion: { camera: [{ t: 0, zoom: 1, x: 0.5, y: 0.5 }, { t: 1, zoom: 1, x: 0.5, y: 0.5 }, { t: 2, zoom: 1.5, x: 0.5, y: 0.5 }] } },
    { clipId: "c2", type: "media", at: 6, duration: 4, transitionIn: { params: { duration: 0.5 } }, handlesScale: true },
  ] };
  const fidelity = [{ clipId: "c1", effect: "camera", class: "E" }, { clipId: "c1", effect: "motion-blur", class: "X" },
    { clipId: "c2", effect: "transition", class: "X" }, { clipId: "c2", effect: "ken-burns", class: "X" }];
  const effects = renderOnlyEffects(plan, fidelity);
  test("motion blur only while the camera moves; a transition over its length; exact effects not listed", () => {
    expect(effects.find(e => e.effect === "camera")).toBeUndefined();
    const blur = effects.filter(e => e.effect === "motion-blur");
    expect(blur.length).toBe(1);
    expect(blur[0].from).toBeGreaterThan(0.85);
    expect(blur[0].to).toBeLessThan(2.2);
    expect(effects.find(e => e.effect === "transition")).toMatchObject({ from: 6, to: 6.5 });
    expect(effects.find(e => e.effect === "ken-burns")).toMatchObject({ from: 6, to: 10 });
    expect(expectedAt(effects, 0.5)).toEqual([]);
    expect(expectedAt(effects, 1.5)).toEqual(["motion-blur (c1)"]);
    expect(expectedAt(effects, 4)).toEqual([]); // the held zoom: no blur, so it must match
    expect(expectedAt(effects, 6.2).sort()).toEqual(["ken-burns (c2)", "transition (c2)"]);
  });
  test("a differing frame under a render-only effect is listed as expected, not failed", () => {
    const v = parityVerdict({ frames: [{ t: 1.5, settled: true, ssim: 0.7, expected: ["motion-blur (c1)"] }, { t: 4, settled: true, ssim: 0.99 }], audio: null });
    expect(v.status).toBe("pass");
    expect(v.failures).toEqual([]);
    expect(v.expected[0]).toMatch(/motion-blur \(c1\)/);
    const w = parityVerdict({ frames: [{ t: 4, settled: true, ssim: 0.7 }], audio: null });
    expect(w.status).toBe("fail");
    // an approximated effect is close, not free: far below the floor it fails (a lagging caption over a stage)
    const a = parityVerdict({ frames: [{ t: 7, settled: true, ssim: 0.93, expected: ["stage (c2)"], approximate: true }], audio: null });
    expect(a.status).toBe("pass");
    const b = parityVerdict({ frames: [{ t: 7, settled: true, ssim: 0.76, expected: ["stage (c2)"], approximate: true }], audio: null });
    expect(b.status).toBe("fail");
    expect(b.failures[0]).toMatch(/even for what the preview approximates/);
    expect(onlyApproximateAt(effects, 6.2)).toBe(false); // the transition is left out (X), so anything goes
    expect(onlyApproximateAt([{ effect: "stage", class: "A", clipId: "c2", from: 6, to: 10 }], 7)).toBe(true);
  });
});

describe("sound offset", () => {
  test("finds a delay between two envelopes", () => {
    const a = new Float32Array(3000);
    for (let i = 0; i < a.length; i++) a[i] = (Math.sin(i / 37) > 0.6 ? 1 : 0) + ((i * 7919) % 13) / 100;
    const b = new Float32Array(3000);
    for (let i = 0; i < b.length; i++) b[i] = a[i - 23] ?? 0;
    expect(bestLag(a, b, 100).lagMs).toBe(23);
    expect(bestLag(a, a, 100).lagMs).toBe(0);
  });
});

describe.skipIf(!hasFfmpeg)("frames (real ffmpeg)", () => {
  let dir, video, same, other;
  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "parity-test-"));
    video = path.join(dir, "r.mp4");
    same = path.join(dir, "same.png");
    other = path.join(dir, "other.png");
    spawnSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=2", "-c:v", "libx264", "-crf", "12", "-pix_fmt", "yuv420p", video]);
    spawnSync("ffmpeg", ["-loglevel", "error", "-ss", "1", "-i", video, "-frames:v", "1", same]);
    // the same frame with a box moved in: what a preview drawing something else looks like
    spawnSync("ffmpeg", ["-loglevel", "error", "-ss", "1", "-i", video, "-frames:v", "1", "-vf", "drawbox=x=40:y=40:w=400:h=200:color=red:t=fill", other]);
  }, 60000);
  afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

  test("the render's own frame matches; a different picture does not", async () => {
    const a = await compareFrame({ render: video, t: 1, png: same, width: 320, height: 180 });
    const b = await compareFrame({ render: video, t: 1, png: other, width: 320, height: 180 });
    expect(a.ssim).toBeGreaterThan(0.98);
    expect(b.ssim).toBeLessThan(PARITY.ssim);
  });
  test("a masked rect is left out of the comparison", async () => {
    const b = await compareFrame({ render: video, t: 1, png: other, width: 320, height: 180, masks: [[0.05, 0.08, 0.72, 0.6]] });
    expect(b.ssim).toBeGreaterThan(0.98);
  });
  test("mean luma of a region", async () => {
    expect(await meanLuma({ input: other, rect: [0.1, 0.15, 0.5, 0.4], width: 640, height: 360 })).toBeGreaterThan(50);
  });
  test("the folder server answers ranges", async () => {
    const s = await serveFolder(dir);
    try {
      const r = await fetch(`${s.url}r.mp4`, { headers: { range: "bytes=0-9" } });
      expect(r.status).toBe(206);
      expect((await r.arrayBuffer()).byteLength).toBe(10);
      expect((await fetch(`${s.url}..%2F..%2Fetc%2Fpasswd`)).status).not.toBe(200);
    } finally { await s.close(); }
  });
});
