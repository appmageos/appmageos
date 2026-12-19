// Track regions (engine/Regions.js): one model for every track kind. A region turns a track off over a range or
// overrides the kind's declared parameters there; the compiler applies regions once; the render and the live mix
// read the same gain terms; per-scene music migrates into the model without changing the sound.
import { test, expect, describe, beforeAll, beforeEach, afterEach } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { compile, toVtt } from "../src/server/engine/Compiler.js";
import { createDefaultRegistry } from "../src/server/engine/plugins/builtins.js";
import { loadTemplateLibrary, LIBRARY_DIR } from "../src/server/engine/plugins/library.js";
import { RegionSchema, REGION_KINDS, kindOf, migrateRegions, resolveRegions, mergeSpans } from "../src/server/engine/Regions.js";
import { PresentationSchema } from "../src/server/engine/schemas.js";
import { bedEnvelopes } from "../src/server/services/StudioPreview.js";
import { envelopeDb } from "../src/client/preview/curves.js";
import { visibleAt } from "../src/client/preview/FrameState.js";
import { buildFfmpegArgs } from "../src/server/render/FfmpegGraph.js";
import { StudioDocument } from "../src/server/engine/StudioDocument.js";
import * as regions from "../src/server/services/StudioRegions.js";
import { bedSilences } from "../src/server/qa/checks/bed.js";

const lic = { id: "own" };
const registry = createDefaultRegistry();
beforeAll(async () => { await loadTemplateLibrary(registry, { dir: LIBRARY_DIR }); });

const state = ({ regions: rs, sceneMusic, captions = { from: "none" } } = {}) => ({
  document: { id: "d", title: "D", fps: 30, formats: [{ id: "wide", width: 640, height: 360 }], style: { locale: "en" }, outputs: [] },
  assets: { assets: [
    { id: "v", kind: "video", media: "media/v.mp4", facts: { duration: 60 }, license: lic, stale: false },
    { id: "bed", kind: "audio", media: "media/bed.m4a", facts: { duration: 120 }, license: lic, stale: false },
    { id: "bed2", kind: "audio", media: "media/bed2.m4a", facts: { duration: 120 }, license: lic, stale: false },
    { id: "vo", kind: "audio", media: "media/vo.m4a", facts: { duration: 4 }, license: lic, stale: false },
  ] },
  structure: { scenes: [] },
  presentation: {
    tracks: [
      { id: "t", kind: "video", muted: false, effects: [], clips: [
        { id: "a", asset: "asset:v", at: 0, in: 0, out: 10, effects: [] },
        { id: "b", asset: "asset:v", at: 10, in: 10, out: 20, effects: [] },
        { id: "c", asset: "asset:v", at: 20, in: 20, out: 30, effects: [] },
      ] },
      { id: "ov", kind: "composition", muted: false, effects: [], clips: [
        { id: "k1", template: "caption-karaoke", params: { text: "one two" }, at: 2, duration: 3, effects: [] },
        { id: "k2", template: "caption-karaoke", params: { text: "three four" }, at: 12, duration: 3, effects: [] },
        { id: "lt", template: "lower-third", params: { text: "Files" }, at: 11, duration: 8, effects: [] },
      ] },
      { id: "vo", kind: "audio", role: "narration", muted: false, effects: [], clips: [{ id: "n1", asset: "asset:vo", at: 22, effects: [] }] },
      { id: "music", kind: "audio", role: "music", muted: false, effects: [], clips: [{ id: "m", asset: "asset:bed", at: 0, loop: true, effects: [{ plugin: "bed", params: { sections: "none", fadeIn: 0, fadeOut: 0 } }] }] },
    ],
    captions, overrides: {},
    scenes: [{ id: "one", at: 0 }, { id: "two", start: { clip: "b" }, ...(sceneMusic ? { music: sceneMusic } : {}) }, { id: "three", start: { clip: "c" } }],
    ...(rs ? { regions: rs } : {}),
  },
});

const bedDb = (plan, id, t) => { const a = plan.audio.find(x => x.clipId === id); return envelopeDb(a.envelope ?? [], t - a.at); };

