// Screen-recording polish: the cursor track (event parsing, spring smoothing, scripted glides), auto-zoom keys,
// the motion-blur shutter (graph and a real encode) and the cursor composition page.
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { springStep, omegaForGlide, ARRIVAL_X, buildCursorTrack, sampleTrack, markPoint, typingIntervals } from "../src/server/render/CursorTrack.js";
import { planAutoZoom, activities, parseRanges } from "../src/server/render/AutoZoom.js";
import { PACING } from "../src/server/render/Review.js";
import { shutterSlots, shutterCameraFilters, cameraFilters } from "../src/server/render/MotionBlur.js";
import { cursorCompositionHtml } from "../src/server/render/CursorOverlay.js";
import { compositionHazards } from "../src/server/engine/compositions/runtime.js";
import { buildFfmpegArgs } from "../src/server/render/FfmpegGraph.js";
import { compile } from "../src/server/engine/Compiler.js";
import { createDefaultRegistry } from "../src/server/engine/plugins/builtins.js";
import { runProcess } from "../src/server/render/MediaProbe.js";
import { windowStates } from "../src/server/engine/CameraPlanner.js";

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
// A test laptop's output: 1920x1080 at scale 1.25 (logical 1536x864), panel 48 px at the top.
const output = { name: "eDP-1", x: 0, y: 0, width: 1536, height: 864 };
const r4 = v => Math.round(v * 10000) / 10000;

describe("spring", () => {
  test("a critically damped step is exact: arrives within 0.5 % at ARRIVAL_X/omega, never overshoots", () => {
    const omega = omegaForGlide(0.65);
    let x = 0, v = 0, peak = 0;
    for (let i = 0; i < 650; i++) { [x, v] = springStep(x, v, 1, omega, 0.001); peak = Math.max(peak, x); }
    expect(1 - x).toBeLessThan(0.0051);
    expect(1 - x).toBeGreaterThan(0.004);
    expect(peak).toBeLessThanOrEqual(1);
    // one big step equals many small ones (closed form, no integration error)
    const [x1, v1] = springStep(0, 0, 1, omega, 0.3);
    let xs = 0, vs = 0;
    for (let i = 0; i < 300; i++) [xs, vs] = springStep(xs, vs, 1, omega, 0.001);
    expect(x1).toBeCloseTo(xs, 9);
    expect(v1).toBeCloseTo(vs, 9);
    expect(ARRIVAL_X).toBeCloseTo(7.43, 2);
  });
});

