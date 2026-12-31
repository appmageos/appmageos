// The optional AI review (after the deterministic checks): a vision model looks at one or two downscaled frames per
// beat against the scene's stated intent and flags what rules cannot decide: an unreadable reply, clutter, something
// covering the change, a wrong context. Rule (2026-12-10): it must never get costly.
//   - off unless asked (Studio setting `studio.qa.ai.enabled` or the command's `ai: true`); off in automation
//   - only beats that changed since their last review (hash of the plan slice + the take) and that passed the
//     deterministic checks (fix those first)
//   - a per-run cap and a per-chapter cap in dollars (default $0.05 each), with a running total per chapter kept in
//     the ledger; it stops and says so when the next request would pass a cap
//   - cheap inputs: 1-2 frames per beat at 768 px, one request per scene, terse intent, short JSON out; the cheapest
//     configured vision-capable model; the fixed instructions first, so a provider's prompt cache can reuse them
//   - results cached by input hash: an unchanged beat is never paid for twice
// Studio never calls a provider: `ai.chat(provider, model, messages, options)` is the central AI service.
import { createHash } from "node:crypto";
import { r2, sceneAt } from "./common.js";

export const AI_REVIEW_DEFAULTS = Object.freeze({ enabled: false, perRunUsd: 0.05, perChapterUsd: 0.05, frameWidth: 768, framesPerBeat: 2, outputTokensPerBeat: 70, minBeatSeconds: 1.2 });
export const PROMPT_VERSION = 1;

// Token prices (USD per 1M tokens) when the models config gives none. Marked "assumed": verify against the
// provider's price page and put real numbers in models.config.js (`pricing: {inputPer1M, outputPer1M}`).
export const FALLBACK_PRICES = Object.freeze({
  "gemini-4-hydrogen": { inputPer1M: 0.10, outputPer1M: 0.40, imageTokens: 258, source: "assumed (low-cost Gemini tier)" },
  "gemini-3.5-flash-lite": { inputPer1M: 0.10, outputPer1M: 0.40, imageTokens: 258, source: "assumed (Flash-Lite tier)" },
  "appmage-basic": { inputPer1M: 0.10, outputPer1M: 0.40, imageTokens: 258, source: "assumed (served by Flash-Lite)" },
  "claude-haiku-5-5": { inputPer1M: 1.0, outputPer1M: 5.0, imageTokens: 400, source: "assumed (Haiku tier)" },
  "gpt-5.4": { inputPer1M: 1.25, outputPer1M: 10.0, imageTokens: 300, source: "assumed" },
});

export const INSTRUCTIONS = [
  "You review frames of a product demo video before it is published. Each beat has an intent and 1-2 frames.",
  "Flag only real problems a viewer would notice, by kind:",
  "unreadable-reply: the Assistant's answer or result text is too small, cut off, blurred or covered;",
  "clutter: unrelated windows, notifications or leftovers distract from the point;",
  "covered-change: a caption, highlight, cursor or overlay hides the thing that changed;",
  "wrong-context: the frame does not show what the intent says (wrong app, wrong state, an error, a spinner);",
  "other: anything else that clearly breaks the intent.",
  "Answer json only: {\"beats\":[{\"id\":\"<beat id>\",\"ok\":true|false,\"issues\":[{\"kind\":\"...\",\"note\":\"<= 15 words\"}]}]}.",
  "Be terse. ok true with no issues when the beat works.",
].join("\n");

const sha = v => createHash("sha256").update(typeof v === "string" ? v : JSON.stringify(v)).digest("hex");

/** The price of a model: its models-config entry's `pricing`, else the fallback table, else null (refuse to run). */
export function priceOf(model, catalogEntry) {
  const p = catalogEntry?.pricing;
  if (p?.inputPer1M !== undefined && p?.outputPer1M !== undefined) return { ...p, imageTokens: p.imageTokens ?? 258, source: "models.config.js" };
  return FALLBACK_PRICES[model] ?? null;
}

/** The cheapest vision-capable model among the candidates [{provider, model, entry?}], with its price. */
export function cheapestVision(candidates) {
  const priced = candidates.map(c => ({ ...c, price: priceOf(c.model, c.entry) })).filter(c => c.price);
  priced.sort((a, b) => (a.price.inputPer1M * 4 + a.price.outputPer1M) - (b.price.inputPer1M * 4 + b.price.outputPer1M));
  return priced[0] ?? null;
}

