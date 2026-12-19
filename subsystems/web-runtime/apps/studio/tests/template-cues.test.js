// Templates that declare their own sound cues (library `studioCues`): clicks land on the drawn cursor's clicks,
// whooshes count as transitions, swells raise the music bed; narration can be spoken without a caption.
import { describe, test, expect, beforeAll } from "bun:test";
import { loadTemplateLibrary } from "../src/server/engine/plugins/library.js";
import { createDefaultRegistry } from "../src/server/engine/plugins/builtins.js";
import { compile } from "../src/server/engine/Compiler.js";
import { sectionMarks, templateCues, overlayTransitionCuts, cardLayers, planSfx } from "../src/server/render/AudioDesign.js";

const lic = { id: "CC0-1.0" };
let registry;
beforeAll(async () => { registry = createDefaultRegistry(); await loadTemplateLibrary(registry); });

const doc = ({ caption } = {}) => ({
  document: { id: "d", title: "D", fps: 30, formats: [{ id: "wide", width: 1920, height: 1080 }], style: { locale: "en" }, outputs: [] },
  assets: { assets: [{ id: "vo1", kind: "audio", media: "media/vo1.wav", facts: { duration: 3, text: "Thirty years of clicking." }, license: lic }] },
  structure: { scenes: [] },
  presentation: { tracks: [
    { id: "gfx", kind: "composition", clips: [
      { id: "menus", template: "brand-opener", params: { mode: "menus", statement: "Clicking." }, at: 0, duration: 9, effects: [] },
      { id: "collapse", template: "brand-opener", params: { mode: "collapse", ask: "What if you could just ask?", pause: 3, title: "Built for it" }, at: 9, duration: 10, effects: [] },
    ], effects: [] },
    { id: "n", kind: "audio", role: "narration", clips: [{ id: "n1", asset: "asset:vo1", at: 1, effects: [], ...(caption === undefined ? {} : { caption }) }], effects: [] },
  ], captions: { from: "all", template: "captions", burnIn: true }, overrides: {} },
});

describe("template sound cues", () => {
  test("the opener's clicks, whoosh and swell are carried on its layers, inside the clip", () => {
    const plan = compile(doc(), registry);
    const menus = plan.layers.find(l => l.clipId === "menus");
    expect(menus.cues.length).toBeGreaterThan(20);
    expect(menus.cues.every(c => c.kind === "click" && c.t >= 0 && c.t <= 9)).toBe(true);
    const clicks = menus.cues.map(c => c.t);
    expect(clicks[1] - clicks[0]).toBeGreaterThan(clicks[clicks.length - 1] - clicks[clicks.length - 2]); // faster and faster
    expect(templateCues(plan, "whoosh")).toEqual([{ clip: "collapse", kind: "whoosh", offset: 3.2, at: 12.2 }]);
    expect(overlayTransitionCuts(plan)).toContainEqual({ to: "collapse", cut: 12.2, toAt: 9 });
    const swell = sectionMarks(plan).find(s => s.clip === "collapse");
    expect(swell.start).toBeCloseTo(12.8, 3);
    expect(swell.end).toBeCloseTo(16.65, 3); // the title (pause + 1.65) plus 3 s
  });

  test("a hit ask line plays the card sound where it lands; the opener gets no pop of its own", () => {
    const s = doc();
    s.presentation.tracks[0].clips[1].params = { mode: "collapse", ask: "Not anymore.", askStyle: "hit", pause: 2.4, intro: "Introducing", title: "Built for it" };
    const plan = compile(s, registry);
    expect(templateCues(plan, "hit")).toEqual([{ clip: "collapse", kind: "hit", offset: 0.7, at: 9.7 }]);
    expect(cardLayers(plan).map(l => l.clipId)).toEqual([]);
    const placed = planSfx({ cards: templateCues(plan, "hit").map(c => ({ clip: c.clip, at: c.at, offset: c.offset })) });
    expect(placed[0]).toMatchObject({ kind: "card", with: { clip: "collapse", offset: 0.7 } });
  });

  test("a template without a cue script has no cues", () => {
    const s = doc();
    s.presentation.tracks[0].clips = [{ id: "lt", template: "lower-third", params: { text: "Hi" }, at: 0, duration: 3, effects: [] }];
    expect(compile(s, registry).layers.find(l => l.clipId === "lt").cues).toBeUndefined();
  });

  test("caption: false speaks a narration line without a caption", () => {
    const captions = plan => plan.layers.filter(l => l.trackId === "captions");
    expect(captions(compile(doc(), registry)).length).toBeGreaterThan(0);
    expect(captions(compile(doc({ caption: false }), registry))).toEqual([]);
  });
});
