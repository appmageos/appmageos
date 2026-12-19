// The Assistant's spoken replies are captioned (review 2026-12-10: the person's lines, narration and Spark were,
// replies never were). A take records a `reply` mark with the reply's text and where it starts (data.mark: the
// "reply-<n>" mark the take makes when the voice starts answering); the index finds it in the audio, the compiler
// captions it like a `say` line, the caption audit and the lastword check cover it, and a reply heard without
// captions is a QA finding (replycaptions).
import { test, expect } from "bun:test";
import { alignSays, alignReplies, spokenText, replyLength } from "../src/server/render/AudioTrim.js";
import { takeLines } from "../src/server/engine/Compiler.js";
import { auditCaptions } from "../src/server/engine/CaptionAudit.js";
import { remapTake } from "../src/server/render/SpeedRamp.js";
import { replycaptions } from "../src/server/qa/checks/replycaptions.js";

const REPLY = "**It's 23 degrees** and sunny in `Bengaluru`. Rain is likely after six, so take an umbrella.";
// the take: the wake word, the ask, then (after thinking) the voice answers at 6.1 s in two sentences
const marks = () => [
  { kind: "say", label: "Hey AppMage.", v: 1, data: { text: "Hey AppMage." } },
  { kind: "say", label: "What's the weather?", v: 2.2, data: { text: "What's the weather?" } },
  { kind: "director", label: "said-1", v: 3.6 },
  { kind: "director", label: "reply-1", v: 6.3 },
  { kind: "reply", label: "It's 23 degrees", v: 12.4, data: { text: REPLY, mark: "reply-1" } }, // posted when the turn ended
];
const segments = [{ s: 1.1, e: 1.8 }, { s: 2.3, e: 3.5 }, { s: 6.1, e: 8.4 }, { s: 8.9, e: 11.9 }];

test("the index finds a reply in the audio from its start mark, after the ask, across its sentence pause", () => {
  const out = alignReplies(alignSays(marks(), segments), segments);
  const r = out.find(m => m.kind === "reply");
  expect(r.data.heardAt).toBe(6.1);
  expect(r.data.heardUntil).toBe(11.9);
  const ask = out.find(m => m.label === "What's the weather?");
  expect(ask.data.heardUntil).toBeLessThanOrEqual(3.5);
  // without a start mark or data.at, the reply is looked for from its own time: posted at the end, nothing is found
  const lost = alignReplies(alignSays(marks().map(m => (m.kind === "reply" ? { ...m, data: { text: REPLY } } : m)), segments), segments);
  expect(Number.isFinite(lost.find(m => m.kind === "reply").data.heardAt)).toBe(false);
});

