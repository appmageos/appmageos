// Shared helpers for the QA gate (qa/QaGate.js): how a compiled plan's layers map back to the takes they show, and
// the finding shape every check returns. Pure: no I/O.

export const r2 = v => Math.round(v * 100) / 100;
export const r3 = v => Math.round(v * 1000) / 1000;

/** One finding: severity fail (blocks a final render), warn (shown, does not block) or info. `code` names what it is, for the rule sets (qa/RuleSets.js) and for the words a person reads. */
export function finding(severity, message, { at = null, until = null, clip = null, scene = null, code, data } = {}) {
  return { severity, message, at: at === null ? null : r2(at), until: until === null ? null : r2(until), clip, scene, ...(code ? { code } : {}), ...(data !== undefined ? { data } : {}) };
}

/** Assets by id and by media path. */
export function assetIndex(state) {
  const assets = state?.assets?.assets ?? [];
  return { byId: new Map(assets.map(a => [a.id, a])), byMedia: new Map(assets.filter(a => a.media).map(a => [a.media, a])) };
}

/** The timeline scene a time falls in (plan.scenes, sorted by start). */
export function sceneAt(plan, t) {
  let hit = null;
  for (const s of [...(plan.scenes ?? [])].sort((a, b) => a.start - b.start)) if (s.start <= t + 1e-6) hit = s;
  return hit?.id ?? null;
}

/**
 * The picture clips that show a recording: plan media layers (not a transition's head or tail copy) with their
 * asset, their source range on the take's own clock [in, in + duration], and where they sit on the timeline.
 */
export function takeLayers(plan, state) {
  const { byMedia } = assetIndex(state);
  return (plan.layers ?? []).filter(l => l.type === "media" && l.mediaKind === "video" && !l.transitionOf).map(l => {
    const asset = byMedia.get(l.media) ?? null;
    const from = l.in ?? 0;
    return { layer: l, asset, take: asset?.facts?.take ?? null, at: l.at, end: l.at + l.duration, from, to: from + l.duration };
  });
}

/** Source time on a layer's take -> timeline time (no speed change inside a layer: a ramp is a derived asset). */
export const toTimeline = (tl, v) => tl.at + (v - tl.from);

/** The union of [from, to] intervals, merged when they touch within `join` s. */
export function union(intervals, join = 0.05) {
  const out = [];
  for (const iv of [...intervals].filter(x => x.to > x.from).sort((a, b) => a.from - b.from)) {
    const last = out.at(-1);
    if (last && iv.from <= last.to + join) last.to = Math.max(last.to, iv.to);
    else out.push({ from: iv.from, to: iv.to });
  }
  return out;
}

/** How much of [from, to] the intervals cover (seconds), and the uncovered pieces. */
export function coverage(span, intervals) {
  let covered = 0;
  const gaps = [];
  let t = span.from;
  for (const iv of union(intervals)) {
    if (iv.to <= t || iv.from >= span.to) continue;
    if (iv.from > t) gaps.push({ from: t, to: Math.min(iv.from, span.to) });
    covered += Math.min(iv.to, span.to) - Math.max(iv.from, t);
    t = Math.max(t, iv.to);
    if (t >= span.to) break;
  }
  if (t < span.to) gaps.push({ from: t, to: span.to });
  return { covered, gaps: gaps.filter(g => g.to - g.from > 1e-6) };
}

/** A take's spoken marks (say / spark) sorted by time. */
export const spokenMarks = take => (take?.markList ?? []).filter(m => m.kind === "say" || m.kind === "spark").sort((a, b) => a.v - b.v);
