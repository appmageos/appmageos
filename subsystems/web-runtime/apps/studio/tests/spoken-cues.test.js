// The narrator-context rule: a template list item with a `cue` arrives as the narration says that phrase.
import { describe, test, expect, beforeAll } from "bun:test";
import { loadTemplateLibrary } from "../src/server/engine/plugins/library.js";
import { createDefaultRegistry } from "../src/server/engine/plugins/builtins.js";
import { compile } from "../src/server/engine/Compiler.js";

const lic = { id: "CC0-1.0" };
let registry;
beforeAll(async () => { registry = createDefaultRegistry(); await loadTemplateLibrary(registry); });

const words = "Apps are kept apart, store apps are signed, and a malware scanner is built in.".split(" ")
  .map((w, i) => ({ w, s: 0.3 + i * 0.35, e: 0.3 + i * 0.35 + 0.3 }));
const doc = (items, caption) => ({
  document: { id: "d", title: "D", fps: 30, formats: [{ id: "wide", width: 1920, height: 1080 }], style: { locale: "en" }, outputs: [] },
  assets: { assets: [{ id: "vo", kind: "audio", media: "media/vo.wav", facts: { duration: 6, text: words.map(w => w.w).join(" "), words }, license: lic }] },
  structure: { scenes: [] },
  presentation: { tracks: [
    { id: "gfx", kind: "composition", clips: [{ id: "reel", template: "feature-reel", params: { heading: "Safe", items }, at: 2, duration: 9, effects: [] }], effects: [] },
    { id: "n", kind: "audio", role: "narration", clips: [{ id: "n1", asset: "asset:vo", at: 2.5, effects: [], ...(caption === false ? { caption } : {}) }], effects: [] },
  ], captions: { from: "all", template: "captions", burnIn: true }, overrides: {} },
});

describe("spoken cues", () => {
  test("cued items arrive as their phrase is said; their clicks follow", () => {
    const plan = compile(doc([
      { title: "Apps kept apart", icon: "shield", cue: "kept apart" },
      { title: "Signed", icon: "seal", cue: "signed" },
      { title: "Scanner", icon: "scan", cue: "malware scanner" },
    ]), registry);
    const reel = plan.layers.find(l => l.clipId === "reel");
    // "kept" is word 2 (0.3 + 0.7 = 1.0 s into the narration, which starts 0.5 s into the reel), less 0.15 s
    expect(reel.params.items.map(i => i.at)).toEqual([1.35, 3.1, 4.15]);
    expect(reel.cues.map(c => c.t)).toEqual([1.35, 3.1, 4.15]);
  });

  test("works with the caption off, and an unspoken cue keeps the even timing", () => {
    const plan = compile(doc([{ title: "A", cue: "kept apart" }, { title: "B", cue: "never said" }], false), registry);
    const items = plan.layers.find(l => l.clipId === "reel").params.items;
    expect(items[0].at).toBe(1.35);
    expect(items[1].at).toBeUndefined();
  });

  test("an agent-written composition's cued items get their times too (the hook's counter lands on its number)", () => {
    const d = doc([]);
    d.assets.assets.push({ id: "burst", kind: "composition", media: "media/burst.html", facts: {}, license: lic });
    d.presentation.tracks[0].clips = [{ id: "burst", asset: "asset:burst", params: { land: [{ cue: "malware scanner" }] }, at: 2, duration: 9, effects: [] }];
    const plan = compile(d, registry);
    expect(plan.layers.find(l => l.clipId === "burst").params.land[0].at).toBe(4.15);
  });
});
