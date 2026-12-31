// QA gate checks added after a preview of 2026-12-10, each found passing a fault the gate missed:
// a caption's last word gone as it was said, Spark cut by the frame, a reply heard twice, the bed silenced over
// speech, and a diagram on plain black. Each test holds the bad case.
import { describe, expect, test } from "bun:test";
import { lastword } from "../src/server/qa/checks/lastword.js";
import { duplicates } from "../src/server/qa/checks/duplicates.js";
import { backdrop, backdropOf } from "../src/server/qa/checks/backdrop.js";
import { bed, bedSilences } from "../src/server/qa/checks/bed.js";
import { spark, judgeSpark } from "../src/server/qa/checks/spark.js";
import { findSpark } from "../src/server/qa/sparkDetect.js";
import { parsePpm } from "../src/server/qa/media.js";

const takeAsset = (id = "t1") => ({ id, kind: "video", media: `media/${id}.mp4`, facts: { duration: 60, width: 1920, height: 1080, take: { markList: [], outputs: [{ name: "V", width: 1920, height: 1080 }] } } });
const mediaLayer = (id, asset, { at = 0, inPoint = 0, duration = 10, camera = [], volume = 0, hasAudio = true } = {}) => ({
  clipId: id, trackId: "video", trackIndex: 0, at, duration, type: "media", mediaKind: "video", media: asset.media, in: inPoint, fit: "contain", focus: { x: 0.5, y: 0.5 },
  motion: { box: { x: 0, y: 0, w: 1, h: 1 }, keyframes: [], camera }, hasAudio, volume });
const doc = ({ layers = [], audio = [], assets = [takeAsset()], duration = 60, scenes = [{ id: "s1", start: 0 }] } = {}) => ({
  plan: { documentId: "d", format: { id: "wide", width: 1920, height: 1080 }, fps: 30, duration, layers, audio, cues: [], scenes },
  state: { revision: "r", document: { id: "d" }, assets: { assets } } });
const fails = r => (r.findings ?? []).filter(f => f.severity === "fail");
const caption = (i, at, duration, words) => ({ clipId: `caption-${i}`, trackId: "captions", type: "overlay", template: "caption-karaoke", at, duration, params: { text: words.map(w => w.w).join(" "), words } });

describe("last word on screen", () => {
  const words = [{ w: "Make", s: 0.1, e: 0.4 }, { w: "it", s: 0.4, e: 0.6 }, { w: "dark.", s: 0.6, e: 1.0 }];
  test("a caption that ends 0.25 s after its last word is heard fails; 0.4 s passes", () => {
    const short = fails(lastword.run(doc({ layers: [caption(1, 10, 1.25, words)] })));
    expect(short).toHaveLength(1);
    expect(short[0].message).toMatch(/"dark" .* 0\.25 s after it is heard/);
    expect(fails(lastword.run(doc({ layers: [caption(1, 10, 1.4, words)] })))).toHaveLength(0);
  });
  test("the next caption replacing it early fails even when its own layer runs long", () => {
    const r = fails(lastword.run(doc({ layers: [caption(1, 10, 2, words), caption(2, 11.1, 1.5, words)] })));
    expect(r[0].message).toMatch(/next caption replaces it/);
  });
});

describe("duplicate speech", () => {
  const a = takeAsset();
  const twin = (at, inPoint, duration) => ({ clipId: `vo-${at}`, role: "narration", media: a.media, at, in: inPoint, duration, volume: 1 });
  const speech = new Map([["t1", { person: [], assistant: [{ from: 20, to: 26 }] }]]);
  test("a picture clip with its sound and a voice twin of the same reply fail", () => {
    const { plan, state } = doc({ layers: [mediaLayer("pic", a, { at: 0, inPoint: 18, duration: 10, volume: 1 })], audio: [twin(30, 19, 8)] });
    const r = fails(duplicates.run({ plan, state, speech }));
    expect(r).toHaveLength(1);
    expect(r[0].message).toMatch(/heard twice: pic \(picture\) and vo-30 \(sound\)/);
  });
  test("a muted picture clip with its twin passes; twins of different stretches pass", () => {
    const { plan, state } = doc({ layers: [mediaLayer("pic", a, { inPoint: 18, duration: 10, volume: 0 })], audio: [twin(0, 19, 3), twin(5, 23, 3)] });
    expect(fails(duplicates.run({ plan, state, speech }))).toHaveLength(0);
  });
});

