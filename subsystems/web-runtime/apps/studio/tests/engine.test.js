import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtemp, rm, writeFile, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { applyPatch, JsonPatchError } from "../src/server/engine/jsonPatch.js";
import { DerivationGraph } from "../src/server/engine/DerivationGraph.js";
import { createDefaultRegistry } from "../src/server/engine/plugins/builtins.js";
import { StudioDocument, StudioDocumentError } from "../src/server/engine/StudioDocument.js";
import { compile, makeCues, toSrt, CompileError } from "../src/server/engine/Compiler.js";

const lic = { id: "own" };

describe("jsonPatch", () => {
  test("add/replace/remove/move/copy/test", () => {
    const doc = { a: [1, 2], b: { c: 1 } };
    const out = applyPatch(doc, [
      { op: "add", path: "/a/-", value: 3 },
      { op: "replace", path: "/b/c", value: 2 },
      { op: "copy", from: "/b", path: "/d" },
      { op: "move", from: "/a/0", path: "/a/2" },
      { op: "remove", path: "/b" },
      { op: "test", path: "/d/c", value: 2 },
    ]);
    expect(out).toEqual({ a: [2, 3, 1], d: { c: 2 } });
    expect(doc).toEqual({ a: [1, 2], b: { c: 1 } });
  });
  test("is all-or-nothing and reports the failing op", () => {
    expect(() => applyPatch({ a: 1 }, [{ op: "replace", path: "/a", value: 2 }, { op: "remove", path: "/zz" }])).toThrow(JsonPatchError);
    expect(() => applyPatch({ a: 1 }, [{ op: "test", path: "/a", value: 2 }])).toThrow(/test failed/);
    expect(() => applyPatch({ a: {} }, [{ op: "move", from: "/a", path: "/a/b" }])).toThrow(/own child/);
  });
  test("escaped pointers", () => {
    expect(applyPatch({ "x/y": { "~": 1 } }, [{ op: "replace", path: "/x~1y/~0", value: 5 }])).toEqual({ "x/y": { "~": 5 } });
  });
});

describe("DerivationGraph", () => {
  const assets = [
    { id: "rec", kind: "video", license: lic },
    { id: "script", kind: "text", license: lic },
    { id: "vo", kind: "audio", license: lic, derivation: { generator: "ai.tts", dependsOn: ["script"], inputs: {} } },
    { id: "align", kind: "data", license: lic, derivation: { generator: "ai.alignment", dependsOn: ["vo"], inputs: {} } },
  ];
  test("dependants, staleness, rebuild order and provenance", () => {
    const g = new DerivationGraph(assets);
    expect(g.validate()).toEqual([]);
    expect(g.dependantsOf("script")).toEqual(["vo", "align"]);
    expect(g.staleAfter(["rec"])).toEqual([]);
    expect(g.rebuildOrder(["align", "vo"])).toEqual(["vo", "align"]);
    const why = g.whyExists("align");
    expect(why.generator).toBe("ai.alignment");
    expect(why.from[0].from[0]).toMatchObject({ id: "script", origin: "source" });
  });
  test("detects unknown deps and cycles", () => {
    const g = new DerivationGraph([
      { id: "a", kind: "data", license: lic, derivation: { generator: "x", dependsOn: ["b"], inputs: {} } },
      { id: "b", kind: "data", license: lic, derivation: { generator: "x", dependsOn: ["a", "zz"], inputs: {} } },
    ]);
    const p = g.validate();
    expect(p.some(x => x.includes("unknown asset zz"))).toBe(true);
    expect(p.some(x => x.includes("cycle"))).toBe(true);
  });
});

