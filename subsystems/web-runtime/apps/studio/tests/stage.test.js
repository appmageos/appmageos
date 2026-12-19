// Stage (STUDIO-backdrop): a screen recording on a backdrop, in a device frame, tilted in 3D. The geometry and the
// filter graph are pure and checked directly; with ffmpeg installed, a real render is measured pixel by pixel.
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { compile, CompileError } from "../src/server/engine/Compiler.js";
import { ClipSchema } from "../src/server/engine/schemas.js";
import { StageSchema, resolveStage, presetKeys, stageMoves, deviceMetrics } from "../src/server/engine/StageSchema.js";
import { cornerExpressions, projectPoint, deviceParts } from "../src/server/render/Stage.js";
import { sampleAt } from "../src/server/render/Motion.js";
import { buildFfmpegArgs } from "../src/server/render/FfmpegGraph.js";
import { mergeStage } from "../src/server/services/StudioStage.js";
import { createDefaultRegistry } from "../src/server/engine/plugins/builtins.js";

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
const now = new Date().toISOString();

function stateWith(stage, { width = 640, height = 360, source = { width: 1600, height: 1000 }, extra = {} } = {}) {
  return {
    document: { schemaVersion: 1, id: "d", title: "D", kind: "video", fps: 30, formats: [{ id: "wide", width, height }], style: { locale: "en" }, outputs: [], links: {}, createdAt: now, updatedAt: now },
    assets: { assets: [
      { id: "take", kind: "video", media: "media/take.mp4", facts: { ...source, duration: 4, hasAudio: false }, license: { id: "own" }, stale: false },
      { id: "brand", kind: "image", media: "media/brand.png", facts: { width: 64, height: 36 }, license: { id: "own" }, stale: false },
    ] },
    structure: { scenes: [] },
    presentation: {
      tracks: [{ id: "v", kind: "video", muted: false, effects: [], clips: [{ id: "c", asset: "asset:take", at: 0, duration: 2, params: {}, effects: [], ...extra, stage }] }],
      scenes: [], captions: { from: "none", template: "captions", burnIn: true }, overrides: {},
    },
  };
}
const stage = raw => StageSchema.parse(raw);

