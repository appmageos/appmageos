// Director highlights (engine/Highlights.js, plugins/highlight.js): marks on a clip become overlays that follow the
// clip's box, fit and camera; the rules (one at a time, a readable length, inside the clip) are compile problems.
import { describe, test, expect, afterAll } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { compile, CompileError } from "../src/server/engine/Compiler.js";
import { createDefaultRegistry } from "../src/server/engine/plugins/builtins.js";
import { regionInFrame, trackRegion, HIGHLIGHT_PALETTE, HIGHLIGHT_STYLES, colorsClash, resolveHighlightPalette, recolorHighlightLayer, isWarm, APPROVAL_FALLBACKS } from "../src/server/engine/Highlights.js";
import { highlightPage } from "../src/server/engine/plugins/highlight.js";
import { compositionHazards } from "../src/server/engine/compositions/runtime.js";
import { cameraFilters } from "../src/server/render/MotionBlur.js";
import { runProcess } from "../src/server/render/MediaProbe.js";

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
const registry = createDefaultRegistry();
const format = { width: 1920, height: 1080 };

const state = ({ effects, camera, transform, fit, facts = { duration: 20, width: 1920, height: 1080 } }) => ({
  document: { schemaVersion: 1, id: "d", title: "D", fps: 30, formats: [{ id: "wide", ...format }], style: { locale: "en" }, outputs: [], links: {}, createdAt: "x", updatedAt: "x", kind: "video" },
  assets: { assets: [{ id: "v", kind: "video", media: "media/v.mp4", facts, license: { id: "own" }, stale: false }] },
  structure: { scenes: [] },
  presentation: { tracks: [
    { id: "t", kind: "video", muted: false, effects: [], clips: [{ id: "c", asset: "asset:v", at: 5, duration: 10, params: {}, effects,
      ...(camera ? { camera } : {}), ...(transform ? { transform } : {}), ...(fit ? { fit } : {}) }] },
    { id: "gfx", kind: "composition", muted: false, effects: [], clips: [{ id: "g", template: "lower-third", at: 0, duration: 2, params: { text: "x" }, effects: [] }] },
  ], scenes: [], captions: { from: "none" }, overrides: {} },
});
const voicePanel = [0.383, 0.083, 0.234, 0.289];

