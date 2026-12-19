// Review findings and the narration listen-back: the checks an editor did by eye on the v1 demo.
import { describe, test, expect } from "bun:test";
import { parseIntervals, reviewFindings, onScreen, contactSheetArgs } from "../src/server/render/Review.js";
import { compareTranscript } from "../src/server/render/AudioTrim.js";

const media = (id, at, duration) => ({ type: "media", clipId: id, trackId: "v", at, duration });
const overlay = (id, at, duration, template) => ({ type: "overlay", clipId: id, trackId: "o", at, duration, template });
const voice = (id, at, duration) => ({ role: "narration", clipId: id, at, duration });
const plan = (layers, audio = [], duration = 20) => ({ duration, layers, audio });

describe("ffmpeg detector logs", () => {
  test("black, freeze and silence intervals, including one still open at the end", () => {
    expect(parseIntervals("[blackdetect @ 0x1] black_start:0 black_end:1.25 black_duration:1.25", "black")).toEqual([{ s: 0, e: 1.25 }]);
    const freeze = "lavfi.freezedetect.freeze_start: 3.5\nlavfi.freezedetect.freeze_duration: 2\nlavfi.freezedetect.freeze_end: 5.5\nlavfi.freezedetect.freeze_start: 18";
    expect(parseIntervals(freeze, "freeze")).toEqual([{ s: 3.5, e: 5.5 }, { s: 18, e: null }]);
    expect(parseIntervals("silence_start: -0.01\nsilence_end: 2.2 | silence_duration: 2.2", "silence")).toEqual([{ s: 0, e: 2.2 }]);
  });
});

describe("review findings", () => {
  const base = [media("files", 0, 6), media("settings", 6, 6), media("tasks", 12, 8)];

  test("a frozen app is a warning naming its clip; a still title card is not", () => {
    const p = plan([...base, overlay("end", 16, 4, "end-card")]);
    const r = reviewFindings(p, { duration: 20, freeze: [{ s: 12.2, e: 15.4 }, { s: 16.1, e: null }], black: [], silence: [] });
    expect(r.warnings.map(w => [w.kind, w.clip])).toEqual([["frozen", "tasks"]]);
    expect(r.warnings[0].message).toContain("loading screen");
  });

  test("a label that outlives its scene and overlays on screen together", () => {
    const p = plan([...base, overlay("l-files", 4, 3.2, "lower-third"), overlay("l-settings", 6.5, 2, "lower-third")]);
    const kinds = reviewFindings(p, { duration: 20 }).warnings.map(w => `${w.kind}:${w.clip ?? ""}`);
    expect(kinds).toContain("outlives-scene:l-files");
    expect(kinds).toContain("overlap:");
  });

  test("narration talking over itself, or past the scene it is about", () => {
    const p = plan(base, [voice("n1", 0.5, 4), voice("n2", 4.2, 3), voice("n3", 12.4, 3)]);
    const r = reviewFindings(p, { duration: 20, anchors: [{ clip: "n2", target: "files" }, { clip: "n3", target: "tasks" }] });
    expect(r.warnings.map(w => `${w.kind}:${w.clip}`)).toEqual(["narration-overlap:n2", "narration-outlives-scene:n2"]);
    expect(r.info.some(i => i.kind === "no-voice")).toBe(true); // 15.4 -> 20 without narration
  });

  test("short black blips are only info; long black is a warning with where it happened", () => {
    const r = reviewFindings(plan(base), { duration: 20, black: [{ s: 5.9, e: 6.3 }, { s: 8, e: 9 }] });
    expect(r.info.map(i => i.kind)).toContain("black");
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0].message).toContain("during clip settings");
    expect(onScreen(plan(base), 6).clip).toBe("settings");
  });

  test("contact sheet samples the middle of each slot and can drop timestamps", () => {
    const args = contactSheetArgs("in.mp4", "out.png", { duration: 90, count: 36 });
    expect(args.join(" ")).toContain("fps=1/2.5000:start_time=1.2500");
    expect(args.join(" ")).toContain("tile=6x6");
    expect(contactSheetArgs("in.mp4", "out.png", { duration: 90, timestamps: false }).join(" ")).not.toContain("drawtext");
  });
});

describe("narration listen-back", () => {
  test("a style direction read aloud is caught (the v1 demo bug)", () => {
    const r = compareTranscript("This is AppMageOS: a desktop operating system built around AI.",
      "Energetic product trailer narrator, brisk pace. This is AppMageOS, a desktop operating system built around AI.");
    expect(r.ok).toBe(false);
    expect(r.extra).toEqual(["energetic", "product", "trailer", "narrator", "brisk", "pace"]);
  });

  test("recognizer spelling differences are not mismatches", () => {
    expect(compareTranscript("This is AppMageOS: built around AI, from the core up.", "This is App Mage OS built around A.I. from the core up").ok).toBe(true);
    expect(compareTranscript("It opens 3 apps.", "It opens three apps.").ok).toBe(true);
    // b4 2026-12-11: the recognizer writes American plurals; "colours" was counted as a missing word
    expect(compareTranscript("Themes are just colours.", "Themes are just colors.")).toMatchObject({ ok: true, extra: [], missing: [] });
  });

  test("skipped script is caught", () => {
    const r = compareTranscript("Search finds apps, files and settings as you type, and the dock shows live window previews.", "Search finds apps, files and settings as you type.");
    expect(r.ok).toBe(false);
    expect(r.missing.slice(0, 3)).toEqual(["and", "the", "dock"]);
  });
});

