// The optional AI review (src/server/qa/aiReview.js): it must never get costly. Changed beats only, never beats the
// deterministic checks failed, caps per run and per chapter, results cached by input hash, the cheapest priced model.
import { describe, expect, test } from "bun:test";
import { aiReview, beatsOf, estimate, cheapestVision, parseAnswer, priceOf, FALLBACK_PRICES } from "../src/server/qa/aiReview.js";

const plan = {
  documentId: "d", fps: 30, duration: 40, scenes: [{ id: "s1", start: 0, title: "Make it yours" }, { id: "s2", start: 20, title: "Just say it" }],
  cues: [{ start: 1, end: 3, text: "Hey AppMage. Make it dark." }],
  layers: [
    { clipId: "a", type: "media", mediaKind: "video", media: "m/t.mp4", at: 0, duration: 8, in: 0 },
    { clipId: "b", type: "media", mediaKind: "video", media: "m/t.mp4", at: 8, duration: 10, in: 8 },
    { clipId: "c", type: "media", mediaKind: "video", media: "m/t.mp4", at: 20, duration: 12, in: 30 },
    { clipId: "tiny", type: "media", mediaKind: "video", media: "m/t.mp4", at: 32, duration: 0.5, in: 50 },
  ],
};
const state = { assets: { assets: [{ id: "t", media: "m/t.mp4", sha256: "abc" }] }, presentation: { tracks: [] } };
const model = { provider: "gemini", model: "gemini-4-hydrogen", price: FALLBACK_PRICES["gemini-4-hydrogen"] };

function memLedger() { const m = new Map(); return { m, get: async k => m.get(k) ?? null, set: async (k, v) => { m.set(k, v); } }; }
function fakeAi(answerFor = ids => ({ beats: ids.map(id => ({ id, ok: true, issues: [] })) })) {
  const calls = [];
  return { calls, chat: async (provider, m, messages) => {
    const ids = messages[1].content.filter(p => p.type === "text" && p.text.startsWith("beat ")).map(p => p.text.slice(5).split(":")[0]);
    calls.push({ provider, model: m, ids, images: messages[1].content.filter(p => p.type === "image_url").length });
    return { message: { content: JSON.stringify(answerFor(ids)) }, usage: { prompt_tokens: 600 * ids.length, completion_tokens: 40 * ids.length, cached_tokens: 0 } };
  } };
}
const frames = async () => [{ data: "AAAA", mime: "image/jpeg" }, { data: "BBBB", mime: "image/jpeg" }];

describe("AI review", () => {
  test("beats: picture clips long enough to judge, each with intent and a content hash", () => {
    const beats = beatsOf(plan, state);
    expect(beats.map(b => b.id)).toEqual(["a", "b", "c"]);
    expect(beats[0].intent).toMatch(/Make it yours/);
    expect(beats[0].intent).toMatch(/captions: Hey AppMage/);
    const changed = beatsOf({ ...plan, layers: plan.layers.map(l => (l.clipId === "b" ? { ...l, in: 9 } : l)) }, state);
    expect(changed[0].hash).toBe(beats[0].hash);
    expect(changed[1].hash).not.toBe(beats[1].hash);
    const quieter = beatsOf({ ...plan, layers: plan.layers.map(l => (l.clipId === "b" ? { ...l, soundFilters: ["afade=t=in:d=1"] } : l)) }, state);
    expect(quieter[1].hash).toBe(beats[1].hash); // its pictures are the same
  });

  test("one request per scene, two frames per beat; an unchanged beat is never paid for twice", async () => {
    const ledger = memLedger(), ai = fakeAi();
    const first = await aiReview({ beats: beatsOf(plan, state), frames, ai, model, ledger, chapter: "ch1" });
    expect(ai.calls.map(c => c.ids)).toEqual([["a", "b"], ["c"]]);
    expect(ai.calls[0].images).toBe(4);
    expect(first.reviewed).toBe(3);
    expect(first.usd).toBeGreaterThan(0);
    const again = await aiReview({ beats: beatsOf(plan, state), frames, ai, model, ledger, chapter: "ch1" });
    expect(ai.calls).toHaveLength(2); // no new request
    expect(again.cacheHits).toBe(3);
    expect(again.usd).toBe(0);
    expect(again.chapterTotal).toBeCloseTo(first.chapterTotal, 6);
  });

  test("beats the deterministic checks failed are skipped", async () => {
    const ai = fakeAi();
    const r = await aiReview({ beats: beatsOf(plan, state), failedAt: b => b.id === "b", frames, ai, model, ledger: memLedger(), chapter: "ch1" });
    expect(r.skippedFailed).toBe(1);
    expect(ai.calls.flatMap(c => c.ids)).toEqual(["a", "c"]);
  });

  test("it stops at the per-run cap and at the per-chapter total, and says so", async () => {
    const ai = fakeAi();
    const r = await aiReview({ beats: beatsOf(plan, state), frames, ai, model, ledger: memLedger(), chapter: "ch1", caps: { perRunUsd: 0.0000001 } });
    expect(ai.calls).toHaveLength(0);
    expect(r.stopped).toMatch(/per-run cap/);
    const ledger = memLedger();
    await ledger.set("chapter:ch1", { usd: 0.0499999 });
    const c = await aiReview({ beats: beatsOf(plan, state), frames, ai, model, ledger, chapter: "ch1" });
    expect(c.stopped).toMatch(/per-chapter cap/);
    expect(ai.calls).toHaveLength(0);
  });

  test("issues become warnings; no priced model means no run", async () => {
    const ai = fakeAi(ids => ({ beats: ids.map(id => ({ id, ok: id !== "c", issues: id === "c" ? [{ kind: "unreadable-reply", note: "reply card cut at the top" }] : [] })) }));
    const r = await aiReview({ beats: beatsOf(plan, state), frames, ai, model, ledger: memLedger(), chapter: "ch1" });
    expect(r.findings).toEqual([expect.objectContaining({ severity: "warn", clip: "c", message: "AI review: unreadable-reply: reply card cut at the top" })]);
    const none = await aiReview({ beats: beatsOf(plan, state), frames, ai, model: { provider: "x", model: "unknown" }, ledger: memLedger(), chapter: "ch1" });
    expect(none.stopped).toMatch(/no vision model with a known price/);
  });

  test("the cheapest priced vision model wins; config pricing beats the fallback table", () => {
    const pick = cheapestVision([{ provider: "anthropic", model: "claude-haiku-5-5" }, { provider: "gemini", model: "gemini-4-hydrogen" }, { provider: "x", model: "no-price" }]);
    expect(pick.model).toBe("gemini-4-hydrogen");
    expect(priceOf("gemini-4-hydrogen", { pricing: { inputPer1M: 0.2, outputPer1M: 0.8 } }).source).toBe("models.config.js");
  });

  test("a full chapter-sized review is a few cents at most", () => {
    const beats = Array.from({ length: 30 }, (_, i) => ({ id: `s${i % 9}.clip-${i}`, scene: `s${i % 9}`, intent: "x".repeat(200) }));
    const e = estimate(beats, model.price);
    expect(e.requests).toBe(9);
    expect(e.frames).toBe(60);
    expect(e.usd).toBeLessThan(0.05);
  });

  test("answers are parsed defensively", () => {
    expect(parseAnswer("noise {\"beats\":[{\"id\":\"a\",\"ok\":false,\"issues\":[{\"kind\":\"clutter\",\"note\":\"toast\"}]}]} tail")).toEqual({ a: { ok: false, issues: [{ kind: "clutter", note: "toast" }] } });
    expect(parseAnswer("not json")).toBeNull();
  });
});