describe("the highlight effect", () => {
  test("each mark becomes an overlay above its clip, at clip time, coloured by its role", () => {
    const plan = compile(state({ effects: [{ plugin: "highlight", params: { accent: "#8b5cf6", marks: [
      { from: 1, region: voicePanel, style: "soundwave", tag: "You asked" },
      { from: 4, to: 6.5, region: { x: 0.3, y: 0.2, w: 0.4, h: 0.3 }, style: "pulse", tag: "Result" },
      { from: 7, region: [0.4, 0.3, 0.2, 0.2], style: "frame" },
    ] } }] }), registry, { formatId: "wide" });
    const marks = plan.layers.filter(l => l.template === "highlight-mark");
    expect(marks.map(m => [m.at, m.duration, m.params.style, m.params.accent])).toEqual([
      [6, 2.6, "soundwave", HIGHLIGHT_PALETTE.input],
      [9, 2.5, "pulse", "#8b5cf6"], // the effect's accent (a chapter accent) colours results
      [12, 2.6, "frame", HIGHLIGHT_PALETTE.approval],
    ]);
    // above the clip, below the graphics track
    const media = plan.layers.findIndex(l => l.clipId === "c"), gfx = plan.layers.findIndex(l => l.clipId === "g");
    expect(plan.layers.findIndex(l => l === marks[0])).toBeGreaterThan(media);
    expect(plan.layers.findIndex(l => l === marks[0])).toBeLessThan(gfx);
    // no camera: the region is where it is in the recording, one sample
    expect(marks[0].params.track).toHaveLength(1);
    expect(marks[0].params.region.x).toBeCloseTo(0.383, 4);
    expect(marks[0].params.dim).toBe(0.4);
    // the media layer itself gets no filters from it
    expect(plan.layers[media].filters).toEqual([]);
  });

  test("a mark follows the camera: zooming in on the region moves and grows it in the frame", () => {
    const camera = [{ t: 0, zoom: 1, x: 0.5, y: 0.5 }, { t: 2, zoom: 2, x: 0.5, y: 0.23, ease: "in-out" }];
    const plan = compile(state({ camera, effects: [{ plugin: "highlight", params: { marks: [{ from: 1, to: 3, region: voicePanel, style: "pulse" }] } }] }), registry, { formatId: "wide" });
    const track = plan.layers.find(l => l.template === "highlight-mark").params.track;
    expect(track.length).toBeGreaterThan(20); // a frame per moving frame
    const end = track.at(-1);
    expect(end.t).toBeGreaterThan(0.9); // the camera lands 1 s into the mark and holds: no samples after that
    expect(end.t).toBeLessThanOrEqual(1);
    expect(end.w).toBeCloseTo(0.234 * 2, 3);
    // zoom 2 toward (0.5, 0.23): the crop's top-left is at (0.5, 0) of the doubled picture (clamped inside)
    expect(end.x).toBeCloseTo(0.383 * 2 - 0.5, 3);
    expect(end.y).toBeCloseTo(0.083 * 2 - 0, 3);
    // samples run on overlay time and grow monotonically through the zoom
    for (let i = 1; i < track.length; i++) expect(track[i].w).toBeGreaterThanOrEqual(track[i - 1].w - 1e-9);
  });

  test("box and fit: a 4:3 recording letterboxed in a half-size box", () => {
    const layer = { fit: "contain", motion: { box: { x: 0.5, y: 0.5, w: 0.5, h: 0.5 }, keyframes: [], camera: [] } };
    const r = regionInFrame({ x: 0, y: 0, w: 1, h: 1 }, layer, { format, aspect: 4 / 3, t: 0 });
    const pw = 0.5 * (4 / 3) / (16 / 9); // the picture's width share of the box
    expect(r.w).toBeCloseTo(pw, 6);
    expect(r.x).toBeCloseTo(0.5 + (0.5 - pw) / 2, 6);
    expect(r.h).toBeCloseTo(0.5, 6);
    // cover crops around the focus instead
    const cover = regionInFrame({ x: 0, y: 0, w: 1, h: 1 }, { ...layer, fit: "cover", focus: { x: 0.5, y: 0 } }, { format, aspect: 4 / 3, t: 0 });
    expect(cover.w).toBeCloseTo(0.5, 6);
    expect(cover.y).toBeCloseTo(0.5, 6);
    expect(cover.h).toBeGreaterThan(0.5);
  });

  test("the rules: one at a time, a readable length, inside the clip, a clip the mapping can follow", () => {
    const problems = effects => { try { compile(state({ effects }), registry, { formatId: "wide" }); return []; } catch (e) { if (!(e instanceof CompileError)) throw e; return e.problems; } };
    const hl = marks => [{ plugin: "highlight", params: { marks } }];
    expect(problems(hl([{ from: 1, region: voicePanel, style: "pulse" }, { from: 2, region: voicePanel, style: "lift" }])).join()).toContain("one highlight at a time");
    expect(problems(hl([{ from: 1, to: 1.3, region: voicePanel, style: "pulse" }])).join()).toContain("at least 0.8 s");
    // a mark past its clip's end is left out with a note, not a refusal (s09d c-ask 2026-12-11: the build placed a
    // highlight at 6.96 s in take time on c-ask, shortened to 6.5 s for its ramp, and the whole timeline was refused)
    expect(problems(hl([{ from: 12, region: voicePanel, style: "pulse" }]))).toEqual([]);
    const s09d = state({ effects: hl([{ from: 1, region: voicePanel, style: "pulse" }, { from: 6.96, region: voicePanel, style: "underline", tag: "You asked" }]) });
    s09d.presentation.tracks[0].clips[0].duration = 6.5;
    const past = compile(s09d, registry, { formatId: "wide" });
    expect(past.layers.filter(l => l.template === "highlight-mark")).toHaveLength(1);
    expect(past.notes.join()).toContain("highlight at 6.96 s starts after the clip ends (6.5 s); left out");
    expect(problems([...hl([{ from: 1, region: voicePanel, style: "pulse" }]), { plugin: "ken-burns", params: {} }]).join()).toContain("cannot follow ken-burns");
    // s12 c-ask (2026-12-11): the camera (zoom 1.4 centred at y 0.45) put the composer below the frame and its
    // "You asked" underline was drawn on the bottom edge, 89% outside: refused, the clip's camera is fixed instead
    const composer = [0.18, 0.80, 0.28, 0.063];
    const cam = y => ({ camera: [{ t: 0, zoom: 1.4, x: 0.6, y }] });
    const framed = y => { try { compile(state({ ...cam(y), effects: hl([{ from: 1, region: composer, style: "underline", tag: "You asked" }]) }), registry, { formatId: "wide" }); return []; } catch (e) { if (!(e instanceof CompileError)) throw e; return e.problems; } };
    expect(framed(0.45).join()).toContain("outside the frame");
    expect(framed(0.57)).toEqual([]);
    expect(() => registry.parseParams("highlight", { marks: [{ from: 1, region: voicePanel, style: "sparkle" }] })).toThrow();
    // a mark running past the clip is cut at its end
    const plan = compile(state({ effects: hl([{ from: 8.5, to: 12, region: voicePanel, style: "pulse" }]) }), registry, { formatId: "wide" });
    expect(plan.layers.find(l => l.template === "highlight-mark").duration).toBe(1.5);
  });

  test("every style has a role, and the page is self-contained, seeded and sized for 1080p reading", () => {
    for (const s of Object.values(HIGHLIGHT_STYLES)) expect(["input", "result", "approval"]).toContain(s.role);
    const params = registry.parseParams("highlight-mark", { region: voicePanel, style: "soundwave", tag: "You asked <b>", accent: "#fb7185" });
    const html = highlightPage({ params, width: 1920, height: 1080, duration: 2.6, fps: 30 });
    expect(html).toContain("You asked &lt;b&gt;");
    expect(compositionHazards(html)).toEqual([]); // seeded, no clock, no timers, nothing from the network
    expect(html).toContain("calc(30*var(--u))"); // the tag's text: 30 px at 1080p, above the 24 px floor
    expect(registry.get("highlight-mark").impl.html({ params, width: 1920, height: 1080, duration: 2.6, locale: "en", fps: 30 })).toBe(html);
  });

  test("music marks what is now playing: a result mark with its own note icon and an equaliser", () => {
    expect(HIGHLIGHT_STYLES.music.role).toBe("result");
    const params = registry.parseParams("highlight-mark", { region: voicePanel, style: "music", tag: "Focus music playing" });
    const html = highlightPage({ params, width: 1920, height: 1080, duration: 3, fps: 30 });
    expect(html).toContain("Focus music playing");
    expect(html).toContain('circle cx="17.5" cy="16"'); // the note icon, not the result check
    expect(html).toContain('"eq"');
    expect(compositionHazards(html)).toEqual([]);
    const plan = compile(state({ effects: [{ plugin: "highlight", params: { marks: [{ from: 1, to: 4, region: voicePanel, style: "music", tag: "Focus music playing" }] } }] }), registry, { formatId: "wide" });
    expect(plan.layers.find(l => l.template === "highlight-mark").params.accent).toBe(HIGHLIGHT_PALETTE.result);
  });
});

