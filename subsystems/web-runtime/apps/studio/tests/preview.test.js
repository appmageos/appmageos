// Live preview (Studio UI spec §6): the frame-state function must agree with the ffmpeg graph's own arithmetic,
// the clock must follow its master, the bundle routes must refuse anything outside the bundle, and the preview's
// mix key must be the render's key (so the preview plays the render's own cached sound).
import { test, expect, describe } from "bun:test";
import { mkdtemp, mkdir, writeFile, symlink, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { redactionBox, cameraCrop, parseGrade, stateAt, frameSummary, frameTime, mediaFidelity } from "../src/client/preview/FrameState.js";
import { PreviewClock } from "../src/client/preview/PreviewClock.js";
import * as curves from "../src/client/preview/curves.js";
import * as Motion from "../src/server/render/Motion.js";
import * as AudioDesign from "../src/server/render/AudioDesign.js";
import { redactRegion } from "../src/server/render/FfmpegGraph.js";
import { cameraFilters } from "../src/server/render/MotionBlur.js";
import { audioMixKey } from "../src/server/render/OfflineRenderer.js";
import { SEEK_RELAY as SEEK_RELAY_TEXT, previewRange, withRelay, resolveBundleFile, rewriteLocalUrls, publicLocalFile, localReferences } from "../src/server/services/StudioPreview.js";

/** The graph's redaction crop and blur, read back from the filter text it emits. */
function graphRedaction(r) {
  const graph = ["[in]null[l0]"];
  redactRegion({ add() {}, label() {}, restart() {} }, r, "t", graph);
  const [, w, h, x, y] = /crop=(\d+):(\d+):(\d+):(\d+)/.exec(graph[1]).map(Number);
  return { x, y, w, h, sigma: Number(/gblur=sigma=(\d+)/.exec(graph[1])[1]) };
}

/** Evaluate one ffmpeg expression of a still camera (no t) in JS. */
const ffeval = expr => Function("clip", "max", "trunc", `return (${expr});`)((v, a, b) => Math.min(b, Math.max(a, v)), Math.max, Math.trunc);

describe("FrameState agrees with the ffmpeg graph", () => {
  test("redaction box and blur equal redactRegion's crop, including at the frame edge", () => {
    for (const r of [{ x: 100, y: 80, w: 300, h: 40 }, { x: 3, y: 2, w: 50, h: 500, frameW: 1920, frameH: 1080 }, { x: 1800, y: 1000, w: 200, h: 200, frameW: 1920, frameH: 1080 }]) {
      const mine = redactionBox(r, 0), theirs = graphRedaction(r);
      expect({ x: mine.x, y: mine.y, w: mine.w, h: mine.h, sigma: mine.sigma }).toEqual(theirs);
    }
  });

  test("a redaction is on only inside its time range (clip-local, inclusive)", () => {
    const r = { x: 0, y: 0, w: 10, h: 10, from: 1, to: 2 };
    expect([0.5, 1, 1.5, 2, 2.5].map(t => redactionBox(r, t).on)).toEqual([false, true, true, true, false]);
  });

  test("camera crop equals cameraFilters' scale and crop for a held zoom", () => {
    const cw = 1920, ch = 1080;
    for (const key of [{ t: 0, zoom: 2, x: 0.3, y: 0.7 }, { t: 0, zoom: 1.37, x: 0.95, y: 0.05 }, { t: 0, zoom: 1.5, x: 0.613, y: 0.388 }, { t: 0, zoom: 0.5, x: 0.5, y: 0.5 }]) {
      const [scale, crop] = cameraFilters([key], { cw, ch });
      const sw = ffeval(/w='([^']+)'/.exec(scale)[1]), sh = ffeval(/h='([^']+)'/.exec(scale)[1]);
      // ffmpeg's crop clamps its offset into the scaled picture
      const cx = Math.trunc(Math.min(sw - cw, Math.max(0, ffeval(/x='([^']+)'/.exec(crop)[1])))), cy = Math.trunc(Math.min(sh - ch, Math.max(0, ffeval(/y='([^']+)'/.exec(crop)[1]))));
      const mine = cameraCrop([key], 0, { cw, ch });
      expect([mine.width, mine.height]).toEqual([sw, sh]);
      expect(mine.left).toBeCloseTo(cx, 6);
      expect(mine.top).toBeCloseTo(cy, 6);
    }
  });

  test("grade: eq and two-point curves are reproduced, anything else is listed as unsupported", () => {
    const g = parseGrade(["eq=contrast=1.1:saturation=0.9", "curves=all='0/0.05 1/0.95'", "unsharp=5:5:1"]);
    expect(g.steps[0]).toEqual({ kind: "eq", contrast: 1.1, brightness: 0, saturation: 0.9, gamma: 1 });
    expect(g.steps[1].slope).toBeCloseTo(0.9, 9);
    expect(g.steps[1].intercept).toBeCloseTo(0.05, 9);
    expect(g.unsupported).toEqual(["unsharp"]);
    expect(mediaFidelity({ filters: ["unsharp=5:5:1"], motionBlur: { samples: 4 } }).map(f => `${f.effect}:${f.class}`)).toEqual(["unsharp:X", "motion-blur:X"]);
  });

  test("visible layers are snapped to the frame grid, end exclusive, with source time in + local", () => {
    const plan = { duration: 4, fps: 30, format: { width: 640, height: 360 }, scenes: [{ id: "a", start: 0 }, { id: "b", start: 2 }], layers: [
      { clipId: "v", type: "media", mediaKind: "video", media: "m/v.mp4", at: 0, in: 5, duration: 2, filters: [] },
      { clipId: "w", type: "media", mediaKind: "video", media: "m/w.mp4", at: 2, in: 0, duration: 2, filters: [] },
      { clipId: "o", type: "overlay", template: "lower-third", at: 1, duration: 1 },
    ] };
    expect(frameTime(1.0499, 30)).toBeCloseTo(31 / 30, 9);
    const s = stateAt(plan, 1.5);
    expect(s.layers.map(l => l.clipId)).toEqual(["v", "o"]);
    expect(s.layers[0].sourceTime).toBeCloseTo(6.5, 9);
    expect(stateAt(plan, 2).layers.map(l => l.clipId)).toEqual(["w"]);
    expect(frameSummary(plan, 2.5).scene).toBe("b");
  });
});

test("the curves the browser uses are the ones the renderer and the audio design use", () => {
  for (const name of ["EASES", "easeAt", "sampleAt", "animates"]) expect(Motion[name]).toBe(curves[name]);
  for (const name of ["windowAt", "envelopeDb"]) expect(AudioDesign[name]).toBe(curves[name]);
});

describe("PreviewClock", () => {
  test("anchored time, rate and pause", () => {
    let now = 10;
    const c = new PreviewClock({ now: () => now });
    c.set(5);
    expect(c.time()).toBe(5);
    c.play(); now += 2;
    expect(c.time()).toBeCloseTo(7, 9);
    c.setRate(0.5); now += 2;
    expect(c.time()).toBeCloseTo(8, 9);
    c.pause(); now += 5;
    expect(c.time()).toBeCloseTo(8, 9);
  });

  test("playing, it follows the master (the render's mix) when they drift apart, not within tolerance", () => {
    let now = 0, master = 0.02;
    const c = new PreviewClock({ now: () => now, follow: 0.04 });
    c.master = { time: () => master };
    c.play();
    expect(c.time()).toBe(0); // 20 ms apart: kept
    now = 1; master = 1.3;
    expect(c.time()).toBeCloseTo(1.3, 9);
    now = 1.5; master = 1.79;
    expect(c.time()).toBeCloseTo(1.8, 9); // re-anchored on the master, then within tolerance again
  });
});

describe("preview range and pages", () => {
  const plan = { duration: 30, scenes: [{ id: "a", start: 0 }, { id: "b", start: 10 }, { id: "c", start: 22 }] };
  test("scenes, seconds, unknown scene and an empty range", () => {
    expect(previewRange(plan)).toEqual({ from: 0, to: 30 });
    expect(previewRange(plan, { scenes: ["b"] })).toEqual({ from: 10, to: 22 });
    expect(previewRange(plan, { scenes: ["b", "c"] })).toEqual({ from: 10, to: 30 });
    expect(previewRange(plan, { from: 5, to: 50 })).toEqual({ from: 5, to: 30 });
    expect(previewRange(plan, { scenes: ["z"] }).problem).toContain("no timeline scene z");
    expect(previewRange(plan, { from: 9, to: 9 }).problem).toContain("empty");
  });

  test("the seek relay goes before </body>, or at the end without one", () => {
    expect(withRelay("<html><body><p>x</p></body></html>")).toMatch(/<p>x<\/p><script>[\s\S]*<\/script>\n<\/body><\/html>$/);
    expect(withRelay("<p>x</p>")).toMatch(/^<p>x<\/p>\n<script>/);
  });

  test("only the OS's own files are copied and rewritten, never a home folder", () => {
    const apps = "/opt/apps";
    expect(publicLocalFile("/usr/share/appmage/logo.png", apps)).toBe(true);
    expect(publicLocalFile("/opt/apps/studio/x.js", apps)).toBe(true);
    expect(publicLocalFile("/home/k/Videos/secret.png", apps)).toBe(false);
    expect(publicLocalFile("/usr/share/../../etc/shadow", apps)).toBe(false);
    const html = `<img src="file:///usr/share/appmage/logo.png"><img src="file:///home/k/a.png"><script src="file:///opt/apps/s/m.js"></script>`;
    expect(rewriteLocalUrls(html, apps)).toBe(`<img src="../files/usr/share/appmage/logo.png"><img src="file:///home/k/a.png"><script src="../files/opt/apps/s/m.js"></script>`);
    expect(localReferences(html).urls).toContain("file:///home/k/a.png"); // found, but publicLocalFile keeps it out
  });
});

describe("bundle routes refuse everything outside the bundle", () => {
  test("the in-app grant route", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "studio-preview-"));
    const dir = path.join(root, "bundle");
    await mkdir(path.join(dir, "player"), { recursive: true });
    await writeFile(path.join(dir, "plan.json"), "{}");
    await writeFile(path.join(root, "secret.txt"), "x");
    await symlink(path.join(root, "secret.txt"), path.join(dir, "out.txt"));
    const grants = new Map([["g1", dir]]);
    expect(await resolveBundleFile(grants, "g1", "plan.json")).toBe(path.join(await (await import("node:fs/promises")).realpath(dir), "plan.json"));
    for (const bad of ["../secret.txt", "player/../../secret.txt", "/etc/passwd", "out.txt", "player", "", "a\\b", "./plan.json", "plan.json\0"]) expect(await resolveBundleFile(grants, "g1", bad)).toBeNull();
    expect(await resolveBundleFile(grants, "nope", "plan.json")).toBeNull();
    await rm(root, { recursive: true, force: true });
  });
});

