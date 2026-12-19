// Framing fixes from the first live render (readiness reel, 2026-12-09): close-ups keep typed text in frame,
// overlays keep clear of the recorded desktop's panel, bold captions build centred, caption bands hide the UI
// behind them, and review does not call typing a frozen picture.
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { planCamera, cameraAt } from "../src/server/engine/CameraPlanner.js";
import { followActivity, holds } from "../src/server/engine/CameraFollow.js";
import { changeBoxes, novelChanges, stillStretches, readGrayFrames } from "../src/server/render/FrameActivity.js";
import { applySafeAreas, chromeInsets, takeChrome, DEFAULT_PANEL } from "../src/server/engine/SafeArea.js";
import { followTyping, followSpans, recheckFreeze } from "../src/server/services/StudioPolish.js";
import { PACING, measureRender, parseIntervals } from "../src/server/render/Review.js";
import { compile } from "../src/server/engine/Compiler.js";
import { createDefaultRegistry } from "../src/server/engine/plugins/builtins.js";
import { loadTemplateLibrary, LIBRARY_DIR } from "../src/server/engine/plugins/library.js";
import { runProcess } from "../src/server/render/MediaProbe.js";

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
const OUT = { name: "eDP-1", x: 0, y: 0, width: 1536, height: 864 };
const visibleBy = (cam, box) => {
  const half = 0.5 / cam.zoom;
  return box.x0 >= cam.x - half - 1e-3 && box.x1 <= cam.x + half + 1e-3 && box.y0 >= cam.y - half - 1e-3 && box.y1 <= cam.y + half + 1e-3;
};

/** A typed line on the reel's editor (still-05/08): text from x=181 that wraps at the window's edge (x=1380), 10 chars/s. */
function typedLine({ from = 3, chars = 135, perSecond = 10, x0 = 181, right = 1380, y = 190, lineH = 44, charW = 14.4 } = {}) {
  const out = [];
  for (let i = 0; i < chars; i++) {
    const perLine = Math.floor((right - x0) / charW);
    const line = Math.floor(i / perLine), col = i % perLine;
    const x = x0 + col * charW, yy = y + line * lineH;
    out.push({ t: +(from + i / perSecond).toFixed(3), box: { x0: x / OUT.width, y0: yy / OUT.height, x1: (x + charW) / OUT.width, y1: (yy + 32) / OUT.height } });
  }
  return out;
}