describe.skipIf(!hasFfmpeg)("the mapping matches the renderer's camera (real ffmpeg)", () => {
  let dir;
  afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });
  test("a white region of the recording lands where the track says, through a zoom", async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "studio-highlight-"));
    const W = 640, H = 360, region = { x: 0.6, y: 0.2, w: 0.15, h: 0.1 };
    const camera = [{ t: 0, zoom: 1.6, x: 0.66, y: 0.3 }];
    const out = path.join(dir, "f.raw");
    const box = `drawbox=x=${region.x * W}:y=${region.y * H}:w=${region.w * W}:h=${region.h * H}:color=white:t=fill`;
    await runProcess("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `color=c=black:s=${W}x${H}:r=30:d=0.2`,
      "-vf", [box, ...cameraFilters(camera, { cw: W, ch: H }), "format=gray"].join(","), "-frames:v", "1", "-f", "rawvideo", out]);
    const buf = await readFile(out);
    let x0 = W, y0 = H, x1 = -1, y1 = -1;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (buf[y * W + x] > 128) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
    const [s] = trackRegion(region, { fit: "contain", motion: { box: { x: 0, y: 0, w: 1, h: 1 }, keyframes: [], camera } }, { format: { width: W, height: H }, aspect: W / H, fps: 30, from: 0, duration: 0.1 });
    expect(Math.abs(x0 - s.x * W)).toBeLessThanOrEqual(2);
    expect(Math.abs(y0 - s.y * H)).toBeLessThanOrEqual(2);
    expect(Math.abs(x1 + 1 - (s.x + s.w) * W)).toBeLessThanOrEqual(2);
    expect(Math.abs(y1 + 1 - (s.y + s.h) * H)).toBeLessThanOrEqual(2);
  }, 30000);
});