describe("cursor track", () => {
  // Real pointer: a hand-moved path with 3 px jitter at 60 Hz, a click at 1.0 s, typing from 1.5 s.
  const jitter = i => ((i * 7919) % 13 - 6) / 2;
  const pointerEvents = [];
  for (let i = 0; i <= 120; i++) pointerEvents.push({ v: i / 60, type: "pointer", x: 300 + i * 4 + jitter(i), y: 400 + jitter(i + 5), output: "eDP-1" });
  pointerEvents.push({ v: 1.0, type: "button", button: "left", state: "pressed", x: 540, y: 400 });
  pointerEvents.push({ v: 1.08, type: "button", button: "left", state: "released", x: 540, y: 400 });
  for (let i = 0; i < 8; i++) pointerEvents.push({ v: 1.5 + i * 0.12, type: "key", key: "char", state: "pressed" });
  pointerEvents.push({ v: 1.6, type: "key", key: "c", state: "pressed", modifiers: ["ctrl"] }); // a shortcut is not typing

  test("parses pointer, clicks, button holds and typing; smoothing removes the jitter and keeps the path", () => {
    const t = buildCursorTrack({ events: pointerEvents, clipIn: 0.5, duration: 1.5, output });
    expect(t.mode).toBe("pointer");
    expect(t.x.length).toBe(Math.round(1.5 * 120) + 1);
    expect(t.clicks).toEqual([{ t: 0.5, x: 0.3516, y: 0.463, button: "left" }]);
    expect(t.downs).toEqual([{ from: 0.5, to: 0.58 }]);
    expect(t.typing.length).toBe(1);
    expect(t.typing[0].from).toBe(1);
    // vertical jitter: raw spread 6 px, smoothed much less
    const ys = t.y.slice(30).map(v => v * output.height);
    expect(Math.max(...ys) - Math.min(...ys)).toBeLessThan(2);
    // horizontal: follows the hand (240 px/s) without lagging behind it (the spring is led by its own delay)
    const at = sampleTrack(t, 0.5);
    expect(Math.abs(at.x * output.width - (300 + 60 * 4))).toBeLessThan(4);
  });

  test("typing intervals group presses and skip shortcuts", () => {
    expect(typingIntervals(pointerEvents)).toEqual([{ from: 1.5, to: 1.5 + 7 * 0.12 + 0.4 }]);
  });

  test("a scripted take: cursor marks resolve through the window log and the cursor lands on each click on time", () => {
    const events = [
      { v: 0, type: "windows", views: [{ id: 9, appId: "x", title: "Settings - AppMageOS", x: 408, y: 68, width: 720, height: 680, activated: true }] },
      { v: 0.1, type: "pointer", x: 1200, y: 300, output: "eDP-1" }, // where the real pointer rests
      { v: 2, type: "director", kind: "cursor", label: "click #a", data: { action: "click", surface: "app:settings", rect: { x: 100, y: 200, width: 40, height: 20 }, viewport: { width: 720, height: 680 } } },
      { v: 2.3, type: "director", kind: "cursor", label: "type #b", data: { action: "type", surface: "shell:system_overlay", rect: { x: 600, y: 100, width: 300, height: 40 }, viewport: { width: 1536, height: 816 }, chars: 8, charDelayMs: 90 } },
    ];
    const t = buildCursorTrack({ events, clipIn: 0.5, duration: 4, output });
    expect(t.mode).toBe("marks");
    expect(t.problems).toEqual([]);
    const start = sampleTrack(t, 0);
    expect(start.x * 1536).toBeCloseTo(1200, 0); // starts where the real pointer was
    const first = sampleTrack(t, 1.5); // click 1: window (408,68) + rect centre (120,210)
    expect(Math.abs(first.x * 1536 - 528)).toBeLessThan(5);
    expect(Math.abs(first.y * 864 - 278)).toBeLessThan(5);
    const second = sampleTrack(t, 1.8); // short gap: a quicker glide still lands; overlay sits under the 48 px panel
    expect(Math.abs(second.x * 1536 - 750)).toBeLessThan(2);
    expect(Math.abs(second.y * 864 - (48 + 120))).toBeLessThan(2);
    const mid = sampleTrack(t, 1.0); // still gliding towards click 1, not teleported
    expect(mid.x * 1536).toBeGreaterThan(560);
    expect(mid.x * 1536).toBeLessThan(1150);
    expect(sampleTrack(t, 0.8).x * 1536).toBeCloseTo(1200, 0); // the glide starts `travel` before the click
    expect(t.clicks.map(c => c.t)).toEqual([1.5, 1.8]);
    expect(t.typing).toEqual([{ from: 1.95, to: 1.95 + 0.72 + 0.4 }].map(r => ({ from: r.from, to: Math.round(r.to * 1000) / 1000 })));
  });

  test("mark targets: full screen, bar, overlay, exact window, window with a title bar, explicit screen point", () => {
    const st = windowStates([{ v: 0, type: "windows", views: [{ id: 1, x: 100, y: 100, width: 600, height: 400, activated: true }, { id: 2, x: 800, y: 60, width: 500, height: 440 }] }])[0];
    const mk = (vp, rect = { x: 10, y: 10, width: 0, height: 0 }) => ({ data: { rect, viewport: vp } });
    expect(markPoint(mk({ width: 1536, height: 864 }), st, output)).toMatchObject({ x: 10, y: 10, how: "full screen" });
    expect(markPoint(mk({ width: 1536, height: 48 }), st, output)).toMatchObject({ x: 10, y: 10, how: "bar (top)" });
    expect(markPoint(mk({ width: 1536, height: 816 }), st, output)).toMatchObject({ x: 10, y: 58, how: "overlay" });
    // a test laptop's panel is at the bottom: the bar sits there and the overlays start at the top
    const bottom = vp => ({ data: { rect: { x: 10, y: 10, width: 0, height: 0 }, viewport: vp, panel: "bottom" } });
    expect(markPoint(bottom({ width: 1536, height: 48 }), st, output)).toMatchObject({ x: 10, y: 826, how: "bar (bottom)" });
    expect(markPoint(bottom({ width: 1536, height: 816 }), st, output)).toMatchObject({ x: 10, y: 10, how: "overlay" });
    const left = vp => ({ data: { rect: { x: 10, y: 10, width: 0, height: 0 }, viewport: vp, panel: "left" } });
    expect(markPoint(left({ width: 48, height: 864 }), st, output)).toMatchObject({ x: 10, y: 10 });
    expect(markPoint(left({ width: 1488, height: 864 }), st, output)).toMatchObject({ x: 58, y: 10 });
    expect(markPoint(mk({ width: 600, height: 400 }), st, output)).toMatchObject({ x: 110, y: 110 });
    expect(markPoint(mk({ width: 500, height: 400 }), st, output)).toMatchObject({ x: 810, y: 110 }); // 40 px of chrome on top
    expect(markPoint({ data: { screen: { x: 5, y: 6 } } }, st, output)).toMatchObject({ x: 5, y: 6 });
    expect(markPoint({ data: {} }, st, output)).toBe(null);
  });

  test("given marks join the take's; only keeps the matching clicks; show clicks draws the cursor only around them", () => {
    // s09's take: the send click is logged, the approval press is not (record --approve before 2026-12-11)
    const events = [
      { v: 0, type: "windows", views: [{ id: 9, appId: "x", title: "Assistant - AppMageOS", x: 408, y: 116, width: 720, height: 680, activated: true }] },
      { v: 0.1, type: "pointer", x: 1536, y: 864, output: "eDP-1" },
      { v: 7.416, type: "director", kind: "cursor", label: "click .aga-send-btn", data: { action: "click", surface: "app:agent", rect: { x: 655, y: 625, width: 34, height: 34 }, viewport: { width: 718, height: 678 } } },
    ];
    const press = { v: 11.4, label: "click .aga-approval-banner .aga-approve-once", data: { action: "click", screen: { x: 734, y: 614 } }, source: { measured: "take frames" } };
    const base = { events, clipIn: 7, duration: 6.58, output };
    // without the given mark: one click, at the send button, drawn the whole clip
    const before = buildCursorTrack(base);
    expect(before.clicks.map(c => c.t)).toEqual([0.416]);
    expect(before.visible).toBeUndefined();
    const t = buildCursorTrack({ ...base, marks: [press], only: "aga-approv|aga-deny", show: "clicks" });
    expect(t.mode).toBe("marks");
    expect(t.clicks).toEqual([{ t: 4.4, x: r4(734 / 1536), y: r4(614 / 864), button: "left" }]); // the send click is a waypoint
    const at = sampleTrack(t, 4.4);
    expect(Math.abs(at.x * 1536 - 734)).toBeLessThan(2.5);
    expect(Math.abs(at.y * 864 - 614)).toBeLessThan(2.5);
    // it glides from the send button (where the hand last was) and is drawn from just before the glide to after the click
    expect(Math.abs(sampleTrack(t, 3.6).x * 1536 - 1080)).toBeLessThan(2);
    expect(t.visible).toEqual([{ from: 4.4 - 0.65 - 0.25, to: 5.1 }].map(r => ({ from: Math.round(r.from * 1000) / 1000, to: r.to })));
    // a bad pattern is said, and every mark clicks
    expect(buildCursorTrack({ ...base, marks: [press], only: "(" }).problems[0]).toContain("not a pattern");
    // only given marks: said, so a clip drawn from guesses alone is visible in the summary
    expect(buildCursorTrack({ events: events.slice(0, 2), clipIn: 7, duration: 6.58, output, marks: [press] }).problems).toContain("every cursor mark of this clip was given, none logged by the take");
  });

  test("no movement keeps a static cursor; no pointer at all gives none", () => {
    expect(buildCursorTrack({ events: [{ v: 0.2, type: "pointer", x: 10, y: 10 }], clipIn: 1, duration: 2, output }).mode).toBe("static");
    expect(buildCursorTrack({ events: [], clipIn: 0, duration: 2, output }).mode).toBe("none");
  });
});

