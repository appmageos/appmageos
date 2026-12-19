// The QA gate (src/server/qa): one test per check on the bad case it exists for (showcase review, 2026-12-10), and
// the good case it must let through. Synthetic plans and states; media checks use a fake process runner.
import { describe, expect, test } from "bun:test";
import { mkdtemp, writeFile, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runQa, blockers, reportText } from "../src/server/qa/QaGate.js";
import { captions } from "../src/server/qa/checks/captions.js";
import { narration } from "../src/server/qa/checks/narration.js";
import { replies } from "../src/server/qa/checks/replies.js";
import { highlights } from "../src/server/qa/checks/highlights.js";
import { camera } from "../src/server/qa/checks/camera.js";
import { look } from "../src/server/qa/checks/look.js";
import { engine } from "../src/server/qa/checks/engine.js";
import { frames } from "../src/server/qa/checks/frames.js";
import { audio, takeMusicSpans } from "../src/server/qa/checks/audio.js";
import { privacy } from "../src/server/qa/checks/privacy.js";
import { privateIn, parseTsv, similarity } from "../src/server/qa/ocr.js";
import { speechMap, parseSound, asksAndReplies } from "../src/server/qa/speech.js";
import { engineFingerprint } from "../src/server/qa/engineHash.js";
import { eventsOnVideoClock } from "../src/server/qa/hostRun.js";

// ── fixtures ──
const TAKE_MARKS = [
  { kind: "say", label: "Hey AppMage", v: 2, data: { text: "Hey AppMage", speaker: "person", heardAt: 2.2, heardUntil: 3 } },
  { kind: "say", label: "Make it dark.", v: 3.2, data: { text: "Make it dark.", speaker: "person", heardAt: 3.4, heardUntil: 5 } },
  { kind: "cursor", label: "click button.mode", v: 6, data: { action: "click", rect: { x: 10, y: 10, width: 100, height: 40 } } },
  { kind: "cursor", label: "click #btn-tab-unlock", v: 7, data: { action: "click", rect: { x: 10, y: 60, width: 100, height: 40 } } },
];
const takeAsset = (id = "t1", extra = {}) => ({ id, kind: "video", media: `media/${id}.mp4`, sha256: `${id}sha`, facts: { duration: 30, width: 1920, height: 1080,
  take: { markList: TAKE_MARKS, outputs: [{ name: "V", x: 0, y: 0, width: 1536, height: 864 }], ...extra } } });
const mediaLayer = (id, asset, { at = 0, inPoint = 0, duration = 10, camera: cam, volume = 0, hasAudio = true } = {}) => ({
  clipId: id, trackId: "video", trackIndex: 0, at, duration, type: "media", mediaKind: "video", media: asset.media, in: inPoint, fit: "contain", focus: { x: 0.5, y: 0.5 },
  motion: { box: { x: 0, y: 0, w: 1, h: 1 }, keyframes: [], camera: cam ?? [] }, hasAudio, volume,
});
function doc({ layers = [], audio: au = [], assets = [takeAsset()], clips = [], cues = [] } = {}) {
  const plan = { documentId: "d", format: { id: "wide", width: 1920, height: 1080 }, fps: 30, duration: 60, layers, audio: au, cues, scenes: [{ id: "s1", start: 0, title: "Scene one" }] };
  const state = { revision: "r1", document: { id: "d" }, assets: { assets }, presentation: { tracks: [{ id: "video", kind: "video", clips }] } };
  return { plan, state };
}
const fails = r => (r.findings ?? []).filter(f => f.severity === "fail");