describe("PluginRegistry", () => {
  test("built-ins are listed, described and validated", () => {
    const r = createDefaultRegistry();
    const kinds = new Set(r.list().map(p => p.kind));
    for (const k of ["template", "effect", "transition", "audio", "exporter"]) expect(kinds.has(k)).toBe(true);
    const d = r.describe("title-card");
    expect(d.parameters.required).toContain("title");
    expect(d.parameters.properties.background.default).toBe("brand");
    expect(() => r.parseParams("title-card", {})).toThrow();
    expect(r.parseParams("fade", {})).toEqual({ in: 0.4, out: 0.4 });
    expect(() => r.register({ id: "fade", kind: "effect", title: "x", description: "y" })).toThrow(/already/);
  });
  test("templates produce seekable, escaped, direction-aware pages", () => {
    const r = createDefaultRegistry();
    const html = r.get("lower-third").impl.html({ params: { text: "<b>Hi</b>" }, width: 1920, height: 1080, duration: 3, locale: "ar" });
    expect(html).toContain('dir="rtl"');
    expect(html).toContain("&lt;b&gt;Hi&lt;/b&gt;");
    expect(html).toContain("window.__seek");
  });
});

describe("StudioDocument", () => {
  let dir, registry;
  beforeEach(async () => { dir = await mkdtemp(path.join(os.tmpdir(), "studio-")); registry = createDefaultRegistry(); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  test("create, patch with validation, revision guard, history and undo", async () => {
    const d = await StudioDocument.create(path.join(dir, "demo.amstudio"), { title: "Demo" }, { actor: "test", registry });
    await expect(StudioDocument.create(d.dir, { title: "Again" }, { registry })).rejects.toThrow(/already exists/);
    const s0 = await d.state(registry);
    expect(s0.document.id).toBe("demo");
    expect(s0.errors).toEqual([]);

    const r1 = await d.patch([{ op: "add", path: "/presentation/tracks/-", value: { id: "ov", kind: "composition", clips: [{ id: "t1", template: "title-card", params: { title: "Hello" }, at: 0 }] } }],
      { actor: "test", registry, ifRevision: s0.revision });
    expect(r1.revision).not.toBe(s0.revision);

    await expect(d.patch([{ op: "add", path: "/presentation/tracks/0/clips/-", value: { id: "t2", template: "nope", at: 1 } }], { registry }))
      .rejects.toMatchObject({ problems: [expect.stringContaining("unknown template nope")] });
    await expect(d.patch([{ op: "add", path: "/presentation/tracks/0/clips/0/effects/-", value: { plugin: "fade", params: { in: 99 } } }], { registry }))
      .rejects.toThrow(StudioDocumentError);
    await expect(d.patch([{ op: "remove", path: "/document/title" }], { registry, ifRevision: s0.revision })).rejects.toMatchObject({ code: "CONFLICT" });

    const h = await d.history();
    expect(h.map(e => e.action)).toEqual(["create", "patch"]);
    await d.undo({ actor: "test" });
    expect((await d.state()).presentation.tracks).toEqual([]);
    await d.undo({ actor: "test" }).catch(e => expect(e.code).toBe("NOTHING_TO_UNDO"));
  });

  // showcase s09d 2026-12-11: "asset": "photo-1" was accepted and broke the next compile; "after": "c-title" refused the patch
  test("a patch reads a bare asset id as asset:<id> and a clip id in after as {clip}; an unknown bare ref is refused", async () => {
    const d = await StudioDocument.create(path.join(dir, "w.amstudio"), { title: "W" }, { registry });
    const src = path.join(dir, "p.jpg");
    await writeFile(src, "jpeg");
    await d.importMedia(src, { id: "photo-1", kind: "image", license: lic, registry });
    const r = await d.patch([{ op: "add", path: "/presentation/tracks/-", value: { id: "main", kind: "video", clips: [
      { id: "c1", asset: "photo-1", duration: 3 }, { id: "c2", asset: "asset:photo-1", after: "c1", duration: 3 },
    ] } }], { registry });
    expect(r.warnings.join("\n")).toMatch(/asset photo-1 read as asset:photo-1/);
    const clips = (await d.state(registry)).presentation.tracks[0].clips;
    expect(clips[0].asset).toBe("asset:photo-1");
    expect(clips[1].after).toEqual({ clip: "c1", gap: 0 });
    await expect(d.patch([{ op: "add", path: "/presentation/tracks/0/clips/-", value: { id: "c3", asset: "photo-9", duration: 3 } }], { registry }))
      .rejects.toMatchObject({ problems: [expect.stringMatching(/asset "photo-9" is not a reference: write asset:<id>/)] });
  });

  test("importMedia is content-addressed and changing an input marks dependants stale", async () => {
    const d = await StudioDocument.create(path.join(dir, "m.amstudio"), { title: "M" }, { registry });
    const src = path.join(dir, "vo.txt");
    await writeFile(src, "hello");
    const a = await d.importMedia(src, { id: "script", kind: "text", license: lic, registry });
    expect(a.media).toMatch(/^media\/sha256-[0-9a-f]{64}\.txt$/);
    await d.importMedia(src, { id: "script", kind: "text", license: lic, registry });
    expect((await readdir(path.join(d.dir, "media"))).length).toBe(1);

    await d.patch([{ op: "add", path: "/assets/assets/-", value: { id: "vo", kind: "audio", license: lic, derivation: { generator: "ai.tts", dependsOn: ["script"], inputs: { voice: "a" } } } }], { registry });
    await writeFile(src, "hello again");
    await d.importMedia(src, { id: "script", kind: "text", license: lic, registry });
    const st = await d.state();
    expect(st.assets.assets.find(x => x.id === "vo").stale).toBe(true);
    expect(() => d.resolveMedia("../../etc/passwd")).toThrow(/escapes/);
  });
});

describe("Compiler", () => {
  const registry = createDefaultRegistry();
  const base = () => ({
    document: { id: "d", title: "D", fps: 30, formats: [{ id: "wide", width: 1920, height: 1080 }, { id: "vertical", width: 1080, height: 1920 }], style: { locale: "en" }, outputs: [] },
    assets: { assets: [
      { id: "rec", kind: "video", media: "media/r.mkv", facts: { duration: 10, hasAudio: true }, license: lic },
      { id: "vo", kind: "audio", media: "media/vo.wav", facts: { duration: 4, words: [{ w: "Hello", s: 0, e: 0.5 }, { w: "world.", s: 0.6, e: 1.2 }, { w: "Next", s: 1.5, e: 2 }] }, license: lic },
      { id: "music", kind: "audio", media: "media/m.ogg", facts: { duration: 60 }, license: { id: "CC0" } },
    ] },
    structure: { scenes: [{ id: "s1", beats: [{ id: "b1", narration: "Hello world. Next", claims: [], markers: [] }] }] },
    presentation: { tracks: [
      { id: "v", kind: "video", clips: [{ id: "c1", asset: "asset:rec", at: 0, in: 2, out: 8, effects: [{ plugin: "fade", params: {} }] }], effects: [] },
      { id: "ov", kind: "composition", clips: [{ id: "t", template: "lower-third", params: { text: "Files" }, at: 1, duration: 2, effects: [] }], effects: [] },
      { id: "n", kind: "audio", role: "narration", clips: [{ id: "n1", asset: "asset:vo", at: 0.5, beat: "b1", effects: [] }], effects: [] },
      { id: "m", kind: "audio", role: "music", clips: [{ id: "m1", asset: "asset:music", at: 0, loop: true, effects: [{ plugin: "duck", params: {} }] }], effects: [] },
    ], captions: { from: "narration", template: "captions", burnIn: true }, overrides: {} },
  });

  test("produces a deterministic plan with layers, audio, ducking and word captions", () => {
    const plan = compile(base(), registry);
    expect(plan.duration).toBe(6);
    expect(plan.layers[0]).toMatchObject({ type: "media", in: 2, duration: 6, hasAudio: true });
    expect(plan.layers[0].filters[1]).toContain("st=5.600");
    expect(plan.audio.find(a => a.role === "music")).toMatchObject({ duration: 6, duck: { ratio: 8 } });
    expect(plan.cues.map(c => c.text)).toEqual(["Hello world.", "Next"]);
    expect(plan.cues[0]).toMatchObject({ start: 0.5, end: 1.7 });
    expect(plan.layers.filter(l => l.trackId === "captions")).toHaveLength(2);
    expect(JSON.stringify(compile(base(), registry))).toBe(JSON.stringify(plan));
    expect(compile(base(), registry, { formatId: "vertical" }).format).toEqual({ id: "vertical", width: 1080, height: 1920 });
  });

  test("fit and focus resolve per format: clip override > clip > format default > contain", () => {
    const s = base();
    s.presentation.overrides = { vertical: { fit: "blur", clips: { c1: { fit: "cover", focus: { x: 0.2, y: 0.5 } } } } };
    const wide = compile(s, registry, { formatId: "wide" }).layers.find(l => l.clipId === "c1");
    expect(wide).toMatchObject({ fit: "contain", focus: { x: 0.5, y: 0.5 } });
    const vertical = compile(s, registry, { formatId: "vertical" }).layers.find(l => l.clipId === "c1");
    expect(vertical).toMatchObject({ fit: "cover", focus: { x: 0.2, y: 0.5 } });
    s.presentation.overrides.vertical.clips = {};
    expect(compile(s, registry, { formatId: "vertical" }).layers.find(l => l.clipId === "c1").fit).toBe("blur");
  });

  test("captions typed by hand are in the caption files, once each and in order", () => {
    const typed = (regions = []) => {
      const s = base();
      s.presentation.captions = { from: "none" };
      s.presentation.regions = regions;
      s.presentation.tracks = [s.presentation.tracks[0], { id: "words", kind: "composition", effects: [], clips: [
        { id: "b", template: "captions", params: { text: "And\n\nback" }, at: 4, duration: 1.5, effects: [] },
        { id: "a", template: "captions", params: { text: "To the sea" }, at: 1, duration: 2, effects: [] },
        { id: "x", template: "title-card", params: { title: "OUR TRIP" }, at: 0, duration: 1, effects: [] },
      ] }];
      return compile(s, registry);
    };
    expect(toSrt(typed().cues)).toBe("1\n00:00:01,000 --> 00:00:03,000\nTo the sea\n\n2\n00:00:04,000 --> 00:00:05,500\nAnd back\n");
    expect(typed().layers.filter(l => l.trackId === "captions")).toEqual([]); // drawn once, by its own clip
    const hidden = [{ id: "r1", kind: "overlays", from: { at: 3.5 }, to: { at: 6 }, off: true }];
    expect(typed(hidden).cues.map(c => c.text)).toEqual(["To the sea"]);
  });

  test("refuses stale assets, unknown durations and empty timelines", () => {
    const s = base(); s.assets.assets[0].stale = true;
    expect(() => compile(s, registry)).toThrow(/stale/);
    const u = base(); delete u.assets.assets[1].facts.duration; u.presentation.tracks = [u.presentation.tracks[2]];
    expect(() => compile(u, registry)).toThrow(CompileError);
    const e = base(); e.presentation.tracks = [];
    expect(() => compile(e, registry)).toThrow(/empty/);
  });

  test("cues without word timings split on length/punctuation; SRT output", () => {
    const cues = makeCues("This is a sentence. And here is another longer one that keeps going on and on.", 1, 6);
    expect(cues[0].text).toBe("This is a sentence.");
    expect(cues.at(-1).end).toBeCloseTo(7, 2);
    expect(toSrt([{ start: 1.5, end: 3661.25, text: "Hi" }])).toBe("1\n00:00:01,500 --> 01:01:01,250\nHi\n");
  });
});
