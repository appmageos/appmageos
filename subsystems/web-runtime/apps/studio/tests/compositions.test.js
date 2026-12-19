// Agent-written HTML compositions: wrapping, hazard checks, compile and cache keys.
// (Pixels are checked by rendering in the dev VM: WebKitGTK is not on the build host.)
import { describe, test, expect } from "bun:test";
import { wrapComposition, compositionHazards } from "../src/server/engine/compositions/runtime.js";
import { compile, CompileError } from "../src/server/engine/Compiler.js";
import { OfflineRenderer } from "../src/server/render/OfflineRenderer.js";
import { createDefaultRegistry } from "../src/server/engine/plugins/builtins.js";
import { StudioDocument } from "../src/server/engine/StudioDocument.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const frame = { width: 1920, height: 1080, fps: 30, duration: 4, params: { title: "Hi" }, assets: { logo: "../media/sha256-a.svg" } };

describe("wrapComposition", () => {
  test("a full document gets the Studio head first in <head>, before page scripts", () => {
    const page = wrapComposition(`<!doctype html><html><head><script>window.mine = window.__studio;</script></head><body></body></html>`, frame);
    const runtimeAt = page.indexOf("window.__studio = studio"), mineAt = page.indexOf("window.mine");
    expect(runtimeAt).toBeGreaterThan(0);
    expect(runtimeAt).toBeLessThan(mineAt);
    expect(page).toContain(`"title":"Hi"`);
    expect(page).toContain(`"logo":"../media/sha256-a.svg"`);
    expect(page).toContain(`"duration":4`);
  });
  test("a fragment becomes a transparent page with params, frame and assets", () => {
    const page = wrapComposition(`<div id=x>frag</div>`, frame);
    expect(page).toContain("<div id=x>frag</div>");
    expect(page).toContain("background: transparent");
    expect(page.indexOf("__STUDIO_FRAME__")).toBeLessThan(page.indexOf("window.__studio = studio"));
    expect(page).toContain("__STUDIO_ASSETS__");
  });
  test("params cannot close the script tag", () => {
    const page = wrapComposition(`<html><head></head></html>`, { ...frame, params: { t: "</script><b>" } });
    expect(page).not.toContain("</script><b>");
  });
});

describe("compositionHazards", () => {
  test("flags randomness, clocks, timers and network loads; allows the studio helpers", () => {
    expect(compositionHazards("const r = Math.random();")[0]).toMatch(/studio\.random/);
    expect(compositionHazards("const n = Date.now();")[0]).toMatch(/clock/);
    expect(compositionHazards("setTimeout(go, 10)")[0]).toMatch(/timers/);
    expect(compositionHazards(`<img src="https://x/y.png">`)[0]).toMatch(/network/);
    expect(compositionHazards("const rnd = studio.random(7); studio.onSeek(t => draw(t));")).toEqual([]);
  });
});

describe("composition clips", () => {
  const registry = createDefaultRegistry();
  const state = (clip, src = "media/sha256-c.html") => ({
    document: { id: "d", title: "D", fps: 30, formats: [{ id: "wide", width: 1920, height: 1080 }], style: { locale: "en" }, outputs: [] },
    assets: { assets: [{ id: "intro", kind: "composition", media: src, sha256: "c" }, { id: "logo", kind: "data", media: "media/sha256-a.svg", sha256: "a" }] },
    structure: { scenes: [] },
    presentation: { tracks: [{ id: "g", kind: "composition", muted: false, effects: [], clips: [{ id: "c", asset: "asset:intro", at: 1, effects: [], params: { title: "Hello" }, ...clip }] }],
      captions: { from: "none", template: "captions", burnIn: true }, overrides: {} },
  });
  test("compile to an overlay layer with params; a duration is required", () => {
    const plan = compile(state({ duration: 3 }), registry);
    expect(plan.layers[0]).toMatchObject({ type: "overlay", composition: "media/sha256-c.html", assetId: "intro", params: { title: "Hello" }, at: 1, duration: 3 });
    expect(() => compile(state({}), registry)).toThrow(CompileError);
  });
  test("per-format params override a composition clip's params", () => {
    const s = state({ duration: 3 });
    s.document.formats.push({ id: "tall", width: 1080, height: 1920 });
    s.presentation.overrides = { tall: { clips: { c: { params: { title: "Tall" } } } } };
    expect(compile(s, registry, { formatId: "wide" }).layers[0].params.title).toBe("Hello");
    expect(compile(s, registry, { formatId: "tall" }).layers[0].params.title).toBe("Tall");
  });

  test("the page sees asset URLs; editing the page changes overlay and render keys", () => {
    const r = new OfflineRenderer({ registry });
    const a = r.prepare(state({ duration: 3 }), { sources: { "media/sha256-c.html": "<h1>v1</h1>" } });
    expect(a.overlays[0].html).toContain(`"logo":"../media/sha256-a.svg"`);
    const b = r.prepare(state({ duration: 3 }), { sources: { "media/sha256-c.html": "<h1>v2</h1>" } });
    expect(b.overlays[0].key).not.toBe(a.overlays[0].key);
    expect(b.key).not.toBe(a.key);
    expect(() => r.prepare(state({ duration: 3 }))).toThrow(/not loaded/);
  });
});

describe("document validation", () => {
  test("a composition track accepts an HTML composition asset, not other media", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "studio-comp-"));
    try {
      const registry = createDefaultRegistry();
      const doc = await StudioDocument.create(path.join(dir, "c.amstudio"), { title: "C" }, { registry });
      await writeFile(path.join(dir, "intro.html"), "<h1>hi</h1>");
      await writeFile(path.join(dir, "logo.svg"), "<svg/>");
      await doc.importMedia(path.join(dir, "intro.html"), { id: "intro", kind: "composition", license: { id: "own" }, registry });
      await doc.importMedia(path.join(dir, "logo.svg"), { id: "logo", kind: "data", license: { id: "own" }, registry });
      const track = clip => [{ op: "replace", path: "/presentation/tracks", value: [{ id: "g", kind: "composition", clips: [{ id: "c", at: 0, duration: 2, ...clip }] }] }];
      await doc.patch(track({ asset: "asset:intro" }), { registry });
      await expect(doc.patch(track({ asset: "asset:logo" }), { registry })).rejects.toThrow(/invalid/);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