// ── 1 captions ──
describe("captions", () => {
  const line = (o) => ({ kind: "take", clip: "c1", asset: "t1", text: "Hey AppMage. Make it dark.", measured: true, start: 2.2, end: 5, heardFrom: 2.2, heardUntil: 5, key: "t1#0", ...o });
  test("a line captioned twice fails", () => {
    const { plan, state } = doc();
    plan.captionAudit = { lines: [line(), line({ clip: "c2", start: 4 })], playedTakes: [], oneLine: [] };
    expect(fails(captions.run({ plan, state })).some(f => /twice/.test(f.message))).toBe(true);
  });
  test("a caption 0.5 s early and a lone wake word fail", () => {
    const { plan, state } = doc();
    plan.captionAudit = { lines: [line({ start: 1.7 }), line({ key: "t1#1", text: "Hey AppMage", start: 9, end: 10, heardFrom: 9, heardUntil: 10 })], playedTakes: [], oneLine: [] };
    const msgs = fails(captions.run({ plan, state })).map(f => f.message).join(" | ");
    expect(msgs).toMatch(/early by 0\.5/);
    expect(msgs).toMatch(/wake phrase on its own/);
  });
  test("one well-timed joined line passes; no record skips", () => {
    const { plan, state } = doc();
    expect(captions.run({ plan, state }).skipped).toBeTruthy();
    plan.captionAudit = { lines: [line()], playedTakes: [], oneLine: [] };
    expect(fails(captions.run({ plan, state }))).toHaveLength(0);
  });
});

// ── 2 narration ──
describe("narration", () => {
  const vo = (id, duration, text, extra = {}) => ({ id, kind: "audio", media: `media/${id}.wav`, facts: { hasAudio: true, duration, text, ...extra } });
  const clip = (id, d, at = 0) => ({ clipId: `vo-${id}`, role: "narration", media: `media/${id}.wav`, at, duration: d, in: 0 });
  test("a cut voice, a silent file, a failed verification and an unvoiced script line fail", () => {
    const assets = [vo("ok", 3, "Every app hands the Assistant its controls."), vo("short", 0.8, "More than fourteen hundred things a person can do in AppMageOS"), vo("mute", 0.1, "Hello there"),
      vo("unver", 3, "More than fourteen hundred things", { verified: { ok: false, missing: ["fourteen", "hundred"] } })];
    const { plan, state } = doc({ assets, audio: [clip("ok", 3), clip("short", 0.8, 5), clip("mute", 0.1, 8), clip("unver", 3, 10)] });
    const r = narration.run({ plan, state, expected: { narration: [{ id: "ok" }, { id: "missing-line", text: "Come, take a look inside." }] } });
    const msgs = fails(r).map(f => f.message).join(" | ");
    expect(msgs).toMatch(/"short" is too short/);
    expect(msgs).toMatch(/"mute" has no voiced audio/);
    expect(msgs).toMatch(/did not verify/);
    expect(msgs).toMatch(/"missing-line" is not voiced/);
    expect(msgs).not.toMatch(/"ok"/);
  });
  test("a clip trimmed before its last word fails", () => {
    const assets = [vo("a", 3, "Every app hands the Assistant its controls.", { words: [{ w: "Every", s: 0, e: 0.3 }, { w: "controls.", s: 2.4, e: 2.9 }] })];
    const { plan, state } = doc({ assets, audio: [clip("a", 2.2)] });
    expect(fails(narration.run({ plan, state })).some(f => /before its last word/.test(f.message))).toBe(true);
  });
});

