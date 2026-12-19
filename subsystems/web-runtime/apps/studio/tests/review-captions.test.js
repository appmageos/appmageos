// Review of long-v3.2 chapter 01 (2026-12-10): captions follow what is heard; redactions are frosted boxes.
import { test, expect } from "bun:test";
import { alignSays, sayLength } from "../src/server/render/AudioTrim.js";
import { takeLines, makeCues } from "../src/server/engine/Compiler.js";
import { redactRegion } from "../src/server/render/FfmpegGraph.js";

const take = (says) => ({ id: "t", facts: { take: { markList: says.map(([v, text, heardAt, heardUntil]) => ({ kind: "say", v, data: { text, ...(heardAt !== undefined ? { heardAt, heardUntil } : {}) } })) } } });

test("a heard line ends when its words are said, not when the reply after it does", () => {
  const [m] = alignSays([{ kind: "say", v: 10, data: { text: "Now like a Mac." } }], [{ s: 10.2, e: 11.4 }, { s: 12.0, e: 16.5 }]);
  expect(m.data.heardUntil).toBeLessThanOrEqual(10.2 + sayLength("Now like a Mac.") + 1e-6);
});

test("an indexed take captions only heard lines; the wake word joins its request, once", () => {
  const t = take([[1, "Hey AppMage.", 1.1, 1.9], [2.2, "Switch to dark mode.", 2.3, 4], [10, "Hey AppMage."], [11, "Make the text bigger."]]);
  const seen = new Set();
  const a = takeLines(t, 0, 8, seen);
  expect(a.map(l => l.text)).toEqual(["Hey AppMage. Switch to dark mode."]);
  expect(takeLines(t, 0, 8, seen)).toEqual([]); // a second clip over the same words: no second caption
  expect(takeLines(t, 9, 5, new Set())).toEqual([]); // unheard lines: no caption
});

test("a wake word joins a request that starts 4.1 s later (a slow listening panel)", () => {
  const t = take([[2.99, "Hey AppMage", 2.99, 3.9], [7.98, "Email last month's invoices to my accountant Meera.", 7.98, 14.16]]);
  expect(takeLines(t, 0, 20, new Set()).map(l => l.text)).toEqual(["Hey AppMage. Email last month's invoices to my accountant Meera."]);
});

test("a wake word whose request is cut out of the clip is not captioned", () => {
  const t = take([[1, "Hey AppMage.", 1.1, 1.9], [2.2, "Switch to dark mode.", 2.3, 4]]);
  expect(takeLines(t, 0, 2.1, new Set())).toEqual([]);
});

test("a redaction is a soft blurred box over the region, only while it is set", () => {
  const graph = []; let head = "[0:v]", parts = [], k = 0;
  const b = { add: (...f) => parts.push(...f), label() { const l = `c${k++}`; graph.push(`${head}${parts.join(",")}[${l}]`); head = `[${l}]`; parts = []; return l; }, restart(h, f) { head = h; parts = [f]; } };
  redactRegion(b, { x: 100, y: 50, w: 300, h: 30, from: 2, to: 5, frameW: 1920, frameH: 1080 }, "a", graph);
  const g = graph.join(";") + parts.join(",");
  expect(g).not.toContain("delogo");
  expect(g).toContain("gblur");
  expect(g).toMatch(/overlay=\d+:\d+:format=auto:enable='between\(t,2,5\)'/);
});

import { inClip } from "../src/server/engine/Compiler.js";
import { styleCues } from "../src/server/engine/CaptionStyles.js";

test("the last word is captioned when the aligner puts its end just past the file's length", () => {
  expect(inClip({ w: "unsure.", s: 11.88, e: 12.356 }, 0, 12.333)).toBe(true);
  expect(inClip({ w: "cut", s: 11.9, e: 13.5 }, 0, 12.333)).toBe(false); // mostly outside the clip
  expect(inClip({ w: "before", s: 0.2, e: 0.5 }, 1, 5)).toBe(false);
});