describe("close-ups follow typed text", () => {
  // The reel's editor take: a zoom-hint on the first part of the line, held 14 s while the line is typed.
  const hint = { t: 0, v: 1.2, type: "director", kind: "zoom-hint", label: "closeup", data: { rect: { x: 150, y: 96, width: 1100, height: 460 }, hold: 14 } };
  const win = { v: 0, type: "windows", views: [{ id: 1, title: "Editor", x: 148, y: 66, width: 1240, height: 780, activated: true }] };

  test("the reel's zoom-hint close-up cut off the end of the line; followed, every typed character stays in frame", () => {
    const events = [win, hint];
    const plan = planCamera({ events, clipIn: 0, duration: 18, output: OUT });
    const samples = typedLine();
    const cut = samples.filter(s => s.t > 2.5 && s.t < 15 && !visibleBy(cameraAt(plan.keys, s.t), s.box));
    expect(cut.length).toBeGreaterThan(2); // the old framing: the last characters of each line ran out of the shot
    const spans = followSpans({ events, clipIn: 0, duration: 18, output: OUT, typing: [] });
    expect(spans).toEqual([{ from: 1.2, to: 15.2 }]);
    const r = followActivity({ keys: plan.keys, duration: 18, samples, spans, aspect: OUT.width / OUT.height });
    expect(r.follows).toHaveLength(1);
    expect(r.follows[0].how).toBe("fit"); // a line a little wider than the shot: zoom out a little, no panning
    expect(r.follows[0].zoom).toBeLessThan(Math.max(...plan.keys.map(k => k.zoom)));
    expect(r.follows[0].zoom).toBeGreaterThan(1.1);
    for (const s of samples.filter(s => s.t > 2.5 && s.t < 15)) expect(visibleBy(cameraAt(r.keys, s.t), s.box)).toBe(true);
  });

  test("a close close-up pans with the line instead of zooming out to nothing, at a pace review accepts", () => {
    const keys = [{ t: 0, zoom: 1, x: 0.5, y: 0.5 }, { t: 1, zoom: 1.8, x: 0.3, y: 0.28 }, { t: 15, zoom: 1.8, x: 0.3, y: 0.28 }, { t: 16, zoom: 1, x: 0.5, y: 0.5 }];
    const samples = typedLine({ from: 2, chars: 80 }); // one line, nearly the window's width
    const r = followActivity({ keys, duration: 18, samples, spans: [{ from: 1.5, to: 10.5 }], aspect: OUT.width / OUT.height });
    expect(r.follows[0].how).toBe("pan");
    expect(r.follows[0].zoom).toBe(1.8);
    expect(r.follows[0].shots).toBeGreaterThan(1);
    // the text is in frame whenever the camera is not mid-pan, and every key is strictly later than the one before
    for (let i = 1; i < r.keys.length; i++) expect(r.keys[i].t).toBeGreaterThan(r.keys[i - 1].t);
    const moving = t => r.keys.some((k, i) => i > 0 && t > r.keys[i - 1].t && t < k.t && (k.x !== r.keys[i - 1].x || k.zoom !== r.keys[i - 1].zoom));
    const inFrame = samples.filter(s => !moving(s.t)).map(s => visibleBy(cameraAt(r.keys, s.t), s.box));
    expect(inFrame.every(Boolean)).toBe(true);
    for (let i = 1; i < r.keys.length; i++) {
      const a = r.keys[i - 1], b = r.keys[i];
      expect(Math.hypot(b.x - a.x, b.y - a.y) / (b.t - a.t)).toBeLessThanOrEqual(PACING.maxPanRate + 1e-6);
    }
  });

  test("text that fits shifts the shot just enough; no typing, or a hint with follow false, leaves the keys alone", () => {
    const keys = [{ t: 0, zoom: 1, x: 0.5, y: 0.5 }, { t: 1, zoom: 1.6, x: 0.3, y: 0.3 }, { t: 8, zoom: 1.6, x: 0.3, y: 0.3 }];
    const samples = typedLine({ from: 2, chars: 30, x0: 600 }); // runs to about x = 0.67: a little past the shot's edge
    const r = followActivity({ keys, duration: 8, samples, spans: [{ from: 2, to: 6 }] });
    expect(r.follows[0].how).toBe("shift");
    expect(r.keys[1].zoom).toBe(1.6);
    expect(r.keys[1].x).toBeGreaterThan(0.3);
    for (const s of samples) expect(visibleBy(cameraAt(r.keys, s.t), s.box)).toBe(true);
    expect(followActivity({ keys, duration: 8, samples, spans: [] }).keys).toEqual(keys);
    expect(followSpans({ events: [{ ...hint, data: { ...hint.data, follow: false } }], clipIn: 0, duration: 18, output: OUT, typing: [] })).toEqual([]);
    expect(holds(keys, 8)).toEqual([{ i: 1, j: 2, from: 1, to: 8, cam: { zoom: 1.6, x: 0.3, y: 0.3 } }]);
  });
});

// Synthetic takes: grey frames written by hand and encoded, so the detectors see real compressed video.
function frameSet(w, h, n, draw) {
  const frames = [];
  for (let i = 0; i < n; i++) { const f = new Uint8Array(w * h).fill(40); draw(f, i); frames.push(f); }
  return frames;
}
const rect = (f, w, x, y, rw, rh, v = 230) => { for (let yy = y; yy < y + rh; yy++) for (let xx = x; xx < x + rw; xx++) f[yy * w + xx] = v; };
// the reel's editor at 960x540: 9x15 px characters, 10 per second at 30 fps, after a second's pause
const typing = (f, i, w) => { const chars = Math.max(0, Math.floor((i - 30) / 3)); for (let c = 0; c < chars; c++) rect(f, w, 100 + (c % 70) * 11, 120 + Math.floor(c / 70) * 26, 9, 15); };
const caret = (f, i, w) => { if (Math.floor(i / 16) % 2 === 0) rect(f, w, 300, 120, 2, 18); };