test("the service accepts a transcript that matches the caption wording instead of the spoken words", async () => {
  const { default: StudioService } = await import("../src/server/services/StudioService.js");
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { spawnSync } = await import("node:child_process");
  if (spawnSync("ffmpeg", ["-version"]).status !== 0) return;
  const dir = await mkdtemp("/tmp/studio-verify-");
  const wav = `${dir}/v.wav`;
  spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=f=300:d=0.5", wav]);
  const svc = Object.create(StudioService.prototype);
  const ai = { transcribeAudio: async () => ({ text: "Try it at os.appmage.online.", model: "stt" }) };
  expect((await svc.verifySpeech(ai, wav, "Try it at os dot appmage dot online.", "Try it at os.appmage.online.")).ok).toBe(true);
  expect((await svc.verifySpeech(ai, wav, "Try it at os dot appmage dot online.")).ok).toBe(false);
  expect((await svc.verifySpeech({}, wav, "x")).ok).toBe(null);
  await rm(dir, { recursive: true, force: true });
});

test("pacing findings: a move before the shot settles, a whip zoom, soft upscaling, a short shot, an unreadable label", () => {
  const cam = (...k) => ({ camera: k.map(([t, zoom, x, y]) => ({ t, zoom, x, y })) });
  const p = { duration: 20, format: { width: 1920, height: 1080 }, audio: [], layers: [
    { ...media("a", 0, 6), motion: cam([0, 1, .5, .5], [0.3, 2.4, .5, .3]) },
    { ...media("b", 6, 1.5) },
    { ...media("c", 7.5, 12.5), motion: cam([0, 1, .5, .5], [1, 1, .5, .5], [3, 1.4, .5, .45]) },
    { ...overlay("l", 8, 1.5, "lower-third"), params: { text: "Live window previews", detail: "Rendered by the compositor, in real time" } },
  ] };
  const w = reviewFindings(p, { duration: 20, sources: { a: { width: 1920, height: 1080 }, c: { width: 1920, height: 1080 } } }).warnings;
  const kinds = w.map(x => `${x.kind}:${x.clip}`);
  expect(kinds).toEqual(expect.arrayContaining(["early-move:a", "fast-move:a", "soft:a", "short-shot:b", "unreadable:l"]));
  expect(kinds.filter(k => k.endsWith(":c"))).toEqual([]); // settled, slow, 1.4x: fine
});

test("a line or label that runs on into the next shot of the same take is still on its scene", () => {
  const take = (id, at, duration, media) => ({ ...media_(id, at, duration), media });
  function media_(id, at, duration) { return { type: "media", clipId: id, trackId: "v", at, duration }; }
  const p = { duration: 20, layers: [take("ask", 0, 4, "m/assistant.mp4"), take("perm", 4, 4, "m/assistant.mp4"), take("set", 8, 6, "m/settings.mp4"),
    { type: "overlay", clipId: "l", trackId: "o", at: 3, duration: 3, template: "lower-third", params: { text: "Asks" } }], audio: [{ role: "narration", clipId: "n", at: 1, duration: 6 }] };
  const r = reviewFindings(p, { duration: 20, anchors: [{ clip: "n", target: "ask" }] });
  expect(r.warnings.filter(w => ["outlives-scene", "narration-outlives-scene"].includes(w.kind))).toEqual([]);
  p.audio[0].duration = 8.5; // now it talks over the Settings take
  expect(reviewFindings(p, { duration: 20, anchors: [{ clip: "n", target: "ask" }] }).warnings.map(w => w.kind)).toContain("narration-outlives-scene");
});

test("a dip straddling a cut is a transition, not an overlay overlapping or outliving its scene", () => {
  const p = plan([media("a", 0, 6), media("b", 6, 6), overlay("logo", 0, 4, "logo-reveal"), overlay("dip-b", 5.4, 1.2, "dip"), overlay("dip-a", 3.4, 1.2, "dip")]);
  expect(reviewFindings(p, { duration: 12 }).warnings).toEqual([]);
});

