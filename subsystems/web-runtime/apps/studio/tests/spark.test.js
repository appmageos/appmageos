// Offline Spark (STUDIO-backdrop): the performance timeline is pure and deterministic; the template validates its
// parameters against the avatar catalogue and writes a page that loads the desktop's own model and animator.
import { describe, test, expect } from "bun:test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { sparkTimeline, blinkTimes, smoothVisemes, GESTURE_FADE_IN } from "../src/server/library/spark/spark-timeline.js";
import { SPARK_FILES, SPARK_MODELS, SPARK_GESTURES, loadSparkVersion } from "../src/server/engine/plugins/spark.js";
import { createDefaultRegistry } from "../src/server/engine/plugins/builtins.js";
import { compile } from "../src/server/engine/Compiler.js";

describe("spark timeline", () => {
  const durations = { wave: 2, appear: 2.2, disappear: 1.8 };

  test("a gesture eases in over the idle, holds, eases out; nothing outside its span", () => {
    const tl = sparkTimeline({ gestures: [{ t: 1, name: "wave" }] }, { duration: 6, durations });
    expect(tl.at(0.9).gestures).toEqual([]);
    expect(tl.at(1 + GESTURE_FADE_IN / 2).gestures[0].w).toBeCloseTo(0.5, 2);
    expect(tl.at(2).gestures[0]).toEqual({ anim: "wave", t: 1, progress: 0.5, w: 1 }); // wave lasts 2 s in the catalogue
    expect(tl.at(2.95).gestures[0].w).toBeLessThan(0.2);
    expect(tl.at(3.1).gestures).toEqual([]);
    expect(tl.at(2).idle).toEqual({ anim: "idle_natural", t: 2 });
  });

  test("appear hides Spark before it; disappear hides it after", () => {
    const tl = sparkTimeline({ gestures: [{ t: 0.5, name: "appear" }, { t: 4, name: "disappear" }] }, { duration: 8, durations });
    expect(tl.at(0.2).visible).toBe(false);
    expect(tl.at(0.6).visible).toBe(true);
    expect(tl.at(0.6).gestures[0].w).toBe(1); // portals are not faded: they carry their own scale animation
    expect(tl.at(2.65).gestures[0].w).toBeLessThan(0.3); // the entrance settles into the idle (appear lasts 2.2 s)
    expect(tl.at(4.05).gestures[0].w).toBeLessThan(0.3); // an exit leaves the idle gradually ...
    expect(tl.at(5.7).gestures[0].w).toBe(1); // ... and ends at full weight, where its own scale has shrunk Spark away
    expect(tl.at(1.6).gestures[0].progress).toBeCloseTo(0.5, 3); // the page plays the portal over the document's span, not the animator's
    expect(tl.at(5).visible).toBe(true);
    expect(tl.at(5.9).visible).toBe(false);
  });

  test("emotions cross-fade and hold; neutral clears the face", () => {
    const tl = sparkTimeline({ emotions: [{ t: 1, name: "happy" }, { t: 3, name: "surprised", weight: 0.8 }, { t: 5, name: "neutral" }] }, { duration: 8 });
    expect(tl.at(0.5).expressions).toEqual({});
    expect(tl.at(2).expressions.happy).toBe(1);
    const mid = tl.at(3.175).expressions;
    expect(mid.surprised).toBeCloseTo(0.4, 1);
    expect(mid.happy).toBeCloseTo(0.5, 1);
    expect(tl.at(4).expressions).toEqual({ surprised: 0.8 });
    expect(tl.at(6).expressions).toEqual({});
  });

  test("blinks are seeded: the same seed gives the same schedule, every 2-6 s", () => {
    expect(blinkTimes(7, 30)).toEqual(blinkTimes(7, 30));
    expect(blinkTimes(7, 30)).not.toEqual(blinkTimes(8, 30));
    const b = blinkTimes(7, 60);
    for (let i = 1; i < b.length; i++) expect(b[i] - b[i - 1]).toBeGreaterThanOrEqual(2 - 1e-9);
    const tl = sparkTimeline({ blinkSeed: 7 }, { duration: 60 });
    expect(tl.at(b[0] + 0.07).blink).toBe(1);
    expect(tl.at(b[0] - 0.01).blink).toBe(0);
  });

  test("the mouth follows the voice line from voiceAt, smoothed like the desktop, and the arms talk with it", () => {
    const frames = Array.from({ length: 120 }, (_, i) => (i >= 30 && i < 90 ? { aa: 1, ih: 0, ou: 0, ee: 0, oh: 0 } : { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 }));
    const smooth = smoothVisemes({ frames });
    expect(smooth[30].aa).toBeCloseTo(0.7, 5);
    expect(smooth[31].aa).toBeCloseTo(0.91, 5);
    expect(smooth[90].aa).toBeLessThan(smooth[89].aa);
    const tl = sparkTimeline({ voiceAt: 2 }, { duration: 6, visemes: { frames }, visemeFps: 60 });
    expect(tl.at(1).mouth.aa).toBe(0);
    expect(tl.at(2 + 60 / 60).mouth.aa).toBeGreaterThan(0.9);
    expect(tl.at(2 + 60 / 60).talk).toBeGreaterThan(0.5);
    expect(tl.at(5).talk).toBe(0);
    expect(sparkTimeline({ voiceAt: 2, talk: false }, { duration: 6, visemes: { frames } }).at(3).talk).toBe(0);
  });

  test("camera keys reframe with easing: a dolly-in from full to close-up, orbiting", () => {
    const tl = sparkTimeline({ shot: "full", camera: [{ t: 1, shot: "full", orbit: 0 }, { t: 3, shot: "close-up", orbit: 20, ease: "linear" }] }, { duration: 4 });
    const a = tl.at(0.5).camera, b = tl.at(2).camera, c = tl.at(3.5).camera;
    expect(a.span).toBeGreaterThan(c.span);
    expect(b.orbit).toBeCloseTo(10, 6);
    expect(c.orbit).toBe(20);
    expect(b.span).toBeCloseTo((a.span + c.span) / 2, 6);
  });
});

