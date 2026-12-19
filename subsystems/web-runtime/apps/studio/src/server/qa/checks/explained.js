// What to expect (on the preview: "many scenes just run the recording with no narration or styled
// message showing what to expect; I thought the reviewer caught this"). The silent-action check counts talk in the
// take as cover, so a scene running 76 s of the person and the Assistant talking passed. Here talk in the take is not
// an explanation for the viewer; only these are:
//   narration   a voiceover line (role narration, not a take's own sound)
//   a label     a lower third, chapter or title card, feature reel, diagram, time-lapse or action stream, while it
//               is on screen; and a highlight's tag while it shows (the coordinator's call, 2026-12-11)
// Two rules, both failures:
//   opening     every scene has an explanation starting within its first `openSeconds`
//   stretch     no stretch longer than `maxGap` inside a scene without one
import { assetIndex, finding, r2, sceneAt as sceneOf } from "../common.js";

export const EXPLAIN_RULES = Object.freeze({ openSeconds: 3, maxGap: 8, minScene: 2 });
export const EXPLAIN_TEMPLATES = Object.freeze(["lower-third", "brand-lower-third", "brand-chapter", "brand-title", "brand-opener", "brand-end-card",
  "title-card", "end-card", "feature-reel", "diagram", "time-lapse", "action-stream"]);

/** Narration spans: voiceover clips, not the sound of a take (a video asset). */
export function narrationSpans(plan, state) {
  const { byMedia } = assetIndex(state);
  return (plan.audio ?? []).filter(a => a.role === "narration" && !a.take && byMedia?.get?.(a.media)?.kind !== "video" && !/\.(mp4|mov|mkv|webm)$/i.test(a.media ?? ""))
    .map(a => ({ from: a.at, to: a.at + a.duration, what: "narration" }));
}

/** Label spans: explaining cards and highlight tags, while on screen. */
export function labelSpans(plan) {
  return (plan.layers ?? []).filter(l => l.type === "overlay" && (EXPLAIN_TEMPLATES.includes(l.template) || (l.template === "highlight-mark" && l.params?.tag)))
    .map(l => ({ from: l.at, to: l.at + l.duration, what: l.template === "highlight-mark" ? `tag "${l.params.tag}"` : `${l.template}${l.params?.text ? ` "${l.params.text}"` : ""}` }));
}

/** Each scene's span: [{id, from, to}]. */
export function sceneSpans(plan) {
  const s = [...(plan.scenes ?? [])].sort((a, b) => a.start - b.start);
  return s.map((x, i) => ({ id: x.id, from: x.start, to: s[i + 1]?.start ?? plan.duration }));
}

/** {opening: [scene], stretches: [{scene, from, to}]} */
export function unexplained(plan, state, rules = EXPLAIN_RULES) {
  const spans = [...narrationSpans(plan, state), ...labelSpans(plan)].sort((a, b) => a.from - b.from);
  const opening = [], stretches = [];
  for (const sc of sceneSpans(plan)) {
    if (sc.to - sc.from < rules.minScene) continue;
    const inScene = spans.filter(x => x.to > sc.from && x.from < sc.to);
    const open = Math.min(sc.to, sc.from + rules.openSeconds);
    if (!inScene.some(x => x.from < open)) opening.push(sc);
    let t = sc.from;
    for (const x of inScene) {
      if (x.from - t > rules.maxGap) stretches.push({ scene: sc.id, start: sc.from, from: t, to: x.from });
      t = Math.max(t, x.to);
    }
    if (sc.to - t > rules.maxGap) stretches.push({ scene: sc.id, start: sc.from, from: t, to: sc.to });
  }
  return { opening, stretches };
}

/** The lower-third family: one band over the picture (bottom left, library/templates/*lower-third.html). */
export const BAND_TEMPLATES = Object.freeze(["lower-third", "brand-lower-third"]);
/** Where a lower third sits, in shares of the frame: 6% in, its bottom 20% up (approximate, for the cover rule). */
export const BAND_BOX = Object.freeze({ x: 0.06, y: 0.64, w: 0.44, h: 0.16 });

const overlapArea = (a, b) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));

/**
 * Labels that get in the way: two bands on screen at once (one label at a time), or a band over what a highlight
 * points at (the coordinator, 2026-12-11: "none covering the thing being shown"). [{at, until, scene, why}]
 */
export function labelClashes(plan, { minOverlap = 0.3, cover = 0.2, box = BAND_BOX } = {}) {
  const bands = (plan.layers ?? []).filter(l => l.type === "overlay" && BAND_TEMPLATES.includes(l.template)).sort((a, b) => a.at - b.at);
  const marks = (plan.layers ?? []).filter(l => l.template === "highlight-mark" && l.params?.region);
  const out = [];
  for (let i = 0; i < bands.length; i++) {
    const a = bands[i], end = a.at + a.duration;
    for (const b of bands.slice(i + 1)) {
      if (b.at >= end - minOverlap) break;
      out.push({ at: b.at, until: Math.min(end, b.at + b.duration), why: `labels "${a.params?.text}" and "${b.params?.text}" are on screen together; one at a time` });
    }
    for (const m of marks) {
      if (m.at >= end || m.at + m.duration <= a.at) continue;
      const r = m.params.region, area = r.w * r.h;
      if (area > 0 && overlapArea(r, box) / area > cover) out.push({ at: Math.max(a.at, m.at), until: Math.min(end, m.at + m.duration), why: `label "${a.params?.text}" covers what the highlight "${m.params.tag ?? m.params.style}" points at` });
    }
  }
  return out;
}

export const explained = {
  id: "explained",
  title: "Every scene says what to expect, and nothing runs long unexplained",
  async run({ plan, state, options }) {
    const rules = { ...EXPLAIN_RULES, ...(options?.explained ?? {}) };
    const { opening, stretches } = unexplained(plan, state, rules);
    const findings = [
      ...opening.map(sc => finding("fail", `scene ${sc.id} opens with no narration and no label in its first ${rules.openSeconds} s: give its name card a line saying what the viewer will see`, { at: sc.from, until: sc.from + rules.openSeconds, scene: sc.id })),
      ...stretches.map(x => finding("fail", `${r2(x.to - x.from)} s of scene ${x.scene} (from +${r2(x.from - x.start)} s) run with no narration and no label (talk in the take does not explain it to the viewer): add a step label at the beat that starts it, or narration where the take is silent`, { at: x.from, until: x.to, scene: x.scene })),
    ];
    const clashes = labelClashes(plan);
    for (const c of clashes) findings.push(finding("fail", c.why, { at: c.at, until: c.until, scene: sceneOf(plan, c.at) }));
    return { findings, meta: { opening: opening.length, stretches: stretches.length, clashes: clashes.length } };
  },
};