describe("blank backdrop", () => {
  const diagram = (theme) => ({ clipId: "s1.design", trackId: "gfx", type: "overlay", template: "diagram", at: 0, duration: 8, params: { theme } });
  test("a transparent diagram with no picture under it warns; a whiteboard does not", () => {
    const warn = backdrop.run(doc({ layers: [diagram("transparent")], duration: 8 })).findings;
    expect(warn[0].severity).toBe("warn");
    expect(warn[0].message).toMatch(/plain black for 8 s/);
    expect(backdrop.run(doc({ layers: [diagram("whiteboard")], duration: 8 })).findings).toHaveLength(0);
  });
  test("a page on the near-black brand ink is plain black; a picture under the overlay is fine", () => {
    const page = "<style>:root { --brand-ink: #08090c; } html, body { margin: 0; background: var(--brand-ink); }</style>";
    expect(backdropOf({ params: {} }, page)).toBe("black");
    expect(backdropOf({ params: {} }, "<style>html, body { background: #f4f1ea; }</style>")).toBe("own");
    const a = takeAsset();
    const covered = doc({ layers: [diagram("transparent"), mediaLayer("pic", a, { duration: 8 })], duration: 8 });
    expect(backdrop.run(covered).findings).toHaveLength(0);
  });
});

describe("bed presence", () => {
  const bedClip = { clipId: "music-bed", role: "music", media: "media/bed.mp3", at: 0, duration: 60, loop: true, volume: 1 };
  const marked = { clipId: "reply-vo", role: "narration", media: "media/t1.mp4", at: 20, duration: 12, volume: 1, music: true };
  test("the bed silenced over a stretch the mix measures as speech fails", async () => {
    const { plan, state } = doc({ audio: [bedClip, marked] });
    expect(bedSilences(plan).map(s => [s.from, s.to])).toEqual([[20, 32]]);
    const run = async () => ({ code: 0, stdout: Array.from({ length: 100 }, (_, i) => `lavfi.astats.Overall.RMS_level=${i % 4 === 0 ? -60 : -25}`).join("\n"), stderr: "" });
    const r = await bed.run({ plan, state, media: { mix: "/x/mix.m4a" }, run });
    expect(fails(r)[0].message).toMatch(/bed is silent for 12 s \(a clip marked music\) but no music is heard/);
  });
  test("the bed silenced over real take music passes", async () => {
    const { plan, state } = doc({ audio: [bedClip, marked] });
    const run = async () => ({ code: 0, stdout: Array.from({ length: 100 }, (_, i) => `lavfi.astats.Overall.RMS_level=${-24 - (i % 3)}`).join("\n"), stderr: "" });
    expect((await bed.run({ plan, state, media: { mix: "/x/mix.m4a" }, run })).findings).toHaveLength(0);
  });
  test("a film with no music bed fails (for an everyday video it is a note: qa-rules.test.js)", async () => {
    expect(fails(await bed.run(doc({ audio: [marked] })))[0].message).toMatch(/no music bed/);
  });
  test("without a mix, the speech map decides: no take music under the silence fails", async () => {
    const { plan, state } = doc({ audio: [bedClip, marked] });
    const r = await bed.run({ plan, state, speech: new Map([["t1", { music: [] }]]) });
    expect(fails(r)).toHaveLength(1);
  });
});