test("the preview's mix key is the render's: same plan, engine, exporter and media give the same key; any change gives another", () => {
  const plan = { duration: 4, fps: 30, format: { id: "wide", width: 640, height: 360 }, audio: [{ clipId: "n", role: "narration", media: "m/n.wav", at: 0.5, in: 0, duration: 2, volume: 1, loop: false, filters: [], duck: null }], layers: [], cues: [] };
  const shas = new Map([["m/n.wav", "abc"]]);
  const key = audioMixKey(plan, { engine: "e1", exporter: {}, mediaShas: shas });
  expect(audioMixKey(structuredClone(plan), { engine: "e1", exporter: {}, mediaShas: new Map(shas) })).toBe(key);
  expect(audioMixKey(plan, { engine: "e2", exporter: {}, mediaShas: shas })).not.toBe(key);
  expect(audioMixKey(plan, { engine: "e1", exporter: {}, mediaShas: new Map([["m/n.wav", "def"]]) })).not.toBe(key);
});

describe("just studio-preview is a thin caller that prints a Studio link (UI spec §6.7)", () => {
  test("arguments: an explicit instance, one document, nothing else", async () => {
    const { parse, linkKey } = await import("../../../../../scripts/studio-preview.mjs");
    expect(parse(["my-video", "--instance", "box1", "--draft", "--days", "3"])).toMatchObject({ project: "my-video", instance: "box1", draft: true, days: 3 });
    expect(() => parse(["a", "b"])).toThrow(/unexpected argument/);
    expect(() => parse(["a", "--instance"])).toThrow(/needs a value/);
    expect(linkKey({ instance: "box1", project: "v" })).toBe("box1/v//final");
    expect(linkKey({ instance: "box1", project: "v", format: "tall", draft: true })).toBe("box1/v/tall/draft");
  });

  test("a remembered link is printed again only while the instance says it is live on the LAN and not about to expire", async () => {
    const { reusable } = await import("../../../../../scripts/studio-preview.mjs");
    const now = Date.parse("2026-12-10T12:00:00Z");
    const saved = { id: "abc", url: "http://192.168.1.42:47900/p/t/index.html" };
    const link = over => [{ id: "abc", active: true, lan: true, expiresAt: "2026-12-17T12:00:00Z", ...over }];
    expect(reusable(saved, link(), now)).toBe(true);
    expect(reusable(saved, link({ active: false }), now)).toBe(false);                        // revoked or expired
    expect(reusable(saved, link({ lan: false }), now)).toBe(false);
    expect(reusable(saved, link({ expiresAt: "2026-12-10T12:30:00Z" }), now)).toBe(false);    // expires within the hour
    expect(reusable(saved, [], now)).toBe(false);                                              // unknown to the instance
    expect(reusable(null, link(), now)).toBe(false);
  });

  test("remembered links are kept private (0600 in a 0700 folder)", async () => {
    const { readLinks, writeLinks } = await import("../../../../../scripts/studio-preview.mjs");
    const { stat: st } = await import("node:fs/promises");
    const dir = await mkdtemp(path.join(os.tmpdir(), "studio-links-"));
    const file = path.join(dir, "studio-preview", "links.json");
    expect(await readLinks(file)).toEqual({});
    await writeLinks({ "box1/v//final": { id: "abc", url: "u" } }, file);
    expect(await readLinks(file)).toEqual({ "box1/v//final": { id: "abc", url: "u" } });
    expect((await st(file)).mode & 0o777).toBe(0o600);
    expect((await st(path.dirname(file))).mode & 0o777).toBe(0o700);
    await rm(dir, { recursive: true, force: true });
  });
});