// ── 3 replies ──
describe("replies", () => {
  // the person asks 2.2-5; the Assistant answers 6-11 (sound), then silence
  const map = speechMap([{ from: 2.2, to: 3 }, { from: 3.4, to: 5 }, { from: 6, to: 8.5 }, { from: 9, to: 11 }], { markList: TAKE_MARKS });
  test("the reply is found after the ask", () => {
    const [, second] = asksAndReplies(map, { takeEnd: 30 });
    expect(second.reply).toEqual({ from: 6, to: 11, recorded: false });
  });
  const run = layers => { const a = takeAsset(); const { plan, state } = doc({ layers: layers(a) }); return replies.run({ plan, state, speech: new Map([["t1", map]]) }); };
  test("a clip that ends mid-reply fails", () => {
    const r = run(a => [mediaLayer("ask", a, { inPoint: 0, duration: 9.5 })]);
    expect(fails(r)[0].message).toMatch(/last 1\.5 s are cut/);
  });
  test("a declared repeat trim passes a reply cut at a sentence end, logged; mid-sentence or undeclared it fails", () => {
    const trims = [{ clip: "ask", kind: "repeat", reason: "the Assistant said its answer twice" }];
    const withTrims = (duration, t) => { const a = takeAsset(); const { plan, state } = doc({ layers: [mediaLayer("ask", a, { inPoint: 0, duration })] }); return replies.run({ plan, state, speech: new Map([["t1", map]]), trims: t }); };
    const atPause = withTrims(8.7, trims);
    expect(fails(atPause)).toHaveLength(0);
    expect(atPause.findings[0].severity).toBe("warn");
    expect(atPause.findings[0].message).toMatch(/cut on purpose .* said its answer twice/);
    expect(fails(withTrims(9.8, trims))[0].message).toMatch(/declared trim cuts mid-sentence/);
    expect(fails(withTrims(8.7, undefined))[0].message).toMatch(/last 2\.3 s are cut/);
  });
  test("an ask whose reply is never shown fails", () => {
    expect(fails(run(a => [mediaLayer("ask", a, { inPoint: 0, duration: 5.5 })]))[0].message).toMatch(/never shown/);
  });
  test("a 0.6 s sound after the ask, not shown, is a warning (a chime), not a missing reply", () => {
    const chime = speechMap([{ from: 2.2, to: 3 }, { from: 3.4, to: 5 }, { from: 10.4, to: 11 }], { markList: TAKE_MARKS });
    const a = takeAsset();
    const { plan, state } = doc({ layers: [mediaLayer("ask", a, { inPoint: 0, duration: 5.5 })] });
    const r = replies.run({ plan, state, speech: new Map([["t1", chime]]) });
    expect(fails(r)).toHaveLength(0);
    expect(r.findings[0].message).toMatch(/0\.6 s sound/);
  });
  test("a result clip that starts inside the reply fails; ask + result clips covering it pass", () => {
    expect(fails(run(a => [mediaLayer("result", a, { inPoint: 7, duration: 6 })]))[0].message).toMatch(/first 1 s are cut/);
    expect(fails(run(a => [mediaLayer("ask", a, { inPoint: 0, duration: 6 }), mediaLayer("result", a, { at: 6, inPoint: 6, duration: 7 })]))).toHaveLength(0);
  });
  test("a recorded reply event wins over speech detection", () => {
    const m = speechMap([], { markList: [...TAKE_MARKS, { kind: "reply", label: "reply", v: 6, data: { from: 6, to: 14 } }] });
    const a = takeAsset();
    const { plan, state } = doc({ layers: [mediaLayer("ask", a, { duration: 12 })] });
    expect(fails(replies.run({ plan, state, speech: new Map([["t1", m]]) }))[0].message).toMatch(/last 2 s are cut/);
  });
  test("no speech map: skipped, not passed", () => {
    const { plan, state } = doc();
    expect(replies.run({ plan, state }).skipped).toBeTruthy();
  });
});