test("over a full-frame drawing, a two-line caption style keeps to one line", () => {
  const words = "Every app hands the Assistant the same controls it gives you.".split(" ").map((w, i) => ({ w, s: i * 0.3, e: i * 0.3 + 0.25 }));
  const cue = { start: 0, end: 4, text: words.map(w => w.w).join(" "), words };
  const frame = { width: 1920, height: 1080 };
  expect(styleCues([cue], "karaoke", frame).length).toBe(1);
  const narrow = styleCues([cue], "karaoke", frame, { oneLine: [[0, 10]] });
  expect(narrow.length).toBeGreaterThan(1);
  for (const c of narrow) expect(c.text.length).toBeLessThanOrEqual(40);
});

// Conformance check (2026-12-10): a take index that lost its heard times let captions fall back to request times,
// 0.85-1.6 s early against the voice. Unmeasured takes now fail loudly, at index time and at compile time.
import { unheardTake, compile } from "../src/server/engine/Compiler.js";
import StudioService, { StudioError } from "../src/server/services/StudioService.js";
import { createDefaultRegistry as createRegistry } from "../src/server/engine/plugins/builtins.js";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

test("a take with spoken lines and no heard times is unmeasured; a measured one is not, even with nothing heard", () => {
  expect(unheardTake(take([[1, "Hey AppMage."], [2, "Switch to dark mode."]]))).toBe(true);
  expect(unheardTake(take([[1, "Hey AppMage.", 1.1, 1.9]]))).toBe(false);
  const measured = take([[1, "Hey AppMage."]]); measured.facts.take.heard = true;
  expect(unheardTake(measured)).toBe(false);
  expect(takeLines(measured, 0, 5, new Set())).toEqual([]); // measured, nothing heard: no caption, not a guess
  expect(unheardTake(take([]))).toBe(false);
});

test("the compile refuses to caption an unmeasured take from request times", () => {
  const t = take([[1, "Hey AppMage."], [2, "Switch to dark mode."]]);
  const state = {
    document: { schemaVersion: 1, id: "d", title: "D", fps: 30, formats: [{ id: "wide", width: 1920, height: 1080 }], style: { locale: "en" }, outputs: [], links: {}, createdAt: "x", updatedAt: "x", kind: "video" },
    assets: { assets: [{ id: "t", kind: "video", media: "media/t.mp4", facts: { duration: 20, width: 1920, height: 1080, hasAudio: true, take: t.facts.take }, license: { id: "own" }, stale: false }] },
    structure: { scenes: [] },
    presentation: { tracks: [{ id: "v", kind: "video", muted: false, effects: [], clips: [{ id: "c", asset: "asset:t", at: 0, duration: 8, params: {}, effects: [] }] }], scenes: [], captions: { from: "takes" }, overrides: {} },
  };
  expect(() => compile(state, createRegistry(), { formatId: "wide" })).toThrow(/no heard times/);
  state.assets.assets[0].facts.take = { ...t.facts.take, heard: true };
  expect(() => compile(state, createRegistry(), { formatId: "wide" })).not.toThrow();
});