test("a transition's tail and head share the decoder of the clip they extend; other clips of the same file do not", async () => {
  const { decoderGroups } = await import("../src/client/preview/FrameState.js");
  const v = (clipId, at, inn, duration, media = "m/a.mp4") => ({ clipId, type: "media", mediaKind: "video", media, at, in: inn, duration });
  const plan = { fps: 30, layers: [
    v("c-result", 278.933, 46.307, 7.4), v("c-result~out", 285.833, 53.207, 1),           // same source time as c-result
    v("ask", 286.333, 57.767, 9, "m/b.mp4"), v("ask~in", 285.833, 57.267, 1, "m/b.mp4"), // same source time as ask
    v("later", 300, 10, 2),                                                                // same file, another cut
    { clipId: "img", type: "media", mediaKind: "image", media: "m/i.png", at: 0, in: 0, duration: 2 },
  ] };
  const g = decoderGroups(plan);
  expect(g.get("c-result")).toBe(g.get("c-result~out"));
  expect(g.get("ask")).toBe(g.get("ask~in"));
  expect(g.get("c-result")).not.toBe(g.get("ask"));
  expect(g.has("later")).toBe(false);
  expect(g.has("img")).toBe(false);
});

test("the seek relay waits for fonts and images before its first answer, and draws that frame again", () => {
  expect(SEEK_RELAY_TEXT).toMatch(/document\.fonts && document\.fonts\.ready/);
  expect(SEEK_RELAY_TEXT).toMatch(/if \(first\) \{ first = false; await settle\(\); await window\.__seek\(d\.seek\); \}/);
});