/**
 * The beats to review: each picture clip (and each full-frame graphic) at least `minBeatSeconds` long, with its
 * scene, intent (scene title, the clip's note, what the captions say over it) and a hash of everything that makes
 * its frames: the plan layers over it and the take's content hash.
 */
export function beatsOf(plan, state, { minBeatSeconds = AI_REVIEW_DEFAULTS.minBeatSeconds } = {}) {
  const shaOf = new Map((state?.assets?.assets ?? []).map(a => [a.media, a.sha256 ?? null]));
  const clips = new Map((state?.presentation?.tracks ?? []).flatMap(t => (t.clips ?? []).map(c => [c.id, c])));
  const titles = new Map((plan.scenes ?? []).map(s => [s.id, s.title]));
  return (plan.layers ?? []).filter(l => !l.transitionOf && l.duration >= minBeatSeconds && (l.type === "media" || (l.type === "overlay" && l.trackId === "gfx")))
    .map(l => {
      const at = l.at, end = l.at + l.duration;
      const scene = sceneAt(plan, at + 0.01);
      const over = (plan.layers ?? []).filter(x => x !== l && x.at < end && x.at + x.duration > at).map(x => ({ c: x.clipId, a: r2(x.at), d: r2(x.duration), t: x.template ?? null, p: x.params ?? null, m: x.motion ?? null }));
      const said = (plan.cues ?? []).filter(c => !c.typed && c.start < end && c.end > at).map(c => c.text).join(" ").slice(0, 160);
      const note = clips.get(l.clipId)?.note ?? clips.get(l.clipId)?.params?.note ?? "";
      const intent = [titles.get(scene), note, said ? `captions: ${said}` : ""].filter(Boolean).join(" | ").slice(0, 240);
      const hash = sha({ v: PROMPT_VERSION, l: { ...l, filters: undefined, soundFilters: undefined }, over, take: shaOf.get(l.media) ?? null, intent }).slice(0, 24);
      return { id: l.clipId, scene, at, end, intent, hash, times: [at + l.duration * 0.45, at + l.duration * 0.85] };
    });
}

/** Expected tokens and cost of reviewing `beats` with `price`, batched one request per scene. */
export function estimate(beats, price, { framesPerBeat = AI_REVIEW_DEFAULTS.framesPerBeat, outputTokensPerBeat = AI_REVIEW_DEFAULTS.outputTokensPerBeat } = {}) {
  const scenes = new Set(beats.map(b => b.scene)).size;
  const instructions = Math.ceil(INSTRUCTIONS.length / 4);
  const input = beats.reduce((n, b) => n + framesPerBeat * price.imageTokens + Math.ceil((b.intent.length + b.id.length + 30) / 4), 0) + scenes * instructions;
  const output = beats.length * outputTokensPerBeat;
  return { beats: beats.length, requests: scenes, frames: beats.length * framesPerBeat, inputTokens: input, outputTokens: output, usd: cost(price, input, output) };
}
export const cost = (price, input, output, cached = 0) => (((input - cached) + cached * (price.cachedFactor ?? 0.25)) * price.inputPer1M + output * price.outputPer1M) / 1e6;

/** Parses the model's json answer into {beatId: {ok, issues}}; null when unreadable. */
export function parseAnswer(text) {
  if (typeof text !== "string") return null;
  const s = text.indexOf("{"), e = text.lastIndexOf("}");
  if (s < 0 || e <= s) return null;
  try {
    const j = JSON.parse(text.slice(s, e + 1));
    if (!Array.isArray(j?.beats)) return null;
    return Object.fromEntries(j.beats.filter(b => b?.id).map(b => [String(b.id), { ok: b.ok !== false && !(b.issues?.length), issues: (b.issues ?? []).slice(0, 4).map(i => ({ kind: String(i.kind ?? "other").slice(0, 30), note: String(i.note ?? "").slice(0, 160) })) }]));
  } catch { return null; }
}

/**
 * Runs the review. Inputs: beats (beatsOf), `failedAt(beat)` true when the deterministic checks failed there,
 * `frames(beat)` -> [{data: base64 jpeg/png, mime}] (1-2 per beat), `ai.chat`, the chosen `model` {provider, model,
 * price}, the `ledger` {get(key), set(key, value)} for the cache and the per-chapter totals, `chapter` key, caps.
 * Returns {model, price, reviewed, cacheHits, skipped, frames, tokens, usd, chapterTotal, stopped, findings, beats}.
 */