describe("frame activity", () => {
  const W = 320, H = 180;
  test("change boxes follow the newest text; a scene change is not activity", () => {
    const frames = frameSet(W, H, 12, (f, i) => { for (let c = 0; c < i; c++) rect(f, W, 20 + c * 10, 40, 8, 12); if (i === 11) f.fill(200); });
    const boxes = changeBoxes({ w: W, h: H, fps: 10, frames }, { region: { x: 0.5, y: 0, w: 0.5, h: 1 } });
    expect(boxes).toHaveLength(10); // frames 1..10; frame 11 changes everything
    expect(boxes[9].box.x0).toBeGreaterThan(boxes[0].box.x0);
    expect(boxes[0].box.x0).toBeGreaterThanOrEqual(0.5); // mapped into the whole frame through the region
  });

  test("typing is new content; a blinking caret and a still picture are not", () => {
    const w = 480, h = 270, n = 60;
    const typed = novelChanges({ w, h, fps: 10, frames: frameSet(w, h, n, (f, i) => { for (let c = 0; c < i; c++) rect(f, w, 20 + c * 6, 60, 5, 8); }) });
    expect(typed.length).toBeGreaterThan(8);
    expect(stillStretches(0, 6, typed)).toEqual([]);
    const blink = novelChanges({ w, h, fps: 10, frames: frameSet(w, h, n, (f, i) => { if (Math.floor(i / 5) % 2) rect(f, w, 200, 60, 2, 18); }) });
    expect(blink).toEqual([]);
    expect(novelChanges({ w, h, fps: 10, frames: frameSet(w, h, n, () => {}) })).toEqual([]);
    expect(stillStretches(10, 16, [11, 11.4, 14])).toEqual([{ s: 11.4, e: 14 }, { s: 14, e: 16 }]);
  });
});

describe.skipIf(!hasFfmpeg)("on real video", () => {
  let dir, typingFile, stillFile, blinkFile;
  const w = 960, h = 540;
  const encode = async (name, draw, n = 180) => {
    const raw = path.join(dir, `${name}.gray`), out = path.join(dir, `${name}.mp4`);
    const frames = frameSet(w, h, n, (f, i) => draw(f, i, w));
    await Bun.write(raw, Buffer.concat(frames.map(f => Buffer.from(f))));
    const r = await runProcess("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "rawvideo", "-pix_fmt", "gray", "-s", `${w}x${h}`, "-r", "30", "-i", raw,
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", out]);
    if (r.code !== 0) throw new Error(r.stderr);
    return out;
  };
  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "studio-framing-"));
    typingFile = await encode("typing", typing);
    stillFile = await encode("still", () => {});
    blinkFile = await encode("blink", caret);
  }, 60000);
  afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

  const doc = { resolveMedia: p => p };
  const take = file => ({ asset: { media: file }, layer: { at: 10, in: 0, duration: 6, motion: { camera: [] } } });
  const events = [{ v: 0, type: "windows", views: [{ id: 1, x: 0, y: 40, width: 1536, height: 800, activated: true }] }];

  test("the whole-frame detector calls slow typing frozen; the finer look in the window does not", async () => {
    const m = await measureRender({ file: typingFile, run: runProcess, threads: 2 });
    const freeze = parseIntervals(m.stderr, "freeze");
    expect(freeze.length).toBeGreaterThan(0); // the reel's false WARN: a few characters are below 320 px freezedetect
    const { asset, layer } = take(typingFile);
    // the typing starts after a one-second pause: that second is still, the rest is not
    const still = await recheckFreeze(doc, { layer, asset, output: OUT, events, freeze: { s: 10, e: 16 } });
    expect(still.every(x => x.e <= 11.6)).toBe(true);
  }, 60000);

  test("a still picture and a blinking caret stay frozen", async () => {
    for (const file of [stillFile, blinkFile]) {
      const { asset, layer } = take(file);
      expect(await recheckFreeze(doc, { layer, asset, output: OUT, events, freeze: { s: 10, e: 16 } })).toEqual([{ s: 10, e: 16 }]);
    }
  }, 60000);

  test("a typing close-up planned from a take keeps the typed line in frame", async () => {
    // a close-up on the start of the line, while 60 characters are typed across the window
    const keys = [{ t: 0, zoom: 1, x: 0.5, y: 0.5 }, { t: 0.8, zoom: 1.8, x: 0.3, y: 0.3 }, { t: 6, zoom: 1.8, x: 0.3, y: 0.3 }];
    const r = await followTyping(doc, { asset: { media: typingFile }, output: OUT, events, clipIn: 0, duration: 6, keys, spans: [{ from: 1, to: 6 }] });
    expect(r.problems).toEqual([]);
    expect(r.follows).toHaveLength(1);
    // the last characters (around x = 640 of 960) are in frame at the end; the old keys left them out
    const end = { x0: 0.655, y0: 0.22, x1: 0.675, y1: 0.26 };
    expect(visibleBy(cameraAt(keys, 5.9), end)).toBe(false);
    expect(visibleBy(cameraAt(r.keys, 5.9), end)).toBe(true);
    const frames = await readGrayFrames({ file: typingFile, from: 0, duration: 1, region: { x: 0, y: 0, w: 0.5, h: 0.5 }, source: { width: w, height: h }, width: 240, fps: 5, run: runProcess });
    expect(frames.frames).toHaveLength(5);
    expect([frames.w, frames.h]).toEqual([240, 136]);
  }, 60000);
});