test("indexing a take fails, and writes nothing, when its spoken lines cannot be measured", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "studio-heard-"));
  try {
    await writeFile(path.join(dir, "events.jsonl"), JSON.stringify({ type: "director", kind: "say", label: "Hey", t: 2000, data: { text: "Hey AppMage." } }) + "\n");
    const take = { dir: "take", events: "events.jsonl", manifest: "take.json", clock: { baseTimeMonotonicNs: 1e9 } };
    const run = StudioService.prototype.takeIndex.call({}, { dir }, take, { media: path.join(dir, "missing.mp4") });
    await expect(run).rejects.toBeInstanceOf(StudioError);
    const quiet = await StudioService.prototype.takeIndex.call({}, { dir }, take, {}); // no audio: nothing to measure
    expect(quiet.heard).toBeUndefined();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a voice-only twin of a take is captioned once with its video clip, by the same rule, in timeline order", () => {
  const t = take([[1, "Hey AppMage.", 1.1, 1.9], [2.2, "And back to Orion.", 2.3, 3.8]]);
  t.facts.take.heard = true;
  const asset = { id: "t", kind: "video", media: "media/t.mp4", facts: { duration: 20, width: 1920, height: 1080, hasAudio: true, take: t.facts.take }, license: { id: "own" }, stale: false };
  const state = {
    document: { schemaVersion: 1, id: "d", title: "D", fps: 30, formats: [{ id: "wide", width: 1920, height: 1080 }], style: { locale: "en" }, outputs: [], links: {}, createdAt: "x", updatedAt: "x", kind: "video" },
    assets: { assets: [asset] }, structure: { scenes: [] },
    presentation: { tracks: [
      { id: "v", kind: "video", muted: false, effects: [], clips: [
        { id: "muted", asset: "asset:t", at: 0, in: 0, duration: 5, volume: 0, params: {}, effects: [] }, // seen, not heard: no caption
        { id: "later", asset: "asset:t", at: 10, in: 0, duration: 5, params: {}, effects: [] }] },
      { id: "vo", kind: "audio", role: "narration", muted: false, effects: [], clips: [
        { id: "voice", asset: "asset:t", at: 0, in: 0, duration: 5, params: { text: "Hey AppMage. And back to Orion." }, effects: [] }] },
    ], scenes: [], captions: { from: "all" }, overrides: {} },
  };
  const cues = compile(state, createRegistry(), { formatId: "wide" }).cues;
  expect(cues.map(c => c.text).join(" ")).toBe("Hey AppMage. And back to Orion.");
  expect(cues[0].start).toBeCloseTo(1.1, 2); // from the voice twin, at its heard time
});

import { auditCaptions, captionAuditTable } from "../src/server/engine/CaptionAudit.js";

test("the caption audit fails a duplicate, an unmeasured or early line, a lone wake word and a heard line left out", () => {
  const line = (o) => ({ kind: "take", asset: "t", measured: true, ...o });
  const plan = { layers: [], captionAudit: { oneLine: [], playedTakes: [{ clip: "c", asset: "t", at: 0, inPoint: 0, duration: 30 }], lines: [
    line({ clip: "c", key: "t#1", joins: "t#0", text: "Hey AppMage. Back to Orion.", start: 1.1, end: 3.8, heardFrom: 1.1, heardUntil: 3.8 }),
    line({ clip: "voice", key: "t#1", text: "Hey AppMage. Back to Orion.", start: 1.1, end: 3.8, heardFrom: 1.1, heardUntil: 3.8 }),
    line({ clip: "c", key: "t#2", text: "Switch to dark mode.", start: 6, end: 8, heardFrom: 7.2, heardUntil: 8.5, measured: false }),
    line({ clip: "c", key: "t#3", text: "Hey AppMage.", start: 10, end: 11, heardFrom: 10, heardUntil: 11 }),
  ] } };
  const state = { assets: { assets: [{ id: "t", facts: { take: { markList: [
    { kind: "say", v: 1, data: { text: "Hey AppMage.", heardAt: 1.1, heardUntil: 1.9 } },
    { kind: "say", v: 2, data: { text: "Back to Orion.", heardAt: 2.3, heardUntil: 3.8 } },
    { kind: "say", v: 6, data: { text: "Switch to dark mode." } },
    { kind: "say", v: 10, data: { text: "Hey AppMage.", heardAt: 10, heardUntil: 11 } },
    { kind: "say", v: 20, data: { text: "Make the text bigger.", heardAt: 20.2, heardUntil: 22 } },
  ] } } }] } };
  const audit = auditCaptions(plan, state);
  const by = Object.fromEntries(audit.rows.map(r => [`${r.clip}@${r.start}`, r]));
  expect(by["c@1.1"].pass).toBe(true);
  expect(by["voice@1.1"].why.join()).toContain("captioned twice");
  expect(by["c@6"].why.join()).toContain("not measured");
  expect(by["c@10"].why.join()).toContain("wake phrase");
  expect(audit.rows.find(r => r.cue.startsWith("(missing) Make the text bigger.")).pass).toBe(false);
  expect(audit.pass).toBe(false);
  expect(captionAuditTable(audit)).toContain("FAIL");
});