describe("auto-zoom", () => {
  const track = (clicks, typing = []) => ({ clicks: clicks.map(([t, x, y]) => ({ t, x, y })), typing, downs: [], x: [], y: [], rate: 120, mode: "marks" });
  const camAt = (keys, t) => { let k = keys[0]; for (const x of keys) if (x.t <= t) k = x; return k; };

  test("one click: ease in before it, hold, ease out; zoom capped; keys strictly ordered", () => {
    const { keys, segments } = planAutoZoom({ track: track([[3, 0.2, 0.3]]), duration: 10, zoom: 2.5 });
    expect(segments.length).toBe(1);
    expect(segments[0].zoom).toBe(1.4); // the QA camera cap (CAMERA_RULES.maxZoom)
    for (let i = 1; i < keys.length; i++) expect(keys[i].t).toBeGreaterThan(keys[i - 1].t);
    const arrived = keys.find(k => k.zoom > 1);
    expect(arrived.t).toBeLessThanOrEqual(3 - 0.15 + 1e-9);
    expect(arrived.t - keys[keys.indexOf(arrived) - 1].t).toBeGreaterThanOrEqual(0.9); // never a snap
    expect(keys.at(-1)).toMatchObject({ zoom: 1, x: 0.5, y: 0.5 });
    // the crop stays inside the picture: x >= 0.5/zoom
    expect(arrived.x).toBeCloseTo(0.5 / 1.4, 3);
    expect(keys.every(k => k.ease === "in-out")).toBe(true);
  });

  test("clicks close in time and place stay one shot; a later one far away pans across without zooming out", () => {
    const { segments, keys } = planAutoZoom({ track: track([[2, 0.4, 0.4], [2.8, 0.45, 0.42], [5.5, 0.8, 0.7]]), duration: 12 });
    expect(segments.map(s => s.clicks)).toEqual([2, 1]);
    const between = keys.filter(k => k.t > 2.8 && k.t < 5.5);
    expect(between.every(k => k.zoom > 1)).toBe(true); // no wide shot between them
  });

  // review's pacing check on camera keys (Review.js): no move before `settle`, no move faster than the eye follows
  const pacingProblems = keys => {
    const out = [];
    for (let k = 1; k < keys.length; k++) {
      const a = keys[k - 1], b = keys[k], dt = b.t - a.t;
      if (!(Math.abs(b.zoom - a.zoom) > 0.02 || Math.abs(b.x - a.x) > 0.01 || Math.abs(b.y - a.y) > 0.01)) continue;
      if (a.t < PACING.settle - 1e-6 && keys.slice(0, k).every(x => x.zoom === keys[0].zoom && x.x === keys[0].x && x.y === keys[0].y)) out.push(`early ${a.t}`);
      if (Math.abs(Math.log(b.zoom / a.zoom)) / dt > PACING.maxZoomRate || Math.hypot(b.x - a.x, b.y - a.y) / dt > PACING.maxPanRate) out.push(`fast ${a.t}-${b.t}`);
    }
    return out;
  };

  test("a test laptop take's actions: keys pass review pacing, pans arrive late rather than rush, the end holds", () => {
    // clip-time clicks and typing of the recorded shot list (launcher, search typing, launcher, quick x2, calendar x2)
    const t = track([[2.101, 0.387, 0.972], [3.479, 0.5, 0.15], [6.054, 0.387, 0.972], [7.73, 0.82, 0.972], [9.906, 0.82, 0.972], [11.28, 0.93, 0.972], [13.453, 0.93, 0.972]], [{ from: 3.63, to: 4.909 }]);
    const { keys } = planAutoZoom({ track: t, duration: 14.8 });
    expect(pacingProblems(keys)).toEqual([]);
    expect(keys[1].t).toBeGreaterThanOrEqual(PACING.settle);
    const up = keys.find(k => k.y < 0.5 && k.zoom > 1); // the pan up to the search field leaves after the click
    expect(keys[keys.indexOf(up) - 1].t).toBeGreaterThanOrEqual(2.101 + 0.3);
    expect(keys.at(-1).t).toBeLessThanOrEqual(14.8);
  });

  test("an off range stays wide and the camera is wide when it starts", () => {
    const { keys, segments } = planAutoZoom({ track: track([[2, 0.3, 0.3], [4, 0.7, 0.7]]), duration: 10, off: [{ from: 3.6, to: 6 }] });
    expect(segments.length).toBe(1);
    expect(camAt(keys, 3.6).zoom).toBe(1);
    expect(keys.filter(k => k.t >= 3.6).every(k => k.zoom === 1)).toBe(true);
  });

  test("typing extends the shot at the click that focused the field", () => {
    const acts = activities(track([[1, 0.5, 0.5]], [{ from: 1.2, to: 6 }]));
    expect(acts.map(a => a.kind)).toEqual(["click", "typing"]);
    const { keys } = planAutoZoom({ track: track([[1, 0.5, 0.5]], [{ from: 1.2, to: 6 }]), duration: 12 });
    expect(camAt(keys, 6.5).zoom).toBeGreaterThan(1); // still in while the text is being read
  });

  test("off ranges parse from text", () => {
    expect(parseRanges("3-5.5, 8-9")).toEqual([{ from: 3, to: 5.5 }, { from: 8, to: 9 }]);
    expect(() => parseRanges("5-3")).toThrow();
  });
});