// Seen in the first live render of the presentation toolkit (STUDIO-reel): a push and a zoom-through were
// flagged as eight pacing faults (their 0.6 s tail/head layers taken for shots), the synthetic cursor was
// "fighting" a lower third, and brand chapter cards were not counted as cards.
test("a transition's tail and head are the join, not short shots; the cursor is drawn on the shot; brand cards are cards", () => {
  const cam = (...k) => ({ camera: k.map(([t, zoom, x, y]) => ({ t, zoom, x, y })) });
  const join = (id, at, part) => ({ ...media(`${id}~${part}`, at, 0.7), transitionOf: { plugin: "zoom-through", from: "a", to: "b", part },
    motion: cam([0, 1, .5, .5], [0.7, 2.2, .5, .45]) });
  const p = { duration: 20, format: { width: 1920, height: 1080 }, audio: [], layers: [
    media("a", 0, 8), media("b", 8, 8), join("a", 7.65, "out"), join("b", 7.65, "in"),
    { ...overlay("a-cursor", 0, 8), trackId: "cursor" },
    { ...overlay("lt", 1, 3.5, "brand-lower-third"), params: { text: "Files", detail: "Staged on a laptop" } },
    { ...overlay("ch", 16, 4, "brand-chapter"), params: { title: "Sound", subtitle: "Ducked music" } },
  ] };
  const sources = { a: { width: 1920, height: 1080 }, b: { width: 1920, height: 1080 }, "a~out": { width: 1920, height: 1080 }, "b~in": { width: 1920, height: 1080 } };
  expect(reviewFindings(p, { duration: 20, sources }).warnings).toEqual([]);
  // the brand chapter card is read like a chapter card: too many words for its hold is still a finding
  p.layers[6].params.subtitle = "Ducked music, automatic clicks, whooshes and pops, and a two-pass master";
  expect(reviewFindings(p, { duration: 20, sources }).warnings.map(w => `${w.kind}:${w.clip}`)).toEqual(["unreadable:ch"]);
  // a real label over the lower third still fights it
  p.layers.push({ ...overlay("lt2", 2, 2, "brand-lower-third"), params: { text: "x" } });
  expect(reviewFindings(p, { duration: 20, sources }).warnings.map(w => w.kind)).toContain("overlap");
});

// Reviewing a 3:45 render ran two full decodes one after the other on two threads (~40 s) and
// the RPC gave up at 30 s every time (2026-12-04). The measurement is kept beside the render
// (a render never changes), and the decoder uses more of the machine.
test("a render is measured once: a second review reuses the measurement", async () => {
  const { measureRender, decodeThreads } = await import("../src/server/render/Review.js");
  const { mkdtemp } = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = await mkdtemp(path.join(os.tmpdir(), "studio-review-"));
  const calls = [];
  const run = async (cmd, args) => { calls.push(args); return { code: 0, stderr: "[blackdetect @ 0x1] black_start:0 black_end:0.5 black_duration:0.5\n" }; };
  const first = await measureRender({ file: "/r/a.mp4", cacheFile: path.join(dir, "a.measure.txt"), run, threads: 6 });
  const second = await measureRender({ file: "/r/a.mp4", cacheFile: path.join(dir, "a.measure.txt"), run, threads: 6 });
  expect(calls.length).toBe(1);
  expect(calls[0]).toContain("6");
  expect(second.stderr).toBe(first.stderr);
  expect(second.cached).toBe(true);
  // A failed measurement is not kept.
  const failing = async () => ({ code: 1, stderr: "boom" });
  expect((await measureRender({ file: "/r/b.mp4", cacheFile: path.join(dir, "b.measure.txt"), run: failing, threads: 2 })).code).toBe(1);
  expect((await measureRender({ file: "/r/b.mp4", cacheFile: path.join(dir, "b.measure.txt"), run, threads: 2 })).cached).toBeFalsy();
  expect(decodeThreads(12)).toBe(6);
  expect(decodeThreads(2)).toBe(2);
});

// The first review of a 5-minute render outlasted the 30 s private-RPC deadline even with the
// measurement cached afterwards (2026-12-04). The decode now runs once in the background; a call
// that cannot finish in time answers "pending", and the next call joins the same work.
test("review work past the deadline answers pending and is joined, not restarted", async () => {
  const { boundedWork } = await import("../src/server/render/Review.js");
  const inflight = new Map();
  let starts = 0, finish;
  const start = () => { starts++; return new Promise((resolve) => { finish = resolve; }); };
  const first = await boundedWork({ key: "r1", inflight, start, waitMs: 10 });
  expect(first.pending).toBe(true);
  const second = await boundedWork({ key: "r1", inflight, start, waitMs: 10 });
  expect(second.pending).toBe(true);
  expect(starts).toBe(1);
  finish("measured");
  const third = await boundedWork({ key: "r1", inflight, start, waitMs: 10 });
  expect(third).toEqual({ pending: false, value: "measured" });
  expect(inflight.size).toBe(0);
  const failing = await boundedWork({ key: "r2", inflight, start: () => Promise.reject(new Error("bad")), waitMs: 10 }).catch((e) => e);
  expect(String(failing.message)).toMatch(/bad/u);
  expect(inflight.size).toBe(0);
});

test("compareTranscript: numbers and British/American spellings are the same words", () => {
  expect(compareTranscript("More than fourteen hundred things", "More than 1,400 things").ok).toBe(true);
  expect(compareTranscript("whole organisations use the same catalogue", "whole organizations use the same catalog").ok).toBe(true);
  expect(compareTranscript("twenty-five apps and three hundred and two tools", "25 apps and 302 tools").ok).toBe(true);
});