describe("overlays keep clear of the recorded desktop's panel", () => {
  const registry = createDefaultRegistry();
  beforeAll(async () => { await loadTemplateLibrary(registry, { dir: LIBRARY_DIR }); });
  const takeAsset = { id: "v", kind: "video", media: "media/v.mp4", facts: { duration: 20, width: 1920, height: 1080, take: { events: "takes/v/events.jsonl", outputs: [OUT], markList: [] } }, license: { id: "own" }, stale: false };
  const state = camera => ({
    document: { schemaVersion: 1, id: "d", title: "D", fps: 30, formats: [{ id: "wide", width: 1920, height: 1080 }], style: { locale: "en" }, outputs: [], links: {}, createdAt: "x", updatedAt: "x", kind: "video" },
    assets: { assets: [takeAsset] },
    structure: { scenes: [] },
    presentation: { tracks: [
      { id: "t", kind: "video", muted: false, effects: [], clips: [{ id: "c", asset: "asset:v", at: 0, duration: 10, params: {}, effects: [], ...(camera ? { camera } : {}) }] },
      { id: "speed-badges", kind: "composition", muted: false, effects: [], clips: [{ id: "b", template: "speed-badge", at: 2, duration: 3, params: { rate: 4 }, effects: [] }] },
    ], scenes: [], captions: { from: "none" }, overrides: {} },
  });

  test("the reel's 4x badge: the panel reaches into the frame and the badge is told how far", () => {
    const panel = DEFAULT_PANEL / OUT.height;
    const wide = compile(state(null), registry, { formatId: "wide" }).layers.find(l => l.clipId === "b");
    expect(wide.safe.top).toBeCloseTo(panel, 3);
    // the reel's c6 close-up (1.225x, top of the window): the panel is larger in the frame
    const zoomed = compile(state([{ t: 0, zoom: 1.225, x: 0.456, y: 0.42 }]), registry, { formatId: "wide" }).layers.find(l => l.clipId === "b");
    const viewTop = 0.42 - 0.5 / 1.225;
    expect(zoomed.safe.top).toBeCloseTo((panel - viewTop) * 1.225, 3);
    // zoomed below the panel: nothing to keep clear of
    const below = compile(state([{ t: 0, zoom: 1.6, x: 0.5, y: 0.6 }]), registry, { formatId: "wide" }).layers.find(l => l.clipId === "b");
    expect(below.safe).toBeUndefined();
  });

  test("the page gets the safe area, and the badge sits below the panel", () => {
    const html = registry.get("speed-badge").impl.html({ params: { rate: 4 }, width: 1920, height: 1080, duration: 3, locale: "en", fps: 30, safe: { top: 0.09 } });
    expect(html).toContain('"safe":{"top":0.09}');
    const page = runTemplate(html, { width: 1920, height: 1080, duration: 3, safe: { top: 0.09 } });
    expect(parseFloat(page.vars["--top"])).toBeGreaterThanOrEqual(0.09 * 1080 + 20);
    const plain = runTemplate(registry.get("speed-badge").impl.html({ params: { rate: 4 }, width: 1920, height: 1080, duration: 3, locale: "en", fps: 30 }), { width: 1920, height: 1080, duration: 3 });
    expect(parseFloat(plain.vars["--top"])).toBeCloseTo(1080 * 0.06, 3); // no take chrome: where it always was
  });

  test("the panel edge comes from the take; a staged clip's corners are backdrop", () => {
    expect(takeChrome({ markList: [{ data: { panel: "bottom" } }] })).toEqual({ edge: "bottom", size: DEFAULT_PANEL });
    expect(takeChrome({ chrome: { edge: "left", size: 64 } })).toEqual({ edge: "left", size: 64 });
    const asset = { facts: { take: { outputs: [OUT], markList: [{ data: { panel: "bottom" } }] } } };
    const bottom = chromeInsets({ layer: { at: 0, motion: null }, asset, format: { width: 1920, height: 1080 }, from: 0, to: 1 });
    expect(bottom.bottom).toBeCloseTo(DEFAULT_PANEL / OUT.height, 3);
    expect(bottom.top).toBe(0);
    expect(chromeInsets({ layer: { at: 0, stage: {} }, asset, format: { width: 1920, height: 1080 }, from: 0, to: 1 })).toBeNull();
    const layers = [{ type: "media", media: "m", at: 0, duration: 5, trackIndex: 0 }, { type: "overlay", at: 1, duration: 1, trackIndex: 1 }];
    applySafeAreas(layers, new Map([["v", { media: "m", ...asset }]]), { width: 1920, height: 1080 });
    expect(layers[1].safe).toEqual({ bottom: +(DEFAULT_PANEL / OUT.height).toFixed(3) });
  });
});