describe("motion blur", () => {
  const camera = [{ t: 0, zoom: 1, x: 0.5, y: 0.5, ease: "in-out" }, { t: 1, zoom: 1.8, x: 0.3, y: 0.3, ease: "in-out" }];

  test("shutter slots: samples spread over the open part of the frame", () => {
    expect(shutterSlots({ samples: 8, shutter: 0.5 })).toEqual({ samples: 8, slots: 16, open: 0.5 });
    expect(shutterSlots({ samples: 4, shutter: 1 })).toEqual({ samples: 4, slots: 4, open: 1 });
    const f = shutterCameraFilters(camera, { cw: 640, ch: 360, fps: 30, samples: 8, shutter: 0.5 });
    expect(f[0]).toBe("fps=480");
    expect(f[1]).toBe("select='lt(mod(n,16),8)'");
    expect(f[2]).toContain("(t-0.007292)"); // centred: (8-1)/(2*480)
    expect(f.slice(-4)).toEqual(["tmix=frames=8", "select='eq(mod(n,8),7)'", "setpts=N/30/TB", "fps=30"]);
  });

  test("the motion-blur effect reaches the camera stage; a clip without it keeps the old filters", () => {
    const registry = createDefaultRegistry();
    const state = (effects) => ({
      document: { schemaVersion: 1, id: "d", title: "D", fps: 30, formats: [{ id: "wide", width: 640, height: 360 }], style: { locale: "en" }, outputs: [], links: {}, createdAt: "x", updatedAt: "x", kind: "video" },
      assets: { assets: [{ id: "v", kind: "video", media: "media/v.mp4", facts: { duration: 4 }, license: { id: "own" }, stale: false }] },
      structure: { scenes: [] },
      presentation: { tracks: [{ id: "t", kind: "video", muted: false, effects: [], clips: [{ id: "c", asset: "asset:v", at: 0, duration: 2, params: {}, effects, camera }] }], scenes: [], captions: { from: "none" }, overrides: {} },
    });
    const blurred = compile(state([{ plugin: "motion-blur", params: { samples: 4 } }]), registry, { formatId: "wide" });
    expect(blurred.layers[0].motionBlur).toEqual({ samples: 4, shutter: 0.5 });
    expect(blurred.layers[0].filters).toEqual([]);
    const graph = buildFfmpegArgs(blurred, { mediaPath: m => m, overlayPath: () => "o", out: "o.mp4", streams: "v" }).join(" ");
    expect(graph).toContain("tmix=frames=4");
    const plain = buildFfmpegArgs(compile(state([]), registry, { formatId: "wide" }), { mediaPath: m => m, overlayPath: () => "o", out: "o.mp4", streams: "v" }).join(" ");
    expect(plain).not.toContain("tmix");
    expect(plain).toContain(cameraFilters(camera, { cw: 640, ch: 360 })[0]);
  });

  let dir;
  beforeAll(async () => { dir = await mkdtemp(path.join(os.tmpdir(), "studio-blur-")); });
  afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

  test.skipIf(!hasFfmpeg)("a real encode: frames blur during the move and stay identical while the camera holds", async () => {
    // a fine checkerboard: detail is lost exactly where the camera moves fast
    const src = path.join(dir, "src.mp4");
    await runProcess("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "nullsrc=s=640x360:r=30:d=2,geq=lum='if(mod(floor(X/4)+floor(Y/4),2),235,16)':cb=128:cr=128", "-pix_fmt", "yuv420p", src]);
    const keys = [{ t: 0, zoom: 1, x: 0.5, y: 0.5, ease: "linear" }, { t: 1, zoom: 1.8, x: 0.3, y: 0.3, ease: "linear" }];
    const render = async (filters, out) => {
      await runProcess("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", src, "-vf", ["setpts=PTS-STARTPTS", ...filters, "format=gray"].join(","), "-frames:v", "60", "-f", "rawvideo", out]);
      return readFile(out);
    };
    const sharp = await render(cameraFilters(keys, { cw: 640, ch: 360 }), path.join(dir, "a.raw"));
    const blur = await render(shutterCameraFilters(keys, { cw: 640, ch: 360, fps: 30, samples: 8, shutter: 0.5 }), path.join(dir, "b.raw"));
    const size = 640 * 360;
    expect(sharp.length).toBe(60 * size);
    expect(blur.length).toBe(60 * size);
    const detail = (buf, f) => { let s = 0; const o = f * size; for (let y = 0; y < 360; y++) for (let x = 1; x < 640; x++) s += Math.abs(buf[o + y * 640 + x] - buf[o + y * 640 + x - 1]); return s / size; };
    const diff = f => { let s = 0; const o = f * size; for (let i = 0; i < size; i++) s += Math.abs(sharp[o + i] - blur[o + i]); return s / size; };
    const moving = buf => { let s = 0; for (let f = 3; f < 28; f++) s += detail(buf, f); return s; };
    expect(moving(blur)).toBeLessThan(moving(sharp) * 0.95);      // during the move: softer every frame
    for (let f = 3; f < 28; f++) expect(detail(blur, f)).toBeLessThan(detail(sharp, f));
    expect(diff(45)).toBeLessThan(1.5);                           // held: the same picture
  }, 60000);
});