describe("Spark in view", () => {
  const a = takeAsset();
  const found = { box: { x: 0.79, y: 0.47, w: 0.095, h: 0.14 }, edge: false };
  test("a 1.4x camera centred on the middle cuts Spark at the right; no zoom keeps it whole", () => {
    const zoomed = doc({ layers: [mediaLayer("take", a, { duration: 10, camera: [{ t: 0, zoom: 1.4, x: 0.5, y: 0.36 }] })] });
    const samples = [0.5, 1.5, 2.5].map(t => ({ clip: "take", t, found }));
    const r = judgeSpark(zoomed.plan, zoomed.state, samples);
    expect(r).toHaveLength(1);
    expect(r[0].message).toMatch(/cuts off \d+% of Spark for 3 s in take/);
    const plain = doc({ layers: [mediaLayer("take", a, { duration: 10 })] });
    expect(judgeSpark(plain.plan, plain.state, samples)).toHaveLength(0);
  });
  test("a zoom that leaves Spark wholly out of the frame passes; Spark half off the desktop fails", () => {
    const left = doc({ layers: [mediaLayer("take", a, { duration: 10, camera: [{ t: 0, zoom: 1.4, x: 0.2, y: 0.3 }] })] });
    expect(judgeSpark(left.plan, left.state, [{ clip: "take", t: 1, found }])).toHaveLength(0);
    const plain = doc({ layers: [mediaLayer("take", a, { duration: 10 })] });
    expect(judgeSpark(plain.plan, plain.state, [{ clip: "take", t: 1, found: { ...found, x: 0.95, edge: true } }])[0].message).toMatch(/partly off the desktop/);
  });
  test("in a render, a Spark at the frame's edge fails", async () => {
    const r = await spark.run({ ...doc(), sparkSamples: [{ clip: null, t: 12, found: { ...found, edge: true } }] });
    expect(fails(r)).toHaveLength(1);
  });
  test("the detector finds a violet body round a dark face and ignores a thin violet border", () => {
    const W = 120, H = 80, data = Buffer.alloc(W * H * 3, 40);
    const put = (x, y, rgb) => data.set(rgb, (y * W + x) * 3);
    for (let x = 0; x < W; x++) { put(x, 0, [124, 92, 214]); put(x, H - 1, [124, 92, 214]); }
    for (let y = 30; y < 45; y++) for (let x = 90; x < 101; x++) put(x, y, (x > 92 && x < 98 && y > 33 && y < 40) ? [2, 0, 4] : [100, 72, 170]);
    const r = findSpark({ width: W, height: H, data });
    expect(r.edge).toBe(false);
    expect(Math.round(r.box.x * W)).toBe(90);
    expect(Math.round(r.box.w * W)).toBe(11);
    const ppm = parsePpm(Buffer.concat([Buffer.from(`P6\n${W} ${H}\n255\n`), data]));
    expect(ppm.width).toBe(W);
  });
});

import { capture } from "../src/server/qa/checks/capture.js";
describe("capture format", () => {
  const a = takeAsset();
  const probe = (w, h, r) => async () => ({ code: 0, stdout: JSON.stringify({ streams: [{ width: w, height: h, avg_frame_rate: r }] }), stderr: "" });
  const input = run => ({ ...doc({ layers: [mediaLayer("take", a)] }), expected: { capture: { width: 1920, height: 1080, fps: 30 } }, takeFiles: new Map([["t1", "/x/take.mp4"]]), run });
  test("a take recorded at 60 fps or 1536x864 fails; 1920x1080 at 30 passes", async () => {
    expect(fails(await capture.run(input(probe(1920, 1080, "60/1"))))[0].message).toMatch(/60 fps \(want 30\)/);
    expect(fails(await capture.run(input(probe(1536, 864, "30/1"))))[0].message).toMatch(/1536x864 \(want 1920x1080\)/);
    expect(fails(await capture.run(input(probe(1920, 1080, "30000/1001"))))).toHaveLength(0);
  });
  test("without an expected format it is skipped, not passed", async () => {
    expect((await capture.run({ ...input(probe(1, 1, "1/1")), expected: {} })).skipped).toBeTruthy();
  });
});