describe("caption looks", () => {
  const registry = createDefaultRegistry();
  beforeAll(async () => { await loadTemplateLibrary(registry, { dir: LIBRARY_DIR }); });

  test("bold captions keep the words already in centred as the line builds", () => {
    const words = [{ w: "make", s: 0, e: 0.3 }, { w: "it", s: 0.4, e: 0.6 }, { w: "vertical", s: 0.8, e: 1.1 }];
    const html = registry.get("caption-bold").impl.html({ params: { text: "make it vertical", words, position: "bottom" }, width: 1920, height: 1080, duration: 1.4, locale: "en", fps: 30 });
    const page = runTemplate(html, { width: 1920, height: 1080, duration: 1.4 });
    const line = page.byId.line;
    const widths = line.children.map(c => c.offsetWidth);
    const total = widths.reduce((a, b) => a + b, 0);
    const centreOfShown = (t, n) => { page.seek(t); const shift = parseFloat(/translateX\(([-\d.]+)px\)/.exec(line.style.transform ?? "")?.[1] ?? "0"); return shift + widths.slice(0, n).reduce((a, b) => a + b, 0) / 2 - total / 2; };
    expect(Math.abs(centreOfShown(0.3, 1))).toBeLessThan(0.5);   // "MAKE" alone: centred
    expect(Math.abs(centreOfShown(0.7, 2))).toBeLessThan(0.5);   // "MAKE IT": centred
    expect(Math.abs(centreOfShown(1.3, 3))).toBeLessThan(0.5);   // the whole line
  });

  test("clean and karaoke bands are opaque enough that the UI behind does not show through", () => {
    for (const id of ["caption-clean", "caption-karaoke"]) {
      const html = registry.get(id).impl.html({ params: { text: "a b", position: "bottom" }, width: 1920, height: 1080, duration: 2, locale: "en", fps: 30 });
      const rule = /\.(band|line)\s*\{[^}]*?background:\s*rgba\(\s*8,\s*9,\s*12,\s*([\d.]+)\)/.exec(html);
      expect(rule).not.toBeNull();
      expect(Number(rule[2])).toBeGreaterThanOrEqual(0.8);
    }
  });
});

/**
 * Runs a template page's own script against a small stand-in for the DOM (no browser on the test host): enough for
 * the caption and badge templates (custom properties, elements, text, onSeek). Text is 10 px per character.
 */
function runTemplate(html, frame) {
  const vars = {};
  const byId = {};
  const el = (tag, id) => {
    const e = { tag, id, className: "", children: [], style: { setProperty(k, v) { this[k] = v; } }, _text: "",
      get textContent() { return this._text; }, set textContent(v) { this._text = String(v); },
      get offsetWidth() { return this.children.length ? this.children.reduce((n, c) => n + (c.offsetWidth ?? 0), 0) : this._text.length * 10; },
      get scrollWidth() { return this.offsetWidth; },
      append(...xs) { this.children.push(...xs); } };
    if (id) byId[id] = e;
    return e;
  };
  for (const m of html.matchAll(/<(\w+)[^>]*\sid="([\w-]+)"/g)) if (m[2] !== "studio-template") el(m[1], m[2]);
  const hooks = [];
  const studio = { frame, params: JSON.parse(/window\.__STUDIO_PARAMS__ = (.*?);/.exec(html)[1]), onSeek: fn => hooks.push(fn) };
  const document = { documentElement: { style: { setProperty: (k, v) => { vars[k] = v; } } }, getElementById: id => byId[id], createElement: t => el(t), createTextNode: t => ({ textContent: t, offsetWidth: 0 }) };
  const getComputedStyle = () => ({ direction: "ltr", marginLeft: "0px", marginRight: "0px" });
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]).filter(s => s.includes("window.__studio")).at(-1);
  new Function("window", "document", "getComputedStyle", script)({ __studio: studio }, document, getComputedStyle);
  return { vars, byId, seek: t => hooks.forEach(fn => fn(t, {})) };
}