describe("cursor composition", () => {
  test("the page is deterministic (no clock, timers or randomness) and carries the track, camera and style", () => {
    const track = { rate: 120, x: [0.1, 0.2], y: [0.1, 0.2], clicks: [{ t: 0, x: 0.1, y: 0.1 }], downs: [], typing: [] };
    const html = cursorCompositionHtml({ track, camera: [{ t: 0, zoom: 1.5, x: 0.4, y: 0.4 }], output, style: { size: 2 } });
    expect(compositionHazards(html)).toEqual([]);
    expect(html).toContain('"size":2');
    expect(html).toContain('"zoom":1.5');
    expect(html).toContain("function easeAt");
    // the page script itself compiles (a backtick in a comment once broke the template)
    expect(() => new Function(html.slice(html.indexOf("<script>") + 8, html.lastIndexOf("</script>")))).not.toThrow();
  });

  test("a track with visible spans is drawn only inside them, fading in and out", () => {
    const track = { rate: 10, x: Array(51).fill(0.5), y: Array(51).fill(0.5), clicks: [], downs: [], typing: [], visible: [{ from: 2, to: 3 }] };
    const html = cursorCompositionHtml({ track, output, style: { samples: 1 } });
    const body = html.slice(html.indexOf("<script>") + 8, html.lastIndexOf("</script>"));
    let seek = null;
    const draws = [];
    const ctx = new Proxy({}, { get: (o, k) => (k in o ? o[k] : (k === "restore" ? () => { draws.push(ctx.alpha ?? 1); } : () => {})), set: (o, k, v) => { o[k] = v; if (k === "globalAlpha") o.alpha = v; return true; } });
    const env = { document: { getElementById: () => ({ getContext: () => ctx, width: 0, height: 0 }) }, window: { innerWidth: 1920, innerHeight: 1080, __studio: { frame: { width: 1920, height: 1080, fps: 30 }, onSeek: f => { seek = f; } } }, Path2D: class {} };
    new Function("document", "window", "Path2D", body)(env.document, env.window, env.Path2D);
    const alphaAt = t => { draws.length = 0; ctx.alpha = undefined; seek(t); return draws.length > 1 ? draws.at(-2) : 0; };
    expect(alphaAt(1)).toBe(0);
    expect(alphaAt(2.1)).toBeCloseTo(0.5, 5);
    expect(alphaAt(2.5)).toBe(1);
    expect(alphaAt(3.5)).toBe(0);
  });
});
