// Scene part reuse wherever the scene sits (showcase chapters 2026-12-10): a chapter rendered alone, or a
// cut where something earlier changed length, moved every scene by a fraction of a frame and every part key changed,
// so chapter builds re-encoded every scene. A scene's part must depend only on what is in it.
import { describe, test, expect } from "bun:test";
import { buildFfmpegArgs } from "../src/server/render/FfmpegGraph.js";
import { planParts, snapLayers } from "../src/server/render/ScenePlan.js";
import { OfflineRenderer, partKey } from "../src/server/render/OfflineRenderer.js";
import { createDefaultRegistry } from "../src/server/engine/plugins/builtins.js";

const lic = { id: "own" };
const renderer = new OfflineRenderer({ registry: createDefaultRegistry() });

/** A chapter-like cut: `lead` seconds of an earlier scene, then scene "s" (two take clips, a camera move, a title). */
function state(lead, { title = "Hi", zoomTo = 1.5, bIn = 20.4, skipLead = false } = {}) {
  const first = skipLead ? [] : [{ id: "i1", asset: "asset:intro", at: 0, in: 0, out: lead, effects: [] }];
  return {
    document: { id: "d", title: "D", fps: 30, formats: [{ id: "wide", width: 640, height: 360 }], style: { locale: "en" }, outputs: [] },
    assets: { assets: [
      { id: "intro", kind: "video", media: "media/i.mp4", sha256: "i", facts: { duration: 30, hasAudio: false }, license: lic, stale: false },
      { id: "take", kind: "video", media: "media/t.mp4", sha256: "t", facts: { duration: 60, hasAudio: true }, license: lic, stale: false },
    ] },
    structure: { scenes: [] },
    presentation: {
      tracks: [
        { id: "v", kind: "video", muted: false, effects: [], clips: [
          ...first,
          { id: "a", asset: "asset:take", ...(skipLead ? { at: lead } : { after: { clip: "i1", gap: 0 } }), in: 3.1, out: 9.27, effects: [{ plugin: "fade", params: {} }],
            camera: [{ t: 0, zoom: 1, x: 0.5, y: 0.5 }, { t: 2, zoom: zoomTo, x: 0.4, y: 0.4 }] },
          { id: "b", asset: "asset:take", after: { clip: "a", gap: 0 }, in: bIn, out: bIn + 4.5, effects: [] },
        ] },
        { id: "g", kind: "composition", muted: false, effects: [], clips: [{ id: "lt", template: "lower-third", params: { text: title }, after: { clip: "a", gap: 0, offset: 1.37 }, duration: 2, effects: [] }] },
      ],
      captions: { from: "none" }, overrides: {},
      scenes: [...(skipLead ? [] : [{ id: "intro", at: 0 }]), { id: "s", start: { clip: "a", offset: 0 } }],
    },
  };
}

/** The ffmpeg arguments of scene "s"'s parts, inputs named by content as the renderer keys them. */
function sceneArgs(st) {
  const { plan, overlays } = renderer.prepare(st);
  const ov = new Map(overlays.map(o => [o.layer.clipId, o.key]));
  return planParts(plan, { windowSeconds: 10 }).filter(p => p.scene === "s")
    .map(p => buildFfmpegArgs(plan, { mediaPath: r => `media:${r}`, overlayPath: l => `overlay:${ov.get(l.clipId)}`, out: "OUT", window: { start: p.start, end: p.end }, streams: "v" }));
}

describe("a scene's parts do not depend on where it sits", () => {
  test("the same scene after leads of different, fractional lengths has the same part arguments", () => {
    const base = sceneArgs(state(4));
    expect(base.length).toBeGreaterThan(0);
    for (const lead of [4.0213, 7.3456, 12.517, 3.98]) expect(sceneArgs(state(lead))).toEqual(base);
  });

  test("the same scene rendered alone (its chapter range) has the same part arguments as inside the cut", () => {
    const inCut = sceneArgs(state(7.3456));
    expect(sceneArgs(state(0.2117, { skipLead: true }))).toEqual(inCut);
  });

  test("anything inside the scene still changes them: a title, a camera key, an in point", () => {
    const base = JSON.stringify(sceneArgs(state(7.3456)));
    expect(JSON.stringify(sceneArgs(state(7.3456, { title: "Hello" })))).not.toBe(base);
    expect(JSON.stringify(sceneArgs(state(7.3456, { zoomTo: 1.6 })))).not.toBe(base);
    expect(JSON.stringify(sceneArgs(state(7.3456, { bIn: 20.5 })))).not.toBe(base);
  });
});

describe("snapping to each scene's frame grid", () => {
  test("clips that meet at a cut still meet, nothing leaks a fraction of a frame into the next scene, and nothing moves more than half a frame", () => {
    const raw = renderer.prepare(state(7.3456)).plan; // already snapped
    for (const l of raw.layers) {
      expect(Math.abs(l.at * 30 - Math.round(l.at * 30))).toBeLessThan(1e-6);
      expect(Math.abs((l.at + l.duration) * 30 - Math.round((l.at + l.duration) * 30))).toBeLessThan(1e-6);
    }
    const byId = id => raw.layers.find(l => l.clipId === id);
    expect(byId("i1").at + byId("i1").duration).toBeCloseTo(byId("a").at, 9);
    expect(byId("a").at + byId("a").duration).toBeCloseTo(byId("b").at, 9);
    const plan = { fps: 30, duration: 10, scenes: [{ id: "x", start: 3.3456 }], layers: [{ at: 0, duration: 3.3456 }, { at: 3.3456, duration: 2.01 }, { at: 4.7, duration: 1 }] };
    const snapped = snapLayers(plan).layers;
    snapped.forEach((l, i) => expect(Math.abs(l.at - plan.layers[i].at)).toBeLessThanOrEqual(0.5 / 30 + 1e-9));
    expect(snapped[0].at + snapped[0].duration).toBeCloseTo(snapped[1].at, 9);
    expect(planParts({ ...plan, layers: snapped }).map(p => p.kind)).toEqual(["scene", "scene"]); // no sliver crossing: no transition part
    expect(snapped[2].at - snapped[1].at).toBeCloseTo(41 / 30, 9); // counted from the scene's own start
  });
});

describe("part keys", () => {
  test("a part key is its arguments and the encoder, not the renderer's source", () => {
    const args = ["-i", "media:x", "OUT"];
    expect(partKey(args, "ffmpeg version 6.1")).toBe(partKey([...args], "ffmpeg version 6.1"));
    expect(partKey(args, "ffmpeg version 7.0")).not.toBe(partKey(args, "ffmpeg version 6.1"));
    expect(partKey(["-i", "media:y", "OUT"], "ffmpeg version 6.1")).not.toBe(partKey(args, "ffmpeg version 6.1"));
    expect(partKey.length).toBe(2); // no engine (source hash) input
  });
});