test("a joined wake line lights its request's words when they are heard, not spread over the whole line", () => {
  const t = take([[2.4, "Hey AppMage", 2.93, 4.2], [4.9, "Make it look like Windows.", 5.28, 6.78]]);
  const [line] = takeLines(t, 0, 10, new Set());
  expect(line.text).toBe("Hey AppMage. Make it look like Windows.");
  const make = line.words.find(w => w.w === "Make");
  expect(line.start + make.s).toBeCloseTo(5.28, 2); // the request's first word starts where it was heard
  const cues = makeCues(line.text, line.start, line.end - line.start, line.words);
  expect(cues.length).toBe(1); // the wake word's full stop does not split the joined line
});

test("a line said over the take's own music is captioned at the take's usual delay, marked estimated", () => {
  const marks = [{ kind: "say", v: 2.5, data: { text: "Hey AppMage" } }, { kind: "say", v: 5.4, data: { text: "Play some music." } },
    { kind: "say", v: 105.7, data: { text: "Hey AppMage" } }, { kind: "say", v: 108.6, data: { text: "What's using the most memory?" } }];
  const segments = [{ s: 3.2, e: 4.1 }, { s: 6.2, e: 7.3 }, { s: 95.5, e: 147 }]; // music from 95.5 s to the end
  const out = alignSays(marks, segments);
  expect(out[3].data.heardEstimated).toBe(true);
  expect(out[3].data.heardAt).toBeCloseTo(108.6 + 0.8, 2); // the (upper) median delay of the measured lines (0.7, 0.8)
  expect(out[1].data.heardEstimated).toBeUndefined();
});

import { LAST_WORD_VISIBLE, CAPTION_FADE_OUT } from "../src/server/engine/CaptionStyles.js";
import { speechSpans } from "../src/server/render/AudioDesign.js";

test("owner preview 2026-12-10: a cue's last word stays readable before the fade, even when the next line follows at once", () => {
  // two sentences said back to back: the old timing ended the first cue at its last word's end (the next cue's lead
  // cut the hold) and its fade began while the word was still being said
  const cues = makeCues("", 0, 0, [{ w: "Switch", s: 0, e: 0.3 }, { w: "to", s: 0.3, e: 0.4 }, { w: "dark.", s: 0.4, e: 0.9 },
    { w: "Now", s: 1.0, e: 1.2 }, { w: "lighter.", s: 1.2, e: 1.8 }]);
  const out = styleCues(cues, "karaoke", { width: 1920, height: 1080 });
  expect(out.length).toBe(2);
  for (const c of out) {
    const last = c.words.at(-1);
    expect(c.end - c.start - CAPTION_FADE_OUT - last.e).toBeGreaterThanOrEqual(LAST_WORD_VISIBLE - 0.01);
  }
  expect(out[1].start).toBeGreaterThanOrEqual(out[0].end); // never two cues at once
});

test("a wake phrase joined to its request stays on the request's cue across the pause between them", () => {
  const cues = makeCues("", 10, 0, [{ w: "Hey", s: 0, e: 0.3, joined: true }, { w: "AppMage.", s: 0.3, e: 0.9, joined: true },
    { w: "Switch", s: 2.2, e: 2.5 }, { w: "to", s: 2.5, e: 2.6 }, { w: "dark", s: 2.6, e: 2.8 }, { w: "mode.", s: 2.8, e: 3.2 }]);
  const out = styleCues(cues, "karaoke", { width: 1920, height: 1080 });
  expect(out.map(c => c.text)).toEqual(["Hey AppMage. Switch to dark mode."]);
});

