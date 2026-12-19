// Preview review 2026-12-11: from s05 on the background music stopped, and many scenes ran the recording
// with no narration or styled message showing what to expect, and the QA review had not caught it.
// The silent-action check counted the take's own talk as cover, and the bed check read a looping bed as playing.
import { describe, test, expect } from "bun:test";
import { explained, unexplained, labelClashes } from "../src/server/qa/checks/explained.js";
import { musicgap, musicGaps } from "../src/server/qa/checks/musicgap.js";
import { PLAN_CHECKS, CHECKS } from "../src/server/qa/QaGate.js";

const scenes = [{ id: "a", start: 0 }, { id: "b", start: 30 }];
const take = { role: "narration", clipId: "b.take-voice", at: 30, duration: 30, media: "media/sha256-take.mp4" };
const vo = (at, duration) => ({ role: "narration", clipId: "vo", at, duration, media: "media/sha256-vo.wav" });
const card = (at, duration, text, template = "brand-lower-third") => ({ type: "overlay", template, clipId: `c-${at}`, at, duration, params: { text } });
const state = { assets: { assets: [{ id: "take", kind: "video", media: "media/sha256-take.mp4" }, { id: "bed", kind: "audio", media: "media/bed.flac", facts: { duration: 182 } }] } };

describe("explained", () => {
  test("regression: a scene that runs on its take's own talk is unexplained (opening and stretch)", async () => {
    const plan = { duration: 60, scenes, audio: [vo(0.5, 10), vo(12, 10), vo(23, 7), take], layers: [] };
    const u = unexplained(plan, state);
    expect(u.opening.map(s => s.id)).toEqual(["b"]);
    expect(u.stretches).toEqual([{ scene: "b", start: 30, from: 30, to: 60 }]);
    const r = await explained.run({ plan, state });
    expect(r.findings.every(f => f.severity === "fail")).toBe(true);
    expect(r.findings).toHaveLength(2);
  });

  test("an opening card and step labels (and highlight tags) explain it; 8 s is the longest gap", async () => {
    const tag = { type: "overlay", template: "highlight-mark", clipId: "h", at: 45, duration: 2.4, params: { tag: "You asked", region: { x: 0.7, y: 0.1, w: 0.1, h: 0.1 } } };
    const plan = { duration: 60, scenes, audio: [vo(0.5, 29), take], layers: [card(31, 4.5, "Open"), card(40, 3, "Step one"), tag, card(52, 3, "Step two")] };
    expect(unexplained(plan, state)).toEqual({ opening: [], stretches: [] });
    const gap = { ...plan, layers: [card(31, 4.5, "Open"), card(52, 3, "Step two")] };
    expect(unexplained(gap, state).stretches).toEqual([{ scene: "b", start: 30, from: 35.5, to: 52 }]);
  });

  test("labels one at a time, and never over what a highlight points at", () => {
    const over = { type: "overlay", template: "highlight-mark", clipId: "h", at: 40, duration: 2, params: { tag: "Result", region: { x: 0.1, y: 0.68, w: 0.2, h: 0.08 } } };
    const plan = { duration: 60, scenes, audio: [], layers: [card(31, 4.5, "Open"), card(34, 3, "Step"), card(39, 3, "Step two"), over] };
    const c = labelClashes(plan);
    expect(c.map(x => x.why)).toEqual(['labels "Open" and "Step" are on screen together; one at a time', 'label "Step two" covers what the highlight "Result" points at']);
  });
});

describe("musicgap", () => {
  const bed = (extra = {}) => ({ role: "music", clipId: "music-bed", at: 0, duration: 600, media: "media/bed.flac", in: 0, volume: 1, loop: true, envelope: [{ kind: "level", db: -5.4, s: -1e6, e: 1e6, a: 1, r: 1 }], ...extra });

  test("regression: a bed whose file ends before the film, not looping, is a gap", async () => {
    const plan = { duration: 600, scenes, audio: [bed({ loop: false })], layers: [] };
    const g = musicGaps(plan, state);
    expect(g).toHaveLength(1);
    expect(g[0].from).toBe(182);
    expect(g[0].why).toMatch(/does not loop/);
    expect((await musicgap.run({ plan, state })).findings[0].severity).toBe("fail");
  });

  test("a looping bed runs the film; ducks and a declared hush or scene music are not gaps; silence is", () => {
    const env = [{ kind: "level", db: -5.4, s: -1e6, e: 1e6, a: 1, r: 1 }, { kind: "duck", db: -12, s: 10, e: 40, a: 0.35, r: 0.9 },
      { kind: "hush", db: -40, s: 50, e: 60, a: 0.06, r: 0.8 }, { kind: "region", region: "scene-music-x", db: -60, s: 100, e: 140, a: 0.6, r: 0.6 }];
    expect(musicGaps({ duration: 600, scenes, audio: [bed({ envelope: env })], layers: [] }, state)).toEqual([]);
    const down = [...env, { kind: "duck", db: -40, s: 200, e: 210, a: 0.35, r: 0.9 }];
    const g = musicGaps({ duration: 600, scenes, audio: [bed({ envelope: down })], layers: [] }, state);
    expect(g).toHaveLength(1);
    expect(g[0].from).toBeGreaterThan(199);
    expect(g[0].to).toBeLessThan(212);
  });

  test("a clip with its own sound (music: true) silences the bed on purpose: not a gap (s09c heartbeat, 2026-12-11)", () => {
    const own = [{ kind: "level", db: -5.4, s: -1e6, e: 1e6, a: 1, r: 1 }, { kind: "own-music", db: -60, s: 300, e: 308, a: 0.4, r: 0.4 }];
    expect(musicGaps({ duration: 600, scenes, audio: [bed({ envelope: own })], layers: [] }, state)).toEqual([]);
  });
});

test("both run in the plan gate (every take's gate, the render gate, the preview check)", () => {
  expect(PLAN_CHECKS).toContain("explained");
  expect(PLAN_CHECKS).toContain("musicgap");
  expect(CHECKS.map(c => c.id)).toEqual(expect.arrayContaining(["explained", "musicgap"]));
});