// ── 4 highlights ──
describe("highlights", () => {
  const withMark = (mark, layerOpts = {}) => {
    const a = takeAsset("t1", { look: { id: "orion-dark" } });
    const clips = [{ id: "c1", asset: "asset:t1", effects: [{ plugin: "highlight", params: { marks: [mark] } }] }];
    const layers = [mediaLayer("c1", a, layerOpts), { clipId: "c1~highlight-1", template: "highlight-mark", type: "overlay", at: mark.from, duration: 2, params: { track: [{ t: 0, ...((r) => ({ x: r[0], y: r[1], w: r[2], h: r[3] }))(mark.region) }] } }];
    return doc({ assets: [a], layers, clips });
  };
  const good = { from: 5.8, to: 8, region: [0.1, 0.1, 0.1, 0.05], style: "pulse", tag: "Dark", source: { take: "t1", mark: "click button.mode", look: "orion-dark", text: "Dark" } };
  test("a hand-typed region fails; one from the take's recorded click passes", async () => {
    const { plan, state } = withMark({ ...good, source: undefined, note: "measured on another take" });
    expect(fails(await highlights.run({ plan, state }))[0].message).toMatch(/typed in/);
    const ok = withMark(good);
    expect(fails(await highlights.run(ok))).toHaveLength(0);
  });
  // 2026-12-11 default VM: a highlight on an imported launch clip (no take, no event log) failed as "typed in".
  test("on imported footage (no take) a typed region passes provenance; size and frame still apply", async () => {
    const imported = (mark) => {
      const d = withMark(mark);
      d.state.assets.assets[0] = { ...d.state.assets.assets[0], facts: { ...d.state.assets.assets[0].facts, take: undefined } };
      return d;
    };
    expect(fails(await highlights.run(imported({ ...good, source: undefined })))).toHaveLength(0);
    expect(fails(await highlights.run(imported({ ...good, source: undefined, region: [0.02, 0.07, 0.96, 0.86] }))).some(f => /full-frame/.test(f.message))).toBe(true);
  });
  test("measured on another take, a mark not in the log, or another look fails", async () => {
    for (const [src, re] of [[{ ...good.source, take: "t9" }, /measured on take "t9"/], [{ ...good.source, mark: "click nothing" }, /not in the take's event log/], [{ ...good.source, look: "mac-light" }, /measured in look "mac-light"/]]) {
      const { plan, state } = withMark({ ...good, source: src });
      expect(fails(await highlights.run({ plan, state })).map(f => f.message).join(" ")).toMatch(re);
    }
  });
  test("a source on an id selector is found; only a trailing number picks the n-th (b6, 2026-12-11)", async () => {
    expect(fails(await highlights.run(withMark({ ...good, source: { ...good.source, mark: "click #btn-tab-unlock" } }))).map(f => f.message).join(" ")).not.toMatch(/event log/);
    expect(fails(await highlights.run(withMark({ ...good, source: { ...good.source, mark: "click #btn-tab-unlock#2" } }))).map(f => f.message).join(" ")).toMatch(/event log/);
  });
  test("a speed-ramped copy of the take counts as that take (b3, 2026-12-10)", async () => {
    const d = withMark(good);
    const ramped = { ...d.state.assets.assets[0], id: "t1-ramp-c1", facts: { ...d.state.assets.assets[0].facts, speedRamps: { source: "t1", ranges: [] } } };
    d.state.assets.assets.push(ramped);
    for (const track of d.state.presentation?.tracks ?? []) for (const c of track.clips ?? []) if (c.id === "c1") c.asset = "asset:t1-ramp-c1";
    expect(fails(await highlights.run(d)).map(f => f.message).join(" ")).not.toMatch(/measured on take/);
  });
  test("a full-frame or near-full-frame region fails", async () => {
    const { plan, state } = withMark({ ...good, region: [0.02, 0.07, 0.96, 0.86] });
    expect(fails(await highlights.run({ plan, state })).some(f => /full-frame/.test(f.message))).toBe(true);
  });
  test("a target pushed out of frame by the camera fails", async () => {
    const d = withMark(good);
    d.plan.layers[1].params.track = [{ t: 0, x: 0.1, y: 0.1, w: 0.1, h: 0.05 }, { t: 0.5, x: 0.95, y: 0.1, w: 0.1, h: 0.05 }];
    expect(fails(await highlights.run(d))[0].message).toMatch(/outside the frame/);
  });
  test("OCR that does not find the target's text in the region fails", async () => {
    const d = withMark(good);
    expect(fails(await highlights.run({ ...d, ocrRegion: async () => "Light mode" }))[0].message).toMatch(/"Dark" is not inside the region/);
    expect(fails(await highlights.run({ ...d, ocrRegion: async () => "Theme: Dark" }))).toHaveLength(0);
  });
  test("a mark coloured like its chapter accent or like another role fails; distinct colours pass", async () => {
    const colours = (accent, chapterAccent) => {
      const d = withMark(good);
      d.plan.layers[1].params.accent = accent;
      d.plan.layers[1].highlight = { role: "result", chapterAccent, colors: { input: "#fb7185", result: accent, approval: "#f59e0b" } };
      return d;
    };
    expect(fails(await highlights.run(colours("#fb7185", "#22d3ee"))).map(f => f.message).join(" ")).toMatch(/reads as the input colour/);
    expect(fails(await highlights.run(colours("#22d3ee", "#22d3ee"))).map(f => f.message).join(" ")).toMatch(/reads as the chapter accent/);
    expect(fails(await highlights.run(colours("#a78bfa", "#22d3ee")))).toHaveLength(0);
  });
});

// ── 5 camera ──
describe("camera", () => {
  const run = (cam, events) => { const a = takeAsset(); const { plan, state } = doc({ layers: [mediaLayer("c1", a, { camera: cam, duration: 6 })] }); return camera.run({ plan, state, events }); };
  test("a zoom over the cap fails (1.9x, the s04 opener)", () => {
    expect(fails(run([{ t: 0, zoom: 1.9, x: 0.5, y: 0.3 }, { t: 2.2, zoom: 1, x: 0.5, y: 0.5, ease: "in-out" }]))[0].message).toMatch(/1\.9x \(cap 1\.4x\)/);
  });
  test("two keys at one time, a cut-like step and a snap start fail", () => {
    expect(fails(run([{ t: 0, zoom: 1, x: 0.5, y: 0.5 }, { t: 1, zoom: 1, x: 0.5, y: 0.5 }, { t: 1, zoom: 1.3, x: 0.6, y: 0.5 }])).map(f => f.message).join(" ")).toMatch(/two keys at the same time/);
    expect(fails(run([{ t: 0, zoom: 1, x: 0.5, y: 0.5 }, { t: 1, zoom: 1, x: 0.5, y: 0.5 }, { t: 1.03, zoom: 1.35, x: 0.5, y: 0.5, ease: "linear" }])).map(f => f.message).join(" ")).toMatch(/jumps between frames/);
    expect(fails(run([{ t: 0, zoom: 1, x: 0.5, y: 0.5 }, { t: 0.5, zoom: 1.387, x: 0.64, y: 0.64, ease: "in-out" }])).map(f => f.message).join(" ")).toMatch(/abruptly/);
  });
  test("a gentle eased push-in under the cap passes", () => {
    expect(fails(run([{ t: 0, zoom: 1, x: 0.5, y: 0.5 }, { t: 2.5, zoom: 1.3, x: 0.55, y: 0.5, ease: "in-out" }]))).toHaveLength(0);
  });
  test("a crop that cuts off the window being shown fails", () => {
    const events = [{ type: "windows", v: 0, views: [{ id: 1, title: "Assistant", appId: "org.appmage.Agent", x: 900, y: 50, width: 600, height: 780, activated: true }] }];
    const r = run([{ t: 0, zoom: 1.3, x: 0.3, y: 0.5 }, { t: 6, zoom: 1.3, x: 0.3, y: 0.5 }], new Map([["t1", events]]));
    expect(fails(r).some(f => /cuts off/.test(f.message))).toBe(true);
  });
});

// ── 6 take look ──
describe("look", () => {
  const catalogue = { floors: { light: { ratio: 3, maxLow: 0.15 }, dark: { ratio: 1.6 } }, wallpapers: [{ file: "iris.jpg", mode: "light", contrast: { light: { ratio: 4.2, low: 0 }, dark: { ratio: 4.3, low: 0 } } }, { file: "dim.jpg", mode: "dark", contrast: { light: { ratio: 1.2, low: 0.5 }, dark: { ratio: 1.2, low: 0 } } }] };
  const run = (takeLook, want) => { const a = takeAsset("t1", takeLook ? { look: takeLook } : {}); const { plan, state } = doc({ assets: [a], layers: [mediaLayer("c1", a)] }); return look.run({ plan, state, catalogue, looks: want ? { default: want } : undefined }); };
  test("a take with no recorded look fails when a look is expected (a warning otherwise)", () => {
    expect(fails(run(null, { theme: "dark" }))[0].message).toMatch(/records no look/);
    expect(run(null).findings[0].severity).toBe("warn");
  });
  test("another theme, a background off the catalogue or under its floor fails", () => {
    expect(fails(run({ id: "x", theme: "light", wallpaper: "iris.jpg" }, { theme: "dark" }))[0].message).toMatch(/theme light \(want dark\)/);
    expect(fails(run({ id: "x", theme: "dark", wallpaper: "/home/u/Pictures/night-silk.jpg" }, { theme: "dark" }))[0].message).toMatch(/not in the look catalogue/);
    expect(fails(run({ id: "x", theme: "dark", wallpaper: "dim.jpg" }, { theme: "dark" }))[0].message).toMatch(/under the dark contrast floor/);
  });
  test("the scene's look with a catalogue background passes; a look note mark is read too", () => {
    expect(fails(run({ id: "x", theme: "dark", accent: "#8b5cf6", wallpaper: "Pictures/Showcase/iris.jpg" }, { theme: "dark", accent: "#8b5cf6" }))).toHaveLength(0);
    const a = takeAsset("t1", { markList: [...TAKE_MARKS, { kind: "note", label: 'look {"id":"x","theme":"dark","wallpaper":"iris.jpg"}', v: 1 }] });
    const { plan, state } = doc({ assets: [a], layers: [mediaLayer("c1", a)] });
    expect(fails(look.run({ plan, state, catalogue, looks: { default: { theme: "dark" } } }))).toHaveLength(0);
  });
});

// ── 7 engine ──
describe("engine", () => {
  test("a different engine than the committed one fails; equal passes; none given skips", () => {
    expect(fails(engine.run({ engine: { actual: "aaa", expected: "bbb" } }))[0].message).toMatch(/committed engine is bbb/);
    expect(fails(engine.run({ engine: { actual: "aaa", expected: "aaa" } }))).toHaveLength(0);
    expect(engine.run({ engine: { actual: "aaa" } }).skipped).toBeTruthy();
  });
  test("the fingerprint changes when one engine file changes", async () => {
    const files = ["src/server/render/A.js", "src/server/engine/B.js"];
    const a = await engineFingerprint({ files, read: async rel => `code of ${rel}` });
    const b = await engineFingerprint({ files, read: async rel => (rel.endsWith("B.js") ? "changed" : `code of ${rel}`) });
    expect(a.hash).not.toBe(b.hash);
    expect(a.files).toBe(2);
  });
});

// ── 8 black and frozen frames ──
describe("frames", () => {
  const fake = stderr => async () => ({ code: 0, stdout: "", stderr });
  const setup = (extra = {}) => { const a = takeAsset(); return { ...doc({ layers: [mediaLayer("c1", a, { at: 10, inPoint: 2, duration: 20 })], ...extra }), media: { proxies: new Map([[a.media, "/x/p.mp4"]]) } }; };
  test("black picture in a shown take fails", async () => {
    const r = await frames.run({ ...setup(), run: fake("[blackdetect] black_start:3 black_end:4.2 black_duration:1.2") });
    expect(fails(r)[0]).toMatchObject({ at: 13, clip: "c1" });
  });
  test("a long still picture with nothing said fails; with narration over it, it does not", async () => {
    const stderr = "lavfi.freezedetect.freeze_start: 1\nlavfi.freezedetect.freeze_end: 9\n";
    expect(fails(await frames.run({ ...setup(), run: fake(stderr) }))[0].message).toMatch(/stands still for 8 s/);
    const voiced = setup({ audio: [{ clipId: "vo", role: "narration", at: 11, duration: 8, media: "m.wav" }] });
    expect(fails(await frames.run({ ...voiced, run: fake(stderr) }))).toHaveLength(0);
  });
  test("nothing to measure: skipped", async () => {
    const { plan, state } = doc();
    expect((await frames.run({ plan, state, run: fake("") })).skipped).toBeTruthy();
  });
});

// ── 9 audio ──
describe("audio", () => {
  const map = speechMap([{ from: 10, to: 40 }], { markList: [] }); // 30 s without a breath: music the Assistant played
  const bed = { clipId: "music-bed", role: "music", at: 0, duration: 60, media: "bed.flac", volume: 1 };
  const twin = (music) => ({ clipId: "vres", role: "voice", at: 5, duration: 20, media: "media/t1.mp4", in: 5, volume: 1, ...(music ? { music: true } : {}) });
  test("the bed under the take's own music fails; marked music: true, it passes", async () => {
    const a = takeAsset();
    const bad = doc({ layers: [mediaLayer("vid", a, { at: 5, inPoint: 5, duration: 20 })], audio: [bed, twin(false)] });
    expect(takeMusicSpans(bad.plan, bad.state, new Map([["t1", map]]))[0]).toMatchObject({ start: 10, end: 25, clip: "vres" });
    expect(fails(await audio.run({ ...bad, speech: new Map([["t1", map]]) }))[0].message).toMatch(/bed plays under the take's own music for 15 s/);
    const good = doc({ layers: [mediaLayer("vid", a, { at: 5, inPoint: 5, duration: 20 })], audio: [bed, twin(true)] });
    expect(fails(await audio.run({ ...good, speech: new Map([["t1", map]]) }))).toHaveLength(0);
  });
  test("loudness off target, a true peak over -1 dBTP and a full-scale peak fail", async () => {
    const stderr = "Summary:\n  Integrated loudness:\n    I:         -18.0 LUFS\n  Loudness range:\n    LRA:   6 LU\n  True peak:\n    Peak:       -0.2 dBFS\n[Parsed_astats_1] Peak level dB: 0.000000\n";
    const { plan, state } = doc({ audio: [bed] });
    const msgs = fails(await audio.run({ plan, state, media: { mix: "/x/mix.m4a" }, run: async () => ({ code: 0, stdout: "", stderr }) })).map(f => f.message).join(" | ");
    expect(msgs).toMatch(/loudness -18 LUFS/);
    expect(msgs).toMatch(/true peak -0\.2/);
    expect(msgs).toMatch(/full scale/);
  });
});

// ── 10 privacy ──
describe("privacy", () => {
  test("a letter-prefixed invoice number is an ID, not a phone number (CRC-202611-0345)", () => {
    expect(privateIn("Invoice CRC-202611-0345 due Friday")).toEqual([]);
    expect(privateIn("Ticket UI-2026-0041 opened")).toEqual([]);
    expect(privateIn("INV#2026-0012-77")).toEqual([]);
    expect(privateIn("chrome 101200 2 8")).toEqual([]); // a resource table's columns (s04b result-memory)
  });
  test("phone numbers, sip, addresses, IPs and names are still caught", () => {
    expect(privateIn("Call me on 98765 43210").map(h => h.kind)).toEqual(["phone"]);
    expect(privateIn("+91 98450 12345").map(h => h.kind)).toEqual(["phone"]);
    expect(privateIn("sip:owner@example.org").map(h => h.kind)).toContain("sip");
    expect(privateIn("mail jane.doe@corp.io").map(h => h.kind)).toEqual(["email"]);
    expect(privateIn("sam.demo@mail.test").map(h => h.kind)).toEqual(["email"]);
    process.env.STUDIO_DEMO_EMAILS = "sam.demo@mail.test";
    try {
      expect(privateIn("sam.demo@mail.test")).toEqual([]);
      expect(privateIn("samxdemo@mail.test")).toEqual([]); // an OCR misread of the demo mailbox
    } finally { delete process.env.STUDIO_DEMO_EMAILS; }
    expect(privateIn("alex@example.com")).toEqual([]);
    expect(privateIn("host 192.168.1.42").map(h => h.kind)).toEqual(["ip"]);
    expect(privateIn("Signed in as Ravi", ["ravi"]).map(h => h.kind)).toEqual(["name"]);
    expect(privateIn("2026-12-09 19:21:59")).toEqual([]);
  });
  test("tesseract TSV lines and the OCR gate over proxies (fake ffmpeg + tesseract)", async () => {
    const tsv = "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n5\t1\t1\t1\t1\t1\t10\t10\t50\t20\t90\tCall\n5\t1\t1\t1\t1\t2\t70\t10\t90\t20\t90\t98765-43210\n5\t1\t2\t1\t1\t1\t10\t50\t90\t20\t90\tCRC-202611-0345\n";
    expect(parseTsv(tsv).map(l => l.text)).toEqual(["Call 98765-43210", "CRC-202611-0345"]);
    const a = takeAsset();
    const { plan, state } = doc({ layers: [mediaLayer("c1", a, { duration: 1 })] });
    const run = async (cmd, args) => {
      if (cmd === "ffmpeg") { const out = args.at(-1); for (const n of [1, 2]) await writeFile(out.replace("%05d", String(n).padStart(5, "0")), "png"); return { code: 0, stdout: "", stderr: "" }; }
      return { code: 0, stdout: tsv, stderr: "" };
    };
    const r = await privacy.run({ plan, state, media: { proxies: new Map([[a.media, "/x/p.mp4"]]) }, run });
    expect(fails(r).map(f => f.data.kind)).toEqual(["phone", "phone"]);
    expect(r.findings.some(f => /CRC/.test(f.message))).toBe(false);
  });
  test("similarity matches Python difflib's ratio closely enough for the demo-account rule", () => {
    expect(similarity("samxdemo", "sam.demo")).toBeGreaterThanOrEqual(0.7);
    expect(similarity("priyanka.appmage", "sam.demo")).toBeLessThan(0.7);
  });
});

// ── the gate ──
describe("runQa", () => {
  test("fail blocks, skip is explicit, the report text lists each check", async () => {
    const a = takeAsset();
    const { plan, state } = doc({ layers: [mediaLayer("c1", a, { camera: [{ t: 0, zoom: 1.9, x: 0.5, y: 0.5 }] })] });
    const report = await runQa({ plan, state, engine: { actual: "x", expected: "x" } });
    expect(report.pass).toBe(false);
    expect(report.checks.find(c => c.id === "camera").status).toBe("fail");
    expect(report.checks.find(c => c.id === "replies").status).toBe("skip");
    expect(report.checks.find(c => c.id === "engine").status).toBe("pass");
    expect(blockers(report)).toContain("camera: 1 failing");
    expect(reportText(report)).toMatch(/FAIL\s+camera/);
  });
  test("a check that throws is an error that blocks, not a pass", async () => {
    const { plan, state } = doc();
    plan.audio = 5; // not a list: the narration check throws
    const report = await runQa({ plan, state, only: ["narration"] });
    expect(report.checks[0].status).toBe("error");
    expect(report.pass).toBe(false);
    expect(blockers(report)[0]).toMatch(/^narration: the check threw/);
  });
});

describe("speech helpers", () => {
  test("silencedetect output -> sound intervals", () => {
    expect(parseSound("silence_start: 1.5\nsilence_end: 3.2\nsilence_start: 8\n", 10)).toEqual([{ from: 0, to: 1.5 }, { from: 3.2, to: 8 }]);
  });
  test("take events move onto the video clock", () => {
    const ev = eventsOnVideoClock([{ t: 2000, type: "windows" }], { baseTimeMonotonicNs: 1e9 });
    expect(ev[0].v).toBeCloseTo(1);
  });
});

describe("scope after a take", () => {
  test("a scene's gate keeps its own findings and drops another scene's, even inside its time range", async () => {
    const { inScope } = await import("../src/server/qa/QaGate.js");
    const findings = [
      { message: "mine", at: 10, scene: "a" },
      { message: "neighbour's clip starting inside my span", at: 12, scene: "b" },
      { message: "a script line of another scene", at: null, scene: "c" },
      { message: "global", at: null, scene: null },
      { message: "unplaced, outside the span", at: 30, scene: null },
    ];
    expect(findings.filter(f => inScope(f, { scene: "a", range: { from: 0, to: 20 } })).map(f => f.message)).toEqual(["mine", "global"]);
    expect(findings.filter(f => inScope(f, {})).length).toBe(5);
  });
});

// ── 6b UI epoch (looks.epoch) ──
describe("look: UI epoch", () => {
  const epoch = { at: "2026-12-10T12:53:52Z", commit: "a4b5cc92", why: "orb in the panel", panel: [[0, 0, 1, 0.045]], takes: { t1: { startedAt: "2026-12-09T10:00:00Z", current: false } } };
  const run = (cam, ep = epoch) => { const a = takeAsset("t1", { look: { id: "x", theme: "dark" } }); const { plan, state } = doc({ assets: [a], layers: [mediaLayer("c1", a, { camera: cam })] }); return look.run({ plan, state, looks: { default: { theme: "dark" }, epoch: ep } }); };
  test("an older take showing the panel fails, naming a crop when the clip has no camera", () => {
    const f = fails(run(undefined));
    expect(f).toHaveLength(1);
    expect(f[0].message).toMatch(/predates the UI epoch a4b5cc92/);
    expect(f[0].message).toMatch(/reframe: crop it below the panel .*"zoom": 1\.06/);
  });
  test("a camera that shows the panel names a retake; one below it passes", () => {
    expect(fails(run([{ t: 0, zoom: 1.4, x: 0.5, y: 0.3 }]))[0].message).toMatch(/retake, or move every camera key's view below y 0\.045/);
    expect(fails(run([{ t: 0, zoom: 1.06, x: 0.5, y: 0.528 }]))).toHaveLength(0);
  });
  test("a current take, an unknown take or no epoch passes", () => {
    expect(fails(run(undefined, { ...epoch, takes: { t1: { current: true } } }))).toHaveLength(0);
    expect(fails(run(undefined, { ...epoch, takes: {} }))).toHaveLength(0);
    expect(fails(run(undefined, null))).toHaveLength(0);
  });
});