test("a clip that knows where its speech is ducks the music bed there only (s05: no music under a long conversation)", () => {
  const whole = speechSpans([{ role: "narration", at: 10, duration: 60 }]);
  expect(whole).toEqual([{ start: 10, end: 70 }]);
  const parts = speechSpans([{ role: "narration", at: 10, duration: 60, speech: [{ start: 12, end: 15 }, { start: 40, end: 52 }] }]);
  expect(parts).toEqual([{ start: 12, end: 15 }, { start: 40, end: 52 }]);
});

test("a line said across a cut between two clips that play the take on is captioned whole ('And back to Orion.')", () => {
  const t = take([[5, "And back to Orion.", 5.5, 8.1]]);
  t.facts.take.heard = true;
  const asset = { id: "t", kind: "video", media: "media/t.mp4", facts: { duration: 30, width: 1920, height: 1080, hasAudio: true, take: t.facts.take }, license: { id: "own" }, stale: false };
  // the first clip ends at take 6.85 (mid-line); the next plays on from there, 0.16 s later on the timeline (a transition)
  const state = {
    document: { schemaVersion: 1, id: "d", title: "D", fps: 30, formats: [{ id: "wide", width: 1920, height: 1080 }], style: { locale: "en" }, outputs: [], links: {}, createdAt: "x", updatedAt: "x", kind: "video" },
    assets: { assets: [asset] }, structure: { scenes: [] },
    presentation: { tracks: [{ id: "a", kind: "audio", role: "narration", muted: false, effects: [], clips: [
      { id: "ask", asset: "asset:t", at: 0, in: 2.85, duration: 4, params: {}, effects: [] },
      { id: "rest", asset: "asset:t", at: 4.16, in: 6.85, duration: 4, params: {}, effects: [] }] }],
      scenes: [], captions: { from: "takes", burnIn: true }, overrides: {} },
  };
  const shown = compile(state, createRegistry(), { formatId: "wide" }).cues.map(c => c.text).join(" | ");
  expect(shown).toBe("And back to Orion.");
});

import { snapLayers } from "../src/server/render/ScenePlan.js";

// 2026-12-11 owner link: the live preview audits the rendered plan, whose layers are snapped to whole frames. A cue
// timed for exactly 0.3 s after its last word then showed it 0.28 s, failed "last word shown", and the link stayed on an
// older plan while the host audit (the unsnapped compile) passed every line. One frame of snapping is not a failure.
test("a cue's last-word hold survives frame snapping in the audit; a really short hold still fails", () => {
  const narr = (start, end) => ({ kind: "narration", clip: "vo", text: "First, just ask.", start, end, lastWord: "ask." });
  const cue = (at, duration, lastE) => ({ trackId: "captions", type: "overlay", clipId: "cap", at, duration, params: { text: "First, just ask.", words: [{ w: "First,", s: 0, e: 0.4 }, { w: "ask.", s: 0.6, e: lastE }] } });
  const exact = 1 + CAPTION_FADE_OUT + LAST_WORD_VISIBLE; // 0.3 s after "ask." ends at 1 s
  const plan = { fps: 30, duration: 20, scenes: [{ start: 0, end: 20 }], layers: [cue(10.017, exact, 1)], captionAudit: { oneLine: [], playedTakes: [], lines: [narr(10.017, 12)] } };
  expect(auditCaptions(plan, { assets: { assets: [] } }).pass).toBe(true);
  const snapped = snapLayers(plan);
  expect(snapped.layers[0].duration).toBeLessThan(exact); // snapping shaved the hold
  expect(auditCaptions(snapped, { assets: { assets: [] } }).pass).toBe(true);
  const short = { ...plan, layers: [cue(10, 1 + CAPTION_FADE_OUT + 0.2, 1)] };
  expect(auditCaptions(short, { assets: { assets: [] } }).pass).toBe(false);
});
