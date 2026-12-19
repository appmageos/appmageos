// Silent action ("when things move in the video and there is no spoken audio where it must be, it
// should be handled"). A stretch of the cut longer than `minSeconds` (default 4, per document) where something happens
// on screen and nobody speaks and no lower third or card explains it. "Something happens": the take records actions
// there (a beat, a click or typing, a zoom hint, a speed ramp), the camera moves, or the picture changes (frame
// difference: the frames check's freeze detection over the render or the takes' proxies, when there is one).
// "Speech": narration, the person's lines, Spark, the Assistant's replies (marks and their captions), and speech found
// in the takes' sound where it plays. A finding is a warning; the document can accept a stretch as intentionally
// silent (presentation.qa.silentAction.intentionallySilent: [{from, to} | {clip}, reason]). Deterministic: its
// output feeds a semantic review of what each silent stretch should say.
import { finding, r2, sceneAt, takeLayers, union } from "../common.js";
import { pictureSegments } from "../media.js";
import { heardTakeSources } from "./duplicates.js";
import { measuredPicture } from "./frames.js";

export const SILENT_ACTION_RULES = Object.freeze({ minSeconds: 4, join: 0.3, motion: 1, accepted: 0.8 });
// take marks that are things happening on screen (shot-runner: beats, cursor clicks and typing; zoom hints; ramps)
export const ACTION_MARKS = Object.freeze(["beat", "cursor", "zoom-hint", "ramp"]);
const COVER = /(lower-third|card|title|chapter|end-?screen|outro|intro)/i;

const gapsIn = (span, covered, min) => {
  const out = [];
  let t = span.from;
  for (const iv of covered) {
    if (iv.to <= t) continue;
    if (iv.from >= span.to) break;
    if (iv.from - t >= min) out.push({ from: t, to: iv.from });
    t = Math.max(t, iv.to);
  }
  if (span.to - t >= min) out.push({ from: t, to: span.to });
  return out;
};

/** Speech on the timeline: [{from, to}]. */
export function speechSpans(plan, state, speech) {
  const takes = new Map((state?.assets?.assets ?? []).filter(a => a.facts?.take).map(a => [a.id, a]));
  const byMedia = new Map((state?.assets?.assets ?? []).map(a => [a.media, a]));
  const spans = [];
  // narration that is not a take's own sound (generated voice lines are trimmed to their words)
  for (const a of plan.audio ?? []) {
    if (a.role !== "narration" || (a.volume ?? 1) <= 0 || takes.has(byMedia.get(a.media)?.id)) continue;
    spans.push({ from: a.at, to: a.at + a.duration });
  }
  // caption lines from what was heard (narration words, say / spark / reply)
  for (const l of plan.captionAudit?.lines ?? []) {
    const from = l.heardFrom ?? l.start, to = l.heardUntil ?? l.end;
    if (Number.isFinite(from) && Number.isFinite(to) && to > from) spans.push({ from, to });
  }
  // speech found in the takes' sound, where it plays
  for (const src of heardTakeSources(plan, state)) {
    const map = speech?.get?.(src.asset);
    for (const s of [...(map?.person ?? []), ...(map?.assistant ?? [])]) {
      const f = Math.max(s.from, src.from), t = Math.min(s.to, src.to);
      if (t > f) spans.push({ from: src.at + f - src.from, to: src.at + t - src.from });
    }
  }
  return union(spans, 0.05);
}

/** Lower thirds, cards and titles on screen: [{from, to}]. */
export function coverSpans(plan) {
  return union((plan.layers ?? []).filter(l => l.type === "overlay" && l.trackId !== "captions" && (COVER.test(l.template ?? "") || l.trackId === "chapters"))
    .map(l => ({ from: l.at, to: l.at + l.duration })), 0.05);
}

/** What happens on screen inside a stretch, from the plan: [{kind, at, label}]. */
export function actionsIn(plan, state, stretch) {
  const out = [];
  for (const tl of takeLayers(plan, state)) {
    if (tl.end <= stretch.from || tl.at >= stretch.to) continue;
    for (const m of tl.take?.markList ?? []) {
      if (!ACTION_MARKS.includes(m.kind) || m.v < tl.from || m.v > tl.to) continue;
      const at = tl.at + m.v - tl.from;
      if (at >= stretch.from && at <= stretch.to) out.push({ kind: m.kind, at: r2(at), label: m.label ?? "", clip: tl.layer.clipId });
    }
    const keys = [...(tl.layer.motion?.camera ?? [])].sort((a, b) => a.t - b.t);
    for (let i = 1; i < keys.length; i++) {
      const a = keys[i - 1], b = keys[i];
      if ((a.zoom ?? 1) === (b.zoom ?? 1) && a.x === b.x && a.y === b.y) continue;
      const from = tl.at + a.t, to = tl.at + b.t;
      if (to > stretch.from && from < stretch.to) out.push({ kind: "camera", at: r2(Math.max(from, stretch.from)), label: `zoom ${a.zoom ?? 1}→${b.zoom ?? 1}`, clip: tl.layer.clipId });
    }
  }
  return out.sort((x, y) => x.at - y.at);
}