test("a heard reply is captioned with what was said (no markdown), with word times across the reply", () => {
  const take = { id: "t", facts: { take: { heard: true, markList: alignReplies(alignSays(marks(), segments), segments) } } };
  const lines = takeLines(take, 0, 14, new Set());
  const reply = lines.find(l => /degrees/.test(l.text));
  expect(reply.text).toBe(spokenText(REPLY));
  expect(reply.text).not.toMatch(/[*`]/);
  expect(reply.start).toBe(6.1);
  expect(reply.end).toBeLessThanOrEqual(6.1 + replyLength(reply.text) + 1e-6);
  expect(reply.words.at(-1).w).toBe("umbrella.");
  expect(reply.words.at(-1).e).toBeCloseTo(11.9 - 6.1, 3);
});

test("the caption audit reports a reply that is heard and not captioned", () => {
  const markList = alignReplies(alignSays(marks(), segments), segments);
  const state = { assets: { assets: [{ id: "t", facts: { take: { heard: true, markList } } }] } };
  const plan = { layers: [], captionAudit: { lines: [], playedTakes: [{ clip: "c", asset: "t", at: 0, inPoint: 0, duration: 14 }], oneLine: [] } };
  const rows = auditCaptions(plan, state).rows.filter(r => r.reply);
  expect(rows.length).toBe(1);
  expect(rows[0].pass).toBe(false);
  expect(rows[0].why[0]).toMatch(/Assistant's reply/);
});

test("a ramp moves a reply mark's own take seconds with the picture", () => {
  const take = { markList: [{ kind: "reply", label: "r", v: 10, data: { text: "Hi.", at: 8, from: 8, to: 9.5 } }] };
  const out = remapTake(take, [{ from: 2, to: 6, rate: 4, ease: 0 }]).markList.find(m => m.kind === "reply");
  expect(out.data.at).toBe(5);
  expect(out.v).toBe(7);
  expect(out.data.to).toBe(6.5);
});

const caption = (at, end, text) => ({ type: "overlay", trackId: "captions", clipId: `caption-${at}`, at, duration: end - at, params: { text, words: [] } });
const qaInput = ({ captions = [], replyMarks = true } = {}) => {
  const markList = alignReplies(alignSays(replyMarks ? marks() : marks().filter(m => m.kind !== "reply"), segments), segments);
  const asset = { id: "t", kind: "video", media: "media/t.mp4", facts: { duration: 14, hasAudio: true, take: { heard: true, markList } } };
  return {
    state: { presentation: { captions: { from: "auto" } }, assets: { assets: [asset] } },
    plan: { scenes: [], audio: [], layers: [{ type: "media", mediaKind: "video", media: "media/t.mp4", clipId: "c", at: 0, duration: 14, in: 0, volume: 1, hasAudio: true }, ...captions] },
    speech: new Map([["t", { person: [{ from: 1.1, to: 1.8, text: "Hey AppMage." }, { from: 2.3, to: 3.5, text: "What's the weather?" }], assistant: [{ from: 6.1, to: 8.4 }, { from: 8.9, to: 11.9 }], music: [], replies: [] }]]),
  };
};

test("QA: a spoken reply without captions is a failure; captioned, it passes; an old take without reply marks warns", () => {
  const bare = replycaptions.run(qaInput());
  expect(bare.findings.map(f => f.severity)).toEqual(["fail"]);
  expect(bare.findings[0].message).toMatch(/spoken reply .*degrees.* not captioned/);
  const ok = replycaptions.run(qaInput({ captions: [caption(6.1, 9, "It's 23 degrees and sunny in Bengaluru."), caption(9, 12.2, "Rain is likely after six, so take an umbrella.")] }));
  expect(ok.findings).toEqual([]);
  expect(ok.meta.replies).toBe(1);
  const old = replycaptions.run(qaInput({ replyMarks: false }));
  expect(old.findings.map(f => f.severity)).toEqual(["warn"]);
  expect(old.findings[0].message).toMatch(/capture mark --kind reply/);
  expect(replycaptions.run({ ...qaInput(), state: { ...qaInput().state, presentation: { captions: { from: "none" } } } }).skipped).toBeTruthy();
});

test("a reply's caption starts with its sound when the start mark trails it (s04b on a test VM, 2026-12-10: 0.23 s late)", () => {
  // reply-1 marked at 7.0 s, 0.73 s after the answer is heard at 6.27 s (the voice panel's poll)
  const late = marks().map(m => (m.label === "reply-1" ? { ...m, v: 7.0 } : m));
  const segs = [{ s: 1.1, e: 1.8 }, { s: 2.3, e: 3.5 }, { s: 6.27, e: 8.4 }, { s: 8.9, e: 11.9 }];
  const r = alignReplies(alignSays(late, segs), segs).find(m => m.kind === "reply");
  expect(r.data.heardAt).toBe(6.27);
  // never inside the person's line before it, however early the lead reaches
  const close = [{ s: 1.1, e: 1.8 }, { s: 2.3, e: 3.5 }, { s: 3.6, e: 8.4 }];
  const early = marks().map(m => (m.label === "reply-1" ? { ...m, v: 4.0 } : m));
  expect(alignReplies(alignSays(early, close), close).find(m => m.kind === "reply").data.heardAt).toBeGreaterThanOrEqual(3.5);
});