describe("the model", () => {
  test("one schema per kind: what a region may set is validated, off or set is required", () => {
    expect(Object.keys(REGION_KINDS)).toEqual(["music", "narration", "sfx", "captions", "highlights", "spark", "cursor", "overlays", "video"]);
    expect(RegionSchema.safeParse({ id: "r", kind: "captions", from: { at: 0 }, to: { at: 5 }, set: { plate: "none" } }).success).toBe(true);
    expect(RegionSchema.safeParse({ id: "r", kind: "captions", from: { at: 0 }, to: { at: 5 }, set: { level: -6 } }).success).toBe(false);
    expect(RegionSchema.safeParse({ id: "r", kind: "music", from: { at: 0 }, to: { at: 5 } }).success).toBe(false);
    expect(RegionSchema.safeParse({ id: "r", kind: "music", track: "music", from: { at: 0 }, to: { at: 5 }, off: true }).success).toBe(false);
    expect(RegionSchema.safeParse({ id: "r", kind: "cursor", from: { scene: "two" }, to: { clip: "c", edge: "start" }, off: true }).success).toBe(true);
    expect(PresentationSchema.safeParse(state({ regions: [{ id: "r", kind: "music", from: { at: 0 }, to: { at: 5 }, set: { loud: 1 } }] }).presentation).success).toBe(false);
  });

  test("bounds resolve on the compiled timeline: seconds, a scene (its end as `to`), a clip edge plus offset", () => {
    const plan = compile(state(), registry);
    const problems = [];
    const r = resolveRegions([
      { id: "s", kind: "video", from: { scene: "two" }, to: { scene: "two" }, off: true },
      { id: "c", kind: "video", from: { clip: "b", offset: 1 }, to: { clip: "c", edge: "start", offset: 2 }, off: true },
      { id: "bad", kind: "video", from: { scene: "nope" }, to: { at: 3 }, off: true },
    ], plan, problems);
    expect(r.map(x => [x.id, x.s, x.e])).toEqual([["s", 10, 20], ["c", 11, 22]]);
    expect(problems).toEqual(["region bad: unknown scene nope"]);
  });

  test("kinds of compiled items", () => {
    expect(kindOf({ role: "narration" })).toBe("narration");
    expect(kindOf({ role: "music" })).toBe("music");
    expect(kindOf({ role: "sfx" })).toBe("sfx");
    expect(kindOf({ type: "media", trackId: "video" })).toBe("video");
    expect(kindOf({ type: "overlay", trackId: "captions", template: "caption-karaoke" })).toBe("captions");
    expect(kindOf({ type: "overlay", trackId: "video", template: "highlight-mark" })).toBe("highlights");
    expect(kindOf({ type: "overlay", trackId: "cursor", composition: "media/x" })).toBe("cursor");
    expect(kindOf({ type: "overlay", trackId: "gfx", template: "lower-third" })).toBe("overlays");
    expect(mergeSpans([[5, 8], [1, 2], [7, 9]])).toEqual([[1, 2], [5, 9]]);
  });
});

describe("visual regions", () => {
  test("off: the layer is hidden there in the render (enable gate) and the preview, its own time untouched", () => {
    const plan = compile(state({ regions: [{ id: "no-titles", kind: "overlays", from: { at: 13 }, to: { at: 16 }, off: true }] }), registry);
    const lt = plan.layers.find(l => l.clipId === "lt");
    expect(lt.off).toEqual([[13, 16]]);
    expect(lt.at).toBe(11);
    expect([12, 13.5, 16.2].map(t => visibleAt(lt, t))).toEqual([true, false, true]);
    expect(plan.layers.find(l => l.clipId === "k2").off).toBeUndefined(); // captions are their own kind
    const args = buildFfmpegArgs(plan, { mediaPath: m => `/m/${m}`, overlayPath: l => `/o/${l.clipId}.mov`, out: "/x.mp4" });
    expect(args.join(" ")).toContain("(1-gte(t,13)*lt(t,16))");
    expect(plan.regions).toEqual([{ id: "no-titles", kind: "overlays", start: 13, end: 16, off: true }]);
  });

  test("captions: the plate defaults to none and a region sets it for a stretch; off removes cues from the sidecars too", () => {
    const base = compile(state(), registry);
    expect(base.layers.find(l => l.clipId === "k1").params.plate).toBe("none");
    const plan = compile(state({ regions: [{ id: "solid", kind: "captions", from: { scene: "two" }, to: { scene: "two" }, set: { plate: "solid", position: "upper-third" } }] }), registry);
    expect(plan.layers.find(l => l.clipId === "k1").params.plate).toBe("none");
    expect(plan.layers.find(l => l.clipId === "k2").params).toMatchObject({ plate: "solid", position: "upper-third" });
    expect(plan.layers.find(l => l.clipId === "lt").params.plate).toBeUndefined(); // only templates that declare it
  });
});