describe("spark template", () => {
  test("is a listed template whose parameters are checked against the avatar catalogue", () => {
    const registry = createDefaultRegistry();
    expect(registry.list("template").map(p => p.id)).toContain("spark");
    expect(Object.keys(SPARK_GESTURES)).toContain("wave");
    expect(() => registry.parseParams("spark", { gestures: [{ t: 0, name: "moonwalk" }] })).toThrow();
    const p = registry.parseParams("spark", { gestures: [{ t: 1, name: "wave" }], shot: "close-up" });
    expect(p.quality).toBe(2);
  });

  test("Spark looks as the desktop shows it by default: the default theme and no decals", async () => {
    const registry = createDefaultRegistry();
    const p = registry.parseParams("spark", {});
    const desktop = JSON.parse(await readFile(new URL("../../system-ui-server/src/server/defaults/ai.json", import.meta.url), "utf8")).avatar;
    expect(p.theme).toBe(desktop.themeId);
    expect(p.pattern).toBe(desktop.patternId);
    expect(() => registry.parseParams("spark", { pattern: "not-a-pattern" })).toThrow();
    const html = registry.get("spark").impl.html({ params: p, width: 640, height: 360, duration: 3, locale: "en", fps: 30, assets: {} });
    expect(html).toContain(`"pattern":"${desktop.patternId}"`);
    const page = await readFile(fileURLToPath(SPARK_FILES.page), "utf8");
    expect(page).toMatch(/applyPatternToVrm\(vrm, cfg\.pattern/);
  });

  test("the page imports the desktop's own files, all of which exist, and carries their content version", async () => {
    for (const url of [...Object.values(SPARK_FILES).filter(u => !u.endsWith("/")), ...Object.values(SPARK_MODELS)]) {
      await expect(readFile(fileURLToPath(url)).then(b => b.length > 0)).resolves.toBe(true);
    }
    const version = await loadSparkVersion();
    expect(version).toMatch(/^[0-9a-f]{16}$/);
    const registry = createDefaultRegistry();
    const html = registry.get("spark").impl.html({ params: registry.parseParams("spark", { voice: "line" }), width: 640, height: 360, duration: 3, locale: "en", fps: 30, assets: { line: "../media/line.wav" } });
    expect(html).toContain('<script type="importmap">');
    expect(html).toContain(SPARK_FILES.page);
    expect(html).toContain(version);
    expect(html).toContain('"line":"../media/line.wav"');
    expect(html).toContain('"duration":3');
  });

  test("compiles as an overlay on a composition track", () => {
    const now = new Date().toISOString();
    const plan = compile({
      document: { schemaVersion: 1, id: "d", title: "D", kind: "video", fps: 30, formats: [{ id: "wide", width: 640, height: 360 }], style: { locale: "en" }, outputs: [], links: {}, createdAt: now, updatedAt: now },
      assets: { assets: [] }, structure: { scenes: [] },
      presentation: { tracks: [{ id: "g", kind: "composition", muted: false, effects: [], clips: [{ id: "spark", template: "spark", at: 0, duration: 3, params: { gestures: [{ t: 0.5, name: "wave" }] }, effects: [] }] }],
        scenes: [], captions: { from: "none", template: "captions", burnIn: true }, overrides: {} },
    }, createDefaultRegistry());
    expect(plan.layers[0]).toMatchObject({ type: "overlay", template: "spark", duration: 3 });
  });
});