describe("highlight colours (input and result always differ, and differ from the chapter accent)", () => {
  test("clash rule: near colours and same-hue saturated colours clash; distinct ones and greys against colours do not", () => {
    expect(colorsClash("#22d3ee", "#22d3ee")).toBe(true);
    expect(colorsClash("#fb7185", "#ec4899")).toBe(true); // coral and pink: 21 degrees apart
    expect(colorsClash("#fb7185", "#22d3ee")).toBe(false);
    expect(colorsClash("#f8fafc", "#34d399")).toBe(false);
    expect(colorsClash("rgb(34, 211, 238)", "#22d3ee")).toBe(true);
  });
  test("defaults stand when nothing clashes; a chapter accent equal to a role moves that role, approval stays amber", () => {
    expect(resolveHighlightPalette({})).toMatchObject({ ...HIGHLIGHT_PALETTE, changed: [] });
    const coral = resolveHighlightPalette({ chapterAccent: "#fb7185" }); // chapter 2's accent is the input colour
    expect(coral).toMatchObject({ approval: "#f59e0b", result: "#22d3ee", changed: ["input"] });
    expect(colorsClash(coral.input, "#fb7185") || colorsClash(coral.input, coral.result) || colorsClash(coral.input, coral.approval)).toBe(false);
    const cyan = resolveHighlightPalette({ chapterAccent: "#22d3ee", accent: "#22d3ee" }); // a result wish equal to the accent
    expect(cyan.changed).toEqual(["result"]);
    expect(colorsClash(cyan.result, "#22d3ee")).toBe(false);
    // deterministic
    expect(resolveHighlightPalette({ chapterAccent: "#fb7185" })).toEqual(coral);
  });
  test("the compiler colours marks through the rule; a mark's own accent that clashes is not kept", () => {
    const plan = compile(state({ effects: [{ plugin: "highlight", params: { chapterAccent: "#fb7185", marks: [
      { from: 1, region: voicePanel, style: "underline", accent: "#fb7185" },
      { from: 4, region: voicePanel, style: "lift" },
    ] } }] }), registry, { formatId: "wide" });
    const [input, result] = plan.layers.filter(l => l.template === "highlight-mark");
    expect(colorsClash(input.params.accent, "#fb7185")).toBe(false);
    expect(colorsClash(input.params.accent, result.params.accent)).toBe(false);
    expect(result.params.accent).toBe("#22d3ee");
    expect(input.highlight).toMatchObject({ role: "input", chapterAccent: "#fb7185" });
  });
  test("an approval stays warm: an amber chapter accent gives it the next warm colour, never green; a green wish is replaced", () => {
    const amber = resolveHighlightPalette({ chapterAccent: "#f59e0b" }); // chapter 3's accent is the approval colour
    expect(amber.changed).toContain("approval");
    expect(APPROVAL_FALLBACKS).toContain(amber.approval);
    expect(isWarm(amber.approval)).toBe(true);
    expect(colorsClash(amber.approval, "#f59e0b")).toBe(false);
    expect(amber.approval).not.toBe("#34d399");
    // the three roles still differ from each other and from the accent
    for (const [a, b] of [["input", "result"], ["input", "approval"], ["result", "approval"]]) expect(colorsClash(amber[a], amber[b])).toBe(false);
    for (const r of ["input", "result"]) expect(colorsClash(amber[r], "#f59e0b")).toBe(false);
    // an explicit green approval is not kept; nor is a mark's own green approval accent
    expect(isWarm(resolveHighlightPalette({ palette: { approval: "#34d399" } }).approval)).toBe(true);
    const plan = compile(state({ effects: [{ plugin: "highlight", params: { chapterAccent: "#f59e0b", marks: [{ from: 1, region: voicePanel, style: "frame", accent: "#34d399" }] } }] }), registry, { formatId: "wide" });
    const frame = plan.layers.find(l => l.template === "highlight-mark");
    expect(isWarm(frame.params.accent)).toBe(true);
    expect(colorsClash(frame.params.accent, "#f59e0b")).toBe(false);
    // warm means red to amber
    expect(["#f59e0b", "#fb923c", "#fb7185", "#ef4444"].every(isWarm)).toBe(true);
    expect(["#34d399", "#22d3ee", "#a78bfa", "#f8fafc"].some(isWarm)).toBe(false);
  });

  test("recolorHighlightLayer re-resolves an expanded layer for a region's palette or chapter accent", () => {
    const plan = compile(state({ effects: [{ plugin: "highlight", params: { marks: [{ from: 1, region: voicePanel, style: "pulse" }] } }] }), registry, { formatId: "wide" });
    const layer = plan.layers.find(l => l.template === "highlight-mark");
    expect(layer.params.accent).toBe("#22d3ee");
    recolorHighlightLayer(layer, { chapterAccent: "#22d3ee" });
    expect(colorsClash(layer.params.accent, "#22d3ee")).toBe(false);
    recolorHighlightLayer(layer, { palette: { result: "#a78bfa" } });
    expect(layer.params.accent).toBe("#a78bfa");
    const bare = { template: "highlight-mark", params: { accent: "#123456" } };
    expect(recolorHighlightLayer(bare, { chapterAccent: "#123456" }).params.accent).toBe("#123456");
  });
});