describe("sound regions: the render and the live mix read the same terms", () => {
  test("a music level region ducks the bed; the live mix envelope is the render's", () => {
    const plan = compile(state({ regions: [{ id: "quiet", kind: "music", from: { at: 5 }, to: { at: 8 }, set: { level: -18, fade: 0.5 } }] }), registry);
    expect(bedDb(plan, "m", 2)).toBeCloseTo(0, 3);
    expect(bedDb(plan, "m", 6.5)).toBeCloseTo(-18, 3);
    expect(bedEnvelopes(plan).m).toBe(plan.audio.find(a => a.clipId === "m").envelope);
    expect(plan.audio.find(a => a.clipId === "m").filters.some(f => f.startsWith("volume="))).toBe(true);
  });

  test("the live mix uses the bed's own params (duck depth), not the defaults", () => {
    const s = state();
    s.presentation.tracks[3].clips[0].effects[0].params.duckDb = 3;
    const plan = compile(s, registry);
    const env = bedEnvelopes(plan).m;
    expect(env.find(t => t.kind === "duck").db).toBe(-3);
  });

  test("narration off over a range; music duck depth set by a region", () => {
    const plan = compile(state({ regions: [
      { id: "mute-vo", kind: "narration", from: { at: 23 }, to: { at: 24 }, off: true },
      { id: "deep", kind: "music", from: { at: 20 }, to: { at: 30 }, set: { duck: 20 } },
    ] }), registry);
    const vo = plan.audio.find(a => a.clipId === "n1");
    expect(envelopeDb(vo.envelope, 23.5 - vo.at)).toBeCloseTo(-60, 3);
    expect(envelopeDb(vo.envelope, 22.2 - vo.at)).toBeGreaterThan(-1);
    expect(bedEnvelopes(plan).n1).toBe(vo.envelope);
    expect(plan.audio.find(a => a.clipId === "m").envelope.find(t => t.kind === "duck").db).toBe(-20);
  });

  test("music asset: the bed is silent there and the region's asset plays as a bed", () => {
    const plan = compile(state({ regions: [{ id: "swap", kind: "music", from: { at: 10 }, to: { at: 20 }, set: { asset: "asset:bed2" } }] }), registry);
    expect(bedDb(plan, "m", 15)).toBeCloseTo(-60, 3);
    const other = plan.audio.find(a => a.clipId === "region-swap");
    expect(other).toMatchObject({ media: "media/bed2.m4a", at: 10, duration: 10, role: "music" });
  });
});

describe("migration: per-scene music is a music region", () => {
  test("old and migrated documents compile to the same sound", () => {
    for (const music of ["mute", "duck", { db: -20, fade: 1 }]) {
      const old = state({ sceneMusic: music });
      const { state: migrated, moved } = migrateRegions(old);
      expect(moved).toBe(1);
      expect(migrated.presentation.scenes.some(s => s.music)).toBe(false);
      expect(migrated.presentation.regions[0]).toMatchObject({ kind: "music", from: { scene: "two" }, to: { scene: "two" } });
      expect(PresentationSchema.safeParse(migrated.presentation).success).toBe(true);
      const a = compile(old, registry), b = compile(migrated, registry);
      expect(b.audio.find(x => x.clipId === "m").filters).toEqual(a.audio.find(x => x.clipId === "m").filters);
      expect(migrateRegions(migrated).moved).toBe(0);
    }
  });

  test("the bed QA check reads music regions: a scene turned down is checked, a deliberate off region is not a finding", () => {
    const old = compile(state({ sceneMusic: "mute" }), registry);
    const migrated = compile(migrateRegions(state({ sceneMusic: "mute" })).state, registry);
    expect(bedSilences(old).map(s => [s.from, s.to])).toEqual([[10, 20]]);
    expect(bedSilences(migrated).map(s => [s.from, s.to])).toEqual([[10, 20]]);
    const off = compile(state({ regions: [{ id: "quiet-please", kind: "music", from: { at: 10 }, to: { at: 20 }, off: true }] }), registry);
    expect(bedSilences(off)).toEqual([]);
  });
});

test("WebVTT sidecar", () => {
  expect(toVtt([{ start: 1.5, end: 3, text: "Hello" }, { start: 3661.25, end: 3662, text: "Later" }]))
    .toBe("WEBVTT\n\n1\n00:00:01.500 --> 00:00:03.000\nHello\n\n2\n01:01:01.250 --> 01:01:02.000\nLater\n");
});

