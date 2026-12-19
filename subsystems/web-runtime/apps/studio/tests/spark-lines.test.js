// Spark's own lines in a take (apps chapter, 2026-12-10): a shot list's `avatar: speak` step leaves a `spark` mark,
// and the edit captions it like a `say` line, from where it was heard.
import { test, expect } from "bun:test";
import { compile } from "../src/server/engine/Compiler.js";
import { takeLines } from "../src/server/engine/Compiler.js";
import { alignSays } from "../src/server/render/AudioTrim.js";
import { createDefaultRegistry } from "../src/server/engine/plugins/builtins.js";

const mark = (kind, v, text, heard) => ({ kind, label: text.slice(0, 20), v, data: { text, ...(heard ? { heardAt: heard[0], heardUntil: heard[1] } : {}) } });

test("a spark mark is aligned to when it was heard, and bounds the line before it", () => {
  const marks = [mark("say", 1, "Open Files."), mark("spark", 4, "Here are your files, all in one place.")];
  const out = alignSays(marks, [{ s: 1.6, e: 2.4 }, { s: 5.1, e: 6.0 }, { s: 6.3, e: 7.4 }]);
  expect(out[0].data).toMatchObject({ heardAt: 1.6, heardUntil: 2.4 });
  expect(out[1].data).toMatchObject({ heardAt: 5.1, heardUntil: 7.4 }); // synthesis delay, then the line
});

test("Spark's lines are captioned from where they are heard; a short one is never taken for a wake word", () => {
  const take = { id: "t", facts: { take: { markList: [
    mark("spark", 0.5, "Hi!", [1.0, 1.5]),
    mark("say", 1.8, "Open Mail.", [2.0, 2.9]),
    mark("spark", 4.0, "Mail keeps every account in one inbox.", [4.6, 7.2]),
  ] } } };
  expect(takeLines(take, 0, 10, new Set()).map(({ words, ...l }) => l)).toEqual([
    { start: 1, end: 1.5, text: "Hi!" },
    { start: 2, end: 2.9, text: "Open Mail." },
    { start: 4.6, end: 7.2, text: "Mail keeps every account in one inbox." },
  ]);
});

test("a spark line's written form (caption) is what the caption shows", () => {
  const take = { id: "t", facts: { take: { markList: [{ kind: "spark", v: 0, data: { text: "Twenty five apps", caption: "25+ apps", heardAt: 0.4, heardUntil: 2 } }] } } };
  expect(takeLines(take, 0, 4, new Set())[0].text).toBe("25+ apps");
});

test("a compiled take with captions from takes burns Spark's line in as a caption layer", () => {
  const now = new Date().toISOString();
  const state = {
    document: { schemaVersion: 1, id: "d", title: "D", kind: "video", fps: 30, formats: [{ id: "wide", width: 640, height: 360 }], style: { locale: "en" }, outputs: [], links: {}, createdAt: now, updatedAt: now },
    assets: { assets: [{ id: "take", kind: "video", media: "media/take.mp4", facts: { width: 640, height: 360, duration: 6, hasAudio: true,
      take: { markList: [mark("spark", 0.5, "Every app fits the screen it is on.", [1.0, 3.4])] } }, license: { id: "own" }, stale: false }] },
    structure: { scenes: [] },
    presentation: { tracks: [{ id: "v", kind: "video", muted: false, effects: [], clips: [{ id: "c", asset: "asset:take", at: 0, duration: 6, params: {}, effects: [] }] }],
      scenes: [], captions: { from: "takes", template: "captions", burnIn: true }, overrides: {} },
  };
  const captions = compile(state, createDefaultRegistry()).layers.filter(l => l.trackId === "captions");
  expect(captions.map(l => l.params.text).join(" ")).toBe("Every app fits the screen it is on.");
  expect(captions[0].at).toBe(1);
});
