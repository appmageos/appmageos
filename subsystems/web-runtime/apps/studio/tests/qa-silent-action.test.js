// silentaction ("when things move in the video and there is no spoken audio where it must be, it
// should be handled"): stretches longer than minSeconds where the picture is active and nobody speaks and no lower
// third or card is up. A warning with clip and time; a document can accept a stretch as intentionally silent.
import { test, expect } from "bun:test";
import { silentaction } from "../src/server/qa/checks/silentaction.js";
import { CHECKS } from "../src/server/qa/QaGate.js";
import { PresentationSchema } from "../src/server/engine/schemas.js";

// 0-5 narration; 5-20 the take plays with no speech (a click at 10, typing at 12); 20-24 a lower third; 24-30 the take
// again, nothing recorded happening there
const input = ({ qa, speech, media, run, layers = [] } = {}) => ({
  state: { presentation: { tracks: [], ...(qa ? { qa } : {}) }, assets: { assets: [
    { id: "tts", kind: "audio", media: "media/tts.flac", facts: {} },
    { id: "t", kind: "video", media: "media/t.mp4", facts: { duration: 40, take: { heard: true, markList: [
      { kind: "cursor", label: "click #save", v: 12 }, { kind: "cursor", label: "type #name", v: 14 }, { kind: "note", label: "aside", v: 30 }] } } },
  ] } },
  plan: { duration: 30, scenes: [{ id: "s1", start: 0 }], cues: [], captionAudit: { lines: [], playedTakes: [] },
    audio: [{ clipId: "vo-1", role: "narration", media: "media/tts.flac", at: 0, duration: 5, volume: 1 }],
    layers: [{ type: "media", mediaKind: "video", clipId: "take-a", media: "media/t.mp4", at: 0, duration: 30, in: 2, volume: 0, hasAudio: true },
      { type: "overlay", trackId: "gfx", template: "brand-lower-third", clipId: "lt", at: 20, duration: 4, params: {} }, ...layers] },
  speech: speech ?? new Map(), media, run, options: {},
});

test("it is one of the QA checks", () => {
  expect(CHECKS.map(c => c.id)).toContain("silentaction");
});

test("action with no speech, lower third or card is a warning, with the clip and the time", async () => {
  const r = await silentaction.run(input());
  expect(r.findings.length).toBe(1);
  const f = r.findings[0];
  expect(f.severity).toBe("warn");
  expect([f.at, f.until, f.clip]).toEqual([5, 20, "take-a"]);
  expect(f.data.signals.map(s => s.kind)).toEqual(["cursor", "cursor"]);
  expect(f.data.signals[0].at).toBe(10); // take 12 s, clip from 2 s
});

test("speech heard in the take's sound, a longer threshold, or an accepted stretch: no warning", async () => {
  const heard = input({ speech: new Map([["t", { person: [], assistant: [{ from: 6, to: 20 }], music: [] }]]) });
  heard.plan.layers[0].volume = 1;
  expect((await silentaction.run(heard)).findings).toEqual([]);
  expect((await silentaction.run(input({ qa: { silentAction: { minSeconds: 16 } } }))).findings).toEqual([]);
  const ok = await silentaction.run(input({ qa: { silentAction: { intentionallySilent: [{ clip: "take-a", from: 4, to: 21, reason: "the save flow speaks for itself" }] } } }));
  expect(ok.findings.map(f => f.severity)).toEqual(["info"]);
  expect(ok.findings[0].message).toMatch(/speaks for itself/);
});

test("a camera move or a changing picture is action too; a frozen quiet stretch is not", async () => {
  const cam = input();
  cam.state.assets.assets[1].facts.take.markList = [];
  cam.plan.layers[0].motion = { camera: [{ t: 24, zoom: 1, x: 0.5, y: 0.5 }, { t: 27, zoom: 1.3, x: 0.4, y: 0.5 }] };
  const r = await silentaction.run(cam);
  expect(r.findings.map(f => [f.at, f.until, f.data.signals[0].kind])).toEqual([[24, 30, "camera"]]);
  // proxies measured: 5-20 frozen, 24-30 changing
  const pic = input({ media: { proxies: new Map([["media/t.mp4", "/tmp/t.mp4"]]) },
    run: async () => ({ code: 0, stderr: "freeze_start: 4.8\nfreeze_duration: 15.4\nfreeze_end: 20.2\n" }) });
  pic.state.assets.assets[1].facts.take.markList = [];
  const p = await silentaction.run({ ...pic, pictures: new Map() });
  expect(p.findings.map(f => [f.at, f.until, f.data.signals[0].kind])).toEqual([[24, 30, "picture"]]);
});

test("the document setting validates: a reason, and a clip or a from/to span", () => {
  expect(PresentationSchema.safeParse({ qa: { silentAction: { minSeconds: 6, intentionallySilent: [{ from: 2, to: 9, reason: "music moment" }, { clip: "c1", reason: "the demo speaks" }] } } }).success).toBe(true);
  expect(PresentationSchema.safeParse({ qa: { silentAction: { intentionallySilent: [{ from: 2, reason: "x y z" }] } } }).success).toBe(false);
  expect(PresentationSchema.safeParse({ qa: { silentAction: { intentionallySilent: [{ clip: "c1" }] } } }).success).toBe(false);
});