describe("commands: one set for every kind", () => {
  let dir, doc, service;
  class StudioError extends Error { constructor(code, message) { super(message); this.code = code; } }
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "studio-regions-"));
    doc = await StudioDocument.create(path.join(dir, "r.amstudio"), { title: "R" }, { registry });
    await doc.patch([{ op: "add", path: "/presentation/tracks/-", value: { id: "ov", kind: "composition", clips: [{ id: "t1", template: "lower-third", params: { text: "Hi" }, at: 0, duration: 10 }] } }], { registry });
    service = { registry, open: async () => doc };
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  test("add, list, change, remove; bad input is refused", async () => {
    const add = await regions.regionAdd(service, StudioError, { project: "r", region: { id: "gap", kind: "overlays", from: { at: 2 }, to: { at: 4 }, off: true } });
    const f = Object.keys(add.formats)[0];
    expect(add.formats[f].regions).toEqual([{ id: "gap", kind: "overlays", start: 2, end: 4, off: true }]);
    await expect(regions.regionAdd(service, StudioError, { project: "r", region: { id: "gap", kind: "overlays", from: { at: 2 }, to: { at: 4 }, off: true } })).rejects.toThrow(/exists/);
    await expect(regions.regionAdd(service, StudioError, { project: "r", region: { id: "x", kind: "captions", from: { at: 2 }, to: { at: 4 }, set: { plate: "glass" } } })).rejects.toThrow(/captions regions can set plate, position/);
    const ch = await regions.regionChange(service, StudioError, { project: "r", id: "gap", change: { to: { at: 6 } } });
    expect(ch.formats[f].regions[0].end).toBe(6);
    const list = await regions.regionList(service, StudioError, { project: "r" });
    expect(list.regions.map(r => r.id)).toEqual(["gap"]);
    expect(list.kinds.find(k => k.kind === "music").set).toEqual(["level", "duck", "fade", "asset"]);
    const rm1 = await regions.regionRemove(service, StudioError, { project: "r", id: "gap" });
    expect(rm1.regions).toEqual([]);
    await expect(regions.regionRemove(service, StudioError, { project: "r", id: "gap" })).rejects.toThrow(/no region/);
  });

  test("the captions switch: from none, burn-in off", async () => {
    const r = await regions.captionsSet(service, StudioError, { project: "r", from: "none", burnIn: false });
    expect(r.captions).toMatchObject({ from: "none", burnIn: false });
    expect((await doc.state(registry)).presentation.captions).toMatchObject({ from: "none", burnIn: false });
  });
});

test("the timeline draws each region as a band on its kind's lane", async () => {
  const { buildTimeline } = await import("../src/client/timeline/TimelineModel.js");
  const plan = compile(state({ regions: [
    { id: "quiet", kind: "music", from: { at: 5 }, to: { at: 8 }, set: { level: -18 } },
    { id: "no-cc", kind: "captions", from: { scene: "two" }, to: { scene: "two" }, off: true },
  ] }), registry);
  const tl = buildTimeline({ plan });
  expect(tl.regions.map(r => [r.id, r.lane, r.start, r.end, r.label])).toEqual([["quiet", "music", 5, 8, "level -18"], ["no-cc", "captions", 10, 20, "off"]]);
  expect(tl.lanes.find(l => l.id === "captions").regions.map(r => r.id)).toEqual(["no-cc"]);
});

test("a highlights region recolours its marks through the palette rule (Highlights.recolorHighlightLayer)", async () => {
  const { applyRegions } = await import("../src/server/engine/Regions.js");
  const mark = (id, at) => ({ clipId: `v~highlight-${id}`, trackId: "video", type: "overlay", template: "highlight-mark", at, duration: 2, params: { accent: "#22d3ee" },
    highlight: { role: "result", markAccent: null, effectAccent: null, palette: {}, chapterAccent: null } });
  const plan = { duration: 30, scenes: [{ id: "one", start: 0 }], layers: [mark(1, 2), mark(2, 12)], audio: [] };
  applyRegions(plan, { presentation: { tracks: [], regions: [{ id: "green", kind: "highlights", from: { at: 10 }, to: { at: 20 }, set: { palette: { result: "#34d399" } } }] } }, registry);
  expect(plan.layers[0].params.accent).toBe("#22d3ee");
  expect(plan.layers[1].params.accent).toBe("#34d399");
  expect(plan.layers[1].highlight.colors.result).toBe("#34d399");
  expect(plan.layers[1].params.palette).toBeUndefined(); // the palette is not a template param
});