/** The document's accepted silent stretches on the timeline: [{from, to, reason}]. */
export function acceptedSilence(plan, state) {
  const list = state?.presentation?.qa?.silentAction?.intentionallySilent ?? [];
  const layers = [...(plan.layers ?? []), ...(plan.audio ?? [])];
  return list.map(x => {
    if (x.clip) {
      const l = layers.find(y => y.clipId === x.clip);
      return l ? { from: l.at + (x.from ?? 0), to: x.to !== undefined ? l.at + x.to : l.at + l.duration, reason: x.reason, clip: x.clip } : null;
    }
    return { from: x.from, to: x.to, reason: x.reason };
  }).filter(Boolean);
}

export const silentaction = {
  id: "silentaction",
  title: "No silent action",
  async run({ plan, state, speech, media, run, signal, options, pictures }) {
    const doc = state?.presentation?.qa?.silentAction ?? {};
    const rules = { ...SILENT_ACTION_RULES, ...(doc.minSeconds ? { minSeconds: doc.minSeconds } : {}), ...(options?.silentaction ?? {}) };
    if (!(plan.duration > 0)) return { skipped: "empty timeline" };
    const busy = union([...speechSpans(plan, state, speech), ...coverSpans(plan)], rules.join);
    const quiet = gapsIn({ from: 0, to: plan.duration }, busy, rules.minSeconds);
    if (!quiet.length) return { findings: [], meta: { quiet: 0, minSeconds: rules.minSeconds } };
    // the picture: changes where it is not frozen (frames' measurement, shared), when there is something to measure
    let frozen = null;
    const segs = run ? pictureSegments(plan, state, media) : [];
    if (segs.length) {
      frozen = [];
      for (const seg of segs) { const m = await measuredPicture(seg, { run, signal, pictures }); if (!m.error) frozen.push(...m.freeze.map(f => ({ from: f.s, to: f.e }))); }
      frozen = union(frozen, 0.05);
    }
    const accepted = acceptedSilence(plan, state);
    const findings = [];
    let silent = 0;
    for (const q of quiet) {
      const signals = actionsIn(plan, state, q);
      let moving = 0;
      if (frozen) {
        const still = frozen.reduce((n, f) => n + Math.max(0, Math.min(f.to, q.to) - Math.max(f.from, q.from)), 0);
        moving = q.to - q.from - still;
        if (moving >= rules.motion) signals.push({ kind: "picture", at: r2(q.from), label: `${r2(moving)} s of the picture changing` });
      }
      if (!signals.length) continue;
      silent++;
      const len = q.to - q.from;
      const ok = accepted.find(a => Math.max(0, Math.min(a.to, q.to) - Math.max(a.from, q.from)) >= rules.accepted * len);
      const clip = signals.find(s => s.clip)?.clip ?? takeLayers(plan, state).find(t => t.at < q.to && t.end > q.from)?.layer.clipId ?? null;
      const what = [...new Set(signals.map(s => s.kind))].join(", ");
      if (ok) {
        findings.push(finding("info", `${r2(len)} s without speech while things happen (${what}): accepted as intentionally silent: ${String(ok.reason).slice(0, 200)}`,
          { at: q.from, until: q.to, clip, scene: sceneAt(plan, q.from), data: { accepted: true, reason: ok.reason, signals: signals.slice(0, 12) } }));
        continue;
      }
      findings.push(finding("warn", `${r2(len)} s with things happening on screen (${what}) and no speech, lower third or card (${r2(q.from)}-${r2(q.to)} s): say what happens, add a card, or mark it intentionally silent`,
        { at: q.from, until: q.to, clip, scene: sceneAt(plan, q.from), data: { from: r2(q.from), to: r2(q.to), signals: signals.slice(0, 12) } }));
    }
    return { findings, meta: { quiet: quiet.length, silent, minSeconds: rules.minSeconds, pictureMeasured: Boolean(frozen) } };
  },
};