export async function aiReview({ beats, failedAt = () => false, frames, ai, model, ledger, chapter, caps = {}, signal }) {
  const c = { ...AI_REVIEW_DEFAULTS, ...caps };
  const out = { model: model ? `${model.provider}/${model.model}` : null, price: model?.price ?? null, reviewed: 0, cacheHits: 0, skippedFailed: 0, frames: 0,
    tokens: { input: 0, output: 0, cached: 0 }, usd: 0, chapterTotal: 0, caps: { perRunUsd: c.perRunUsd, perChapterUsd: c.perChapterUsd }, stopped: null, requests: 0, beats: {}, findings: [] };
  if (!model?.price) { out.stopped = "no vision model with a known price is configured"; return out; }
  const spentKey = `chapter:${chapter}`;
  out.chapterTotal = Number((await ledger.get(spentKey))?.usd ?? 0);
  const todo = new Map();
  for (const b of beats) {
    if (failedAt(b)) { out.skippedFailed++; out.beats[b.id] = { status: "skipped", why: "deterministic checks failed here; fix those first" }; continue; }
    const key = `beat:${sha([PROMPT_VERSION, out.model, b.hash]).slice(0, 32)}`;
    const hit = await ledger.get(key);
    if (hit) { out.cacheHits++; out.beats[b.id] = { ...hit, status: "cached" }; continue; }
    (todo.get(b.scene) ?? todo.set(b.scene, []).get(b.scene)).push({ ...b, key });
  }
  for (const [scene, list] of todo) {
    if (signal?.aborted) { out.stopped = "cancelled"; break; }
    const est = estimate(list, model.price, c);
    if (out.usd + est.usd > c.perRunUsd) { out.stopped = `per-run cap $${c.perRunUsd} reached before scene ${scene} (would add $${est.usd.toFixed(4)})`; break; }
    if (out.chapterTotal + est.usd > c.perChapterUsd) { out.stopped = `per-chapter cap $${c.perChapterUsd} reached before scene ${scene} (chapter total $${out.chapterTotal.toFixed(4)})`; break; }
    const content = [];
    for (const b of list) {
      content.push({ type: "text", text: `beat ${b.id}: ${b.intent}` });
      for (const f of (await frames(b)).slice(0, c.framesPerBeat)) { content.push({ type: "image_url", image_url: { url: `data:${f.mime ?? "image/jpeg"};base64,${f.data}` } }); out.frames++; }
    }
    content.push({ type: "text", text: "Answer with the json object only." });
    const res = await ai.chat(model.provider, model.model, [{ role: "system", content: INSTRUCTIONS }, { role: "user", content }],
      { signal, response_format: { type: "json_object" }, thinking_level: "low", max_tokens: Math.max(200, list.length * c.outputTokensPerBeat * 2) });
    out.requests++;
    const u = res?.usage ?? {};
    const input = u.prompt_tokens ?? est.inputTokens, output = u.completion_tokens ?? est.outputTokens, cached = u.cached_tokens ?? 0;
    const usd = cost(model.price, input, output, cached);
    out.tokens.input += input; out.tokens.output += output; out.tokens.cached += cached;
    out.usd += usd; out.chapterTotal += usd;
    await ledger.set(spentKey, { usd: out.chapterTotal, at: new Date().toISOString() });
    const answer = parseAnswer(res?.message?.content);
    for (const b of list) {
      const a = answer?.[b.id] ?? null;
      const rec = a ? { ok: a.ok, issues: a.issues, model: out.model, at: new Date().toISOString() } : { ok: null, issues: [], model: out.model, unreadable: true };
      if (a) await ledger.set(b.key, rec);
      out.reviewed++;
      out.beats[b.id] = { ...rec, status: "reviewed" };
    }
  }
  for (const b of beats) {
    const r = out.beats[b.id];
    if (r?.ok === false) for (const i of r.issues) out.findings.push({ severity: "warn", message: `AI review: ${i.kind}: ${i.note}`, at: r2(b.at), until: r2(b.end), clip: b.id, scene: b.scene, data: { cached: r.status === "cached" } });
  }
  out.usd = Number(out.usd.toFixed(5));
  out.chapterTotal = Number(out.chapterTotal.toFixed(5));
  return out;
}