describe("stage geometry", () => {
  test("a clip accepts a stage; the compiled layer carries the resolved stage", () => {
    expect(ClipSchema.safeParse({ id: "c", asset: "asset:take", stage: { device: "laptop" } }).success).toBe(true);
    const plan = compile(stateWith(stage({ device: "laptop", motion: "hero" })), createDefaultRegistry());
    const layer = plan.layers.find(l => l.clipId === "c");
    expect(layer.stage.device).toBe("laptop");
    expect(layer.stage.keys.length).toBe(2);
  });

  test("the window keeps the recording's aspect and fits inside the padding", () => {
    for (const device of ["none", "laptop", "phone", "tv"]) {
      const r = resolveStage(stage({ device, padding: 0.1 }), { format: { width: 1920, height: 1080 }, duration: 4, source: { width: 1600, height: 1000 } });
      expect(Math.abs(r.screen.w / r.screen.h - 1.6)).toBeLessThan(0.01);
      expect(r.unit.x).toBeGreaterThanOrEqual(Math.floor(108) - 1);
      expect(r.unit.y).toBeGreaterThanOrEqual(107);
      expect(r.unit.x + r.unit.w).toBeLessThanOrEqual(1920 - 107);
      expect(r.unit.y + r.unit.h).toBeLessThanOrEqual(1080 - 107);
      expect(r.screen.w % 2 + r.screen.h % 2 + r.unit.w % 2 + r.unit.h % 2).toBe(0); // yuv420 needs even sizes
    }
  });

  test("a phone frame is proportioned by the screen's short side, also for a portrait recording", () => {
    const portrait = deviceMetrics("phone", 390, 844), landscape = deviceMetrics("phone", 844, 390);
    expect(portrait.screenX).toBeCloseTo(landscape.screenX, 6);
    expect(portrait.outer).toBeCloseTo(landscape.outer, 6);
    const r = resolveStage(stage({ device: "phone" }), { format: { width: 1920, height: 1080 }, duration: 4, source: { width: 390, height: 844 } });
    expect(r.unit.h).toBeGreaterThan(r.unit.w * 1.8);
  });

  test("a TV frame: a thin even bezel round the screen, on a neck and a wider foot, all inside the unit", () => {
    expect(StageSchema.safeParse({ device: "tv" }).success).toBe(true);
    const r = resolveStage(stage({ device: "tv" }), { format: { width: 1920, height: 1080 }, duration: 4, source: { width: 1920, height: 1080 } });
    const m = r.metrics;
    expect(m.screenX).toBeCloseTo(m.screenY, 6); // even bezel
    expect(m.screenX).toBeLessThan(0.02 * r.screen.w); // thinner than a laptop's
    expect(m.panel.w).toBeCloseTo(r.screen.w + 2 * m.screenX, 6);
    expect(m.neck.y).toBeCloseTo(m.panel.h, 6); // the neck hangs under the panel
    expect(m.foot.w).toBeGreaterThan(m.neck.w * 3);
    expect(m.foot.x + m.foot.w / 2).toBeCloseTo(m.panel.w / 2, 6); // centred
    expect(m.foot.y + m.foot.h).toBeLessThanOrEqual(r.unit.h + 1e-6);
    const parts = deviceParts(r);
    expect(parts.length).toBe(5);
    for (const p of parts) expect(p.box.x + p.box.w).toBeLessThanOrEqual(r.unit.w + 4); // boxes keep a 2 px anti-aliasing margin
  });

  test("motion presets add to the resting tilt; explicit keys replace them; keys after the clip are problems", () => {
    const r = resolveStage(stage({ motion: "drift", tilt: { x: 10 } }), { format: { width: 1920, height: 1080 }, duration: 6, source: {} });
    expect(r.keys[0].tiltX).toBe(14);
    expect(r.keys.at(-1).t).toBe(6);
    const own = resolveStage(stage({ motion: "hero", keys: [{ t: 0, tiltY: 5 }] }), { format: { width: 640, height: 360 }, duration: 2, source: {} });
    expect(own.keys).toEqual([{ t: 0, tiltY: 5, ease: "in-out" }]);
    const problems = [];
    resolveStage(stage({ keys: [{ t: 3, scale: 1.1 }] }), { format: { width: 640, height: 360 }, duration: 2, source: {}, problems });
    expect(problems[0]).toContain("after the clip ends");
    expect(presetKeys("tilt-in", 4)[1]).toMatchObject({ tiltX: 0, tiltY: 0, scale: 1 });
    expect(stageMoves(resolveStage(stage({}), { format: { width: 640, height: 360 }, duration: 2, source: {} }))).toBe(false);
    expect(stageMoves(r)).toBe(true);
  });

  test("a stage refuses transform and keyframes on the same clip, and an image backdrop that is not an image", () => {
    expect(() => compile(stateWith(stage({}), { extra: { transform: { radius: 0.1 } } }), createDefaultRegistry())).toThrow(/placed by its stage/);
    try {
      compile(stateWith(stage({ backdrop: { kind: "image", image: "asset:take" } })), createDefaultRegistry());
      throw new Error("compiled");
    } catch (err) {
      expect(err).toBeInstanceOf(CompileError);
      expect(err.problems.join()).toContain("not an image asset");
    }
  });

  test("the ffmpeg perspective corners agree with the JavaScript projection", () => {
    const r = resolveStage(stage({ motion: "hero", device: "laptop" }), { format: { width: 1920, height: 1080 }, duration: 4, source: { width: 1600, height: 1000 } });
    const exprs = cornerExpressions(r, { F: 30 });
    // evaluate the ffmpeg expression in JavaScript at frame 45 (t = 1.5 s)
    const evalExpr = (e, frame) => {
      const regs = new Array(10).fill(0);
      let js = e.replace(/\bin\b/g, String(frame)).replace(/\bPI\b/g, "Math.PI")
        .replace(/\b(cos|sin|pow)\(/g, "Math.$1(").replace(/\bst\((\d),/g, "st($1,").replace(/\bclip\(/g, "clip(").replace(/\bif\(/g, "iff(").replace(/\blt\(/g, "lt(");
      js = js.split(";").map((part, k, all) => (k === all.length - 1 ? `return ${part};` : `${part};`)).join("");
      // eslint-disable-next-line no-new-func
      return new Function("st", "ld", "clip", "iff", "lt", js)((i, v) => (regs[i] = v), i => regs[i], (v, a, b) => Math.min(b, Math.max(a, v)), (c, a, b) => (c ? a : b), (a, b) => (a < b ? 1 : 0));
    };
    const W = 1920, H = 1080;
    const expected = projectPoint(r, -r.unit.x, -r.unit.y, 1.5, sampleAt); // the frame's top-left corner
    expect(evalExpr(exprs.x0, 45)).toBeCloseTo(expected.x, 3);
    expect(evalExpr(exprs.y0, 45)).toBeCloseTo(expected.y, 3);
    const br = projectPoint(r, W - r.unit.x, H - r.unit.y, 1.5, sampleAt);
    expect(evalExpr(exprs.x3, 45)).toBeCloseTo(br.x, 3);
    // hero turns the right side toward the camera: the right edge is taller than the left
    const tl = projectPoint(r, 0, 0, 0, sampleAt), bl = projectPoint(r, 0, r.unit.h, 0, sampleAt);
    const tr = projectPoint(r, r.unit.w, 0, 0, sampleAt), brr = projectPoint(r, r.unit.w, r.unit.h, 0, sampleAt);
    expect(brr.y - tr.y).toBeGreaterThan(bl.y - tl.y);
  });

  test("the stage command merges a partial stage over the clip's (backdrop and tilt field by field)", () => {
    const merged = mergeStage({ device: "laptop", backdrop: { kind: "mesh", palette: "aurora" }, tilt: { x: 8 } }, { backdrop: { drift: false }, tilt: { y: -12 }, motion: "drift" });
    expect(merged).toEqual({ device: "laptop", motion: "drift", backdrop: { kind: "mesh", palette: "aurora", drift: false }, tilt: { x: 8, y: -12 } });
    expect(StageSchema.parse(merged).backdrop.palette).toBe("aurora");
  });

  test("device parts have even boxes (yuv420) and cover the unit", () => {
    for (const device of ["laptop", "phone", "tv"]) {
      const r = resolveStage(stage({ device }), { format: { width: 1280, height: 720 }, duration: 2, source: { width: 1440, height: 900 } });
      for (const p of deviceParts(r)) expect(p.box.w % 2 + p.box.h % 2).toBe(0);
    }
  });

  test("the graph: screen at its size with rounded corners, body, perspective, shadows, backdrop, one full frame", () => {
    const plan = compile(stateWith(stage({ device: "laptop", motion: "drift", backdrop: { kind: "image", image: "asset:brand", blur: 0.3 } })), createDefaultRegistry());
    const args = buildFfmpegArgs(plan, { mediaPath: r => `/doc/${r}`, overlayPath: () => "", out: "/o.mp4", streams: "v" });
    const fc = args[args.indexOf("-filter_complex") + 1];
    const st = plan.layers[0].stage;
    expect(args).toContain("/doc/media/brand.png");
    expect(fc).toContain(`crop=${st.screen.w}:${st.screen.h}`);
    expect(fc).toContain("alphamerge");
    expect(fc).toMatch(/perspective=x0='[^']+'.*:sense=destination:eval=frame/);
    expect(fc).toContain("alphaextract");
    expect(fc).toMatch(/\[s0out\]format=yuva420p,setpts=round\(PTS-STARTPTS\+0\/TB\)\[l0\]/);
    // a still, flat stage skips the projection
    const flat = buildFfmpegArgs(compile(stateWith(stage({})), createDefaultRegistry()), { mediaPath: r => r, overlayPath: () => "", out: "o", streams: "v" });
    expect(flat[flat.indexOf("-filter_complex") + 1]).not.toContain("perspective=");
  });
});

describe.if(hasFfmpeg)("stage render (ffmpeg)", () => {
  let dir;
  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "studio-stage-"));
    // a flat mid-grey "recording" so the screen, the backdrop and the shadow are measurable
    spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=0x808080:s=320x200:r=30:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", path.join(dir, "take.mp4")]);
  });
  afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

  const frameAt = (file, t, w, h) => {
    const r = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-ss", String(t), "-i", file, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { maxBuffer: 64 << 20 });
    return { at: (x, y) => [...r.stdout.subarray((y * w + x) * 3, (y * w + x) * 3 + 3)] };
  };
  const render = (state, name) => {
    const plan = compile(state, createDefaultRegistry());
    const out = path.join(dir, name);
    const args = buildFfmpegArgs(plan, { mediaPath: r => path.join(dir, path.basename(r)), overlayPath: () => "", out, streams: "v", exporter: { preset: "ultrafast" } });
    const res = spawnSync("ffmpeg", args, { encoding: "utf8" });
    expect(res.status, res.stderr).toBe(0);
    return { out, st: plan.layers[0].stage };
  };

  test("window on a midnight backdrop with a laptop frame: backdrop, bezel and screen where expected", () => {
    const { out, st } = render(stateWith(stage({ device: "laptop", backdrop: { drift: false } }), { source: { width: 320, height: 200 } }), "laptop.mp4");
    const f = frameAt(out, 1, 640, 360);
    for (const c of f.at(320, 180)) expect(Math.abs(c - 128)).toBeLessThan(12); // the recording, untouched
    const corner = f.at(4, 4);
    expect(corner[2]).toBeGreaterThan(corner[0]); // midnight: bluish, not black
    expect(Math.max(...corner)).toBeGreaterThan(3);
    const bezel = f.at(st.unit.x + Math.round(st.metrics.screenX + st.screen.w / 2), st.unit.y + Math.round(st.metrics.screenY / 2) - 2);
    expect(Math.max(...bezel)).toBeLessThan(40); // dark bezel above the screen
    const base = f.at(320, st.unit.y + Math.round(st.metrics.base.y + st.metrics.base.h * 0.6));
    expect(Math.min(...base)).toBeGreaterThan(40); // the lighter base under the lid
  }, 60000);

  test("a TV frame: screen untouched, black bezel round it, the stand under it", () => {
    const { out, st } = render(stateWith(stage({ device: "tv", backdrop: { kind: "solid", colors: ["#2060c0", "#2060c0"], vignette: 0 }, shadow: 0 }), { source: { width: 320, height: 180 } }), "tv.mp4");
    const f = frameAt(out, 1, 640, 360);
    const m = st.metrics, ux = st.unit.x, uy = st.unit.y;
    for (const c of f.at(320, uy + Math.round(m.screenY + st.screen.h / 2))) expect(Math.abs(c - 128)).toBeLessThan(12); // the recording
    const bezel = f.at(ux + Math.round(m.panel.w / 2), uy + Math.round(m.screenY / 2) + 1);
    expect(Math.max(...bezel)).toBeLessThan(40); // black bezel above the screen
    const neck = f.at(ux + Math.round(m.panel.w / 2), uy + Math.round(m.neck.y + m.neck.h / 2));
    expect(neck[2]).toBeLessThan(150); // the stand, not the blue backdrop
    const beside = f.at(ux + Math.round(m.neck.x) - 6, uy + Math.round(m.neck.y + m.neck.h / 2));
    expect(beside[2]).toBeGreaterThan(160); // backdrop beside the neck
    const foot = f.at(ux + Math.round(m.foot.x + m.foot.w * 0.2), uy + Math.round(m.foot.y + m.foot.h / 2));
    expect(Math.abs(foot[0] - foot[2])).toBeLessThan(30); // grey foot, wider than the neck
  }, 60000);

  test("a tilt-in settles flat, and the shadow falls below the window", () => {
    const { out, st } = render(stateWith(stage({ motion: "tilt-in", backdrop: { kind: "solid", colors: ["#606060", "#606060"], vignette: 0 }, shadow: 1 }), { source: { width: 320, height: 200 } }), "tilt.mp4");
    const topEdge = (f, x) => { for (let y = 0; y < 360; y++) if (f.at(x, y)[0] > 110) return y; return -1; };
    const start = frameAt(out, 0, 640, 360), end = frameAt(out, 1.9, 640, 360);
    const l = st.unit.x + 40, r = st.unit.x + st.unit.w - 40;
    expect(Math.abs(topEdge(start, l) - topEdge(start, r))).toBeGreaterThan(4);
    expect(Math.abs(topEdge(end, l) - topEdge(end, r))).toBeLessThanOrEqual(1);
    expect(Math.abs(topEdge(end, l) - st.unit.y)).toBeLessThanOrEqual(1);
    const below = end.at(320, st.unit.y + st.unit.h + Math.round(0.03 * 360));
    expect(below[0]).toBeLessThan(0x60 - 8); // the backdrop is darker under the window
    expect(end.at(4, 4)[0]).toBeGreaterThan(0x60 - 4); // and untouched far from it
  }, 60000);
});
