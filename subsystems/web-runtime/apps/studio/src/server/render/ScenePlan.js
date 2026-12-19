// Scene parts: how a timeline is cut into separately encoded, cached video parts that are joined without
// re-encoding. Pure, so the cut points are unit-tested.
//
// - With explicit scenes (presentation.scenes, resolved by the compiler into plan.scenes) a part never spans two
//   scenes. Where nothing on screen crosses a scene boundary (a cut) the boundary is simply a part boundary, so moving
//   or editing one scene leaves its neighbours' parts untouched. Where a clip does cross it (a transition, an overlap,
//   a title running on), a short "transition" part of OVERLAP seconds each side carries that stretch, so an edit on
//   one side re-encodes that overlap, not the whole neighbour.
// - Without scenes the timeline is cut into the fixed automatic windows (OfflineRenderer.windows).
// - A long scene is split into windows counted from the scene's own start (memory grows with the inputs of one
//   graph), so a scene that moves keeps the same windows.
// Everything is in whole frames: every part is an exact number of frames and the parts add up to the timeline.

export const OVERLAP_SECONDS = 1;

/**
 * @param {{fps: number, duration: number, layers: Array<{at: number, duration: number}>, scenes?: Array<{id: string, start: number, shared?: boolean}>}} plan
 * @param {{windowSeconds?: number, overlapSeconds?: number}} options
 * @returns {Array<{start: number, end: number, startFrame: number, endFrame: number, scene: string|null, kind: "scene"|"transition"|"window", shared: boolean}>}
 */
export function planParts(plan, { windowSeconds = 10, overlapSeconds = OVERLAP_SECONDS } = {}) {
  const F = plan.fps;
  const total = Math.max(1, Math.round(plan.duration * F));
  const frame = t => Math.min(total, Math.max(0, Math.round(t * F)));
  const step = Math.max(1, Math.round(windowSeconds * F));
  const scenes = (plan.scenes ?? []).map(s => ({ id: s.id, shared: Boolean(s.shared), from: frame(s.start) }))
    .filter(s => s.from < total).sort((a, b) => a.from - b.from);

  const pieces = [];
  if (!scenes.length) {
    // the automatic windows: a timeline up to 1.5 windows long is one part
    if (total <= step * 1.5) pieces.push({ from: 0, to: total, scene: null, kind: "window", shared: false });
    else for (let from = 0; from < total; from += step) pieces.push({ from, to: Math.min(total, from + step), scene: null, kind: "window", shared: false });
    return pieces.map(seconds(F));
  }

  const ranges = [];
  if (scenes[0].from > 0) ranges.push({ id: null, shared: false, from: 0 });
  for (const s of scenes) {
    if (ranges.length && ranges.at(-1).from === s.from) ranges.pop(); // two scenes on one frame: the later one wins
    ranges.push(s);
  }
  ranges.forEach((r, i) => { r.to = i + 1 < ranges.length ? ranges[i + 1].from : total; });

  const overlap = Math.max(1, Math.round(overlapSeconds * F));
  let cursor = 0;
  ranges.forEach((range, i) => {
    const next = ranges[i + 1];
    if (next && crosses(plan.layers, range.to / F, 0.5 / F)) {
      const from = Math.max(cursor, range.to - overlap);
      const to = Math.min(next.to, range.to + overlap);
      if (from > cursor) pieces.push({ from: cursor, to: from, scene: range.id, kind: "scene", shared: range.shared });
      pieces.push({ from, to, scene: `${range.id ?? "start"}>${next.id}`, kind: "transition", shared: false });
      cursor = to;
      return;
    }
    if (range.to > cursor) pieces.push({ from: cursor, to: range.to, scene: range.id, kind: "scene", shared: range.shared });
    cursor = Math.max(cursor, range.to);
  });

  // long scenes: windows counted from the scene's own start
  const parts = [];
  for (const p of pieces) {
    if (p.kind !== "scene" || p.to - p.from <= step * 1.5) { parts.push(p); continue; }
    for (let from = p.from; from < p.to; from += step) {
      const to = p.to - (from + step) < step / 2 ? p.to : Math.min(p.to, from + step); // no sliver at the end
      parts.push({ ...p, from, to });
      if (to === p.to) break;
    }
  }
  return parts.map(seconds(F));
}

/** True when a picture layer is on screen on both sides of time `t`. */
export function crosses(layers, t, eps = 1e-3) {
  return layers.some(l => l.at < t - eps && l.at + l.duration > t + eps);
}

/** The parts that make up one scene alone: its own parts plus the transitions into and out of it. */
export function partsOfScene(parts, id) {
  const own = parts.filter(p => p.scene === id || (p.kind === "transition" && p.scene.split(">").includes(id)));
  if (!own.length) return own;
  const first = parts.indexOf(own[0]), last = parts.indexOf(own.at(-1));
  return parts.slice(first, last + 1); // contiguous by construction
}

const seconds = F => p => ({ start: p.from / F, end: p.to / F, startFrame: p.from, endFrame: p.to, scene: p.scene, kind: p.kind, shared: p.shared });

/**
 * The plan with every picture layer on the frame grid of its own scene. Scenes are placed by the
 * clips before them, so a scene usually starts between two frames, and where it starts changes whenever anything
 * earlier on the timeline does (a chapter rendered alone, a settle hold, a retimed clip). Parts are cut on whole
 * frames, so without this each move shifted the scene's layers by a fraction of a frame inside its part, and a clip
 * ending a fraction of a frame into the next scene leaked into that scene's part: the ffmpeg arguments, and so the
 * part keys, changed with the scene's position and nothing was reused.
 *
 * A time t is counted from the start of the scene it falls in (a time within half a frame before a scene's start
 * belongs to that scene) and rounded to whole frames from that scene's first frame; layer ends are placed the same
 * way, so clips that meet at a cut still meet. A layer keeps its media in point: it moves by under half a frame.
 * The timeline's end is placed the same way. Without scenes the grid starts at 0. Pure; returns a new plan.
 */
export function snapLayers(plan) {
  const F = plan.fps;
  const scenes = [{ start: 0, frame: 0 }, ...(plan.scenes ?? []).map(s => ({ start: s.start, frame: Math.round(s.start * F) }))]
    .sort((a, b) => a.frame - b.frame);
  const snap = t => {
    let s = scenes[0];
    for (const x of scenes) if (x.frame <= t * F + 0.5) s = x; else break;
    return s.frame + Math.round((t - s.start) * F);
  };
  const layers = plan.layers.map(l => {
    const from = snap(l.at), to = Math.max(from + 1, snap(l.at + l.duration));
    return { ...l, at: from / F, duration: (to - from) / F };
  });
  // the timeline's end too: the last scene's last part ends there
  return { ...plan, layers, duration: Math.max(1, snap(plan.duration)) / F };
}