describe("Spark's arrow (style aim: an arrow from Spark toward what it points at or names)", () => {
  const spark = { region: [0.725, 0.25, 0.11, 0.2], source: { take: "a1-omnisearch", look: "orion-dark" } };
  const grid = [0.01, 0.39, 0.34, 0.5];
  const plan = (marks, extra = {}) => compile(state({ ...extra, effects: [{ plugin: "highlight", params: { spark, marks } }] }), registry, { formatId: "wide" });
  const problems = (marks, extra) => { try { plan(marks, extra); return []; } catch (e) { if (!(e instanceof CompileError)) throw e; return e.problems; } };

  test("an aim mark compiles to a result mark carrying Spark's box and its track; aim: true adds the arrow to any style", () => {
    expect(HIGHLIGHT_STYLES.aim.role).toBe("result");
    const p = plan([{ from: 1, duration: 3.5, region: grid, style: "aim" }, { from: 5, region: grid, style: "wipe", aim: true, tag: "25+ native apps" }, { from: 8, region: grid, style: "pulse" }]);
    const [a, w, plain] = p.layers.filter(l => l.template === "highlight-mark");
    expect([a.at, a.duration, a.params.aim, a.params.accent]).toEqual([6, 3.5, true, HIGHLIGHT_PALETTE.result]); // `duration` sets its length
    expect(a.params.spark.x).toBeCloseTo(0.725, 4);
    expect(a.params.sparkTrack).toHaveLength(1); // a still camera: one sample
    expect([w.params.style, w.params.aim, Boolean(w.params.spark)]).toEqual(["wipe", true, true]);
    expect([plain.params.aim, plain.params.spark]).toEqual([false, undefined]); // a mark that does not aim has no arrow
  });

  test("the page is deterministic: seeded, no clock, the same HTML twice, Spark kept lit", async () => {
    const p = plan([{ from: 1, region: grid, style: "aim" }]).layers.find(l => l.template === "highlight-mark");
    const a = highlightPage({ params: p.params, width: 1920, height: 1080, duration: 2.6, fps: 30 });
    expect(compositionHazards(a)).toEqual([]);
    expect(highlightPage({ params: p.params, width: 1920, height: 1080, duration: 2.6, fps: 30 })).toBe(a);
    expect(a).toContain('id="sparkHole"'); // Spark stays lit in the spotlight
    // the arrow draws in its own layers over the marks, so stacking never depends on the order frames were drawn in
    expect(a).toContain('<g id="marks"></g>\n<g id="trail"></g>\n<g id="arrow"></g>');
    expect(a).toContain("drawArrow(t, S, R, fade)");
  });

  test("a target the camera puts outside the frame is refused like any mark; Spark cropped out leaves the arrow out, said", () => {
    const composer = [0.18, 0.80, 0.28, 0.063];
    expect(problems([{ from: 1, region: composer, style: "aim" }], { camera: [{ t: 0, zoom: 1.4, x: 0.6, y: 0.45 }] }).join()).toContain("outside the frame");
    // zoomed on the grid at the left: Spark (right) is out of the view, the grid stays in; the mark stays, the arrow goes
    const p = plan([{ from: 1, region: [0.05, 0.4, 0.2, 0.2], style: "aim" }], { camera: [{ t: 0, zoom: 2, x: 0.2, y: 0.5 }] });
    const m = p.layers.find(l => l.template === "highlight-mark");
    expect([m.params.aim, m.params.spark]).toEqual([true, undefined]);
    expect(p.notes.join()).toContain("Spark is not in view while it shows");
    // no spark box at all (a take without a parked Spark): just the target's frame
    const bare = compile(state({ effects: [{ plugin: "highlight", params: { marks: [{ from: 1, region: grid, style: "aim" }] } }] }), registry, { formatId: "wide" });
    expect(bare.layers.find(l => l.template === "highlight-mark").params.spark).toBeUndefined();
    // the effect's spark carries where it came from; a typed box with no source is refused by the schema
    expect(() => registry.parseParams("highlight", { spark: { region: spark.region }, marks: [{ from: 1, region: grid, style: "aim" }] })).toThrow();
  });
});
