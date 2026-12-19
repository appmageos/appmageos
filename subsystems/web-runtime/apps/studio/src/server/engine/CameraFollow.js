// Close-ups that keep the action in frame. A close-up planned from marks (a zoom-hint rectangle, the click that
// focused a field) cannot know how far typed text will run: a long line runs out of the shot and the viewer reads
// half a sentence (readiness reel, 2026-12-09). Given where the picture actually changed while the close-up held
// (render/FrameActivity.changeBoxes over the take), each held close-up that overlaps typing is re-framed:
//   1. everything that changed fits at the planned zoom: the shot shifts just enough to keep it (plus a margin) in;
//   2. it fits at a zoom not much wider (`fitRatio` of the planned one): the shot zooms out to show all of it, still;
//   3. otherwise the camera keeps the zoom and pans with the text, a shot per stretch that fits, arriving before
//      the text reaches the edge and moving no faster than review's pacing allows.
// Pure: keys in, keys out, with a note per change.
import { PACING } from "../render/Review.js";

const r3 = v => Math.round(v * 1000) / 1000;
const clamp = (v, lo, hi) => (lo > hi ? 0.5 : Math.min(hi, Math.max(lo, v)));
const same = (a, b) => Math.abs(a.zoom - b.zoom) < 1e-3 && Math.abs(a.x - b.x) < 1e-3 && Math.abs(a.y - b.y) < 1e-3;

/** The camera at zoom `zoom` that shows `box` (output fractions), centred on it and kept inside the frame. */
export function frameBox(box, zoom) {
  const half = 0.5 / zoom;
  return { zoom: r3(zoom), x: r3(clamp((box.x0 + box.x1) / 2, half, 1 - half)), y: r3(clamp((box.y0 + box.y1) / 2, half, 1 - half)) };
}

/** Whether camera `cam` shows all of `box` (output fractions). */
export function shows(cam, box, eps = 1e-3) {
  const half = 0.5 / cam.zoom;
  return box.x0 >= cam.x - half - eps && box.x1 <= cam.x + half + eps && box.y0 >= cam.y - half - eps && box.y1 <= cam.y + half + eps;
}

const union = boxes => boxes.reduce((u, b) => ({ x0: Math.min(u.x0, b.x0), y0: Math.min(u.y0, b.y0), x1: Math.max(u.x1, b.x1), y1: Math.max(u.y1, b.y1) }),
  { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity });
const inflate = (b, m, aspect) => ({ x0: Math.max(0, b.x0 - m), x1: Math.min(1, b.x1 + m), y0: Math.max(0, b.y0 - m * aspect), y1: Math.min(1, b.y1 + m * aspect) });

/** Held close-ups in a key list: consecutive keys with the same zoomed camera ([{i, j, from, to, cam}]). */
export function holds(keys, duration) {
  const out = [];
  for (let i = 0; i < keys.length; i++) {
    if (keys[i].zoom <= 1.02) continue;
    let j = i;
    while (j + 1 < keys.length && same(keys[j + 1], keys[i])) j++;
    const last = j === keys.length - 1;
    if (j > i || last) out.push({ i, j, from: keys[i].t, to: last ? Math.max(keys[j].t, duration ?? keys[j].t) : keys[j].t, cam: { zoom: keys[i].zoom, x: keys[i].x, y: keys[i].y } });
    i = j;
  }
  return out;
}

/**
 * @param {object} o
 * @param {Array<{t, zoom, x, y}>} o.keys camera keys of the clip (clip seconds)
 * @param {number} o.duration clip length
 * @param {Array<{t, box}>} o.samples where the picture changed (clip seconds; boxes in output fractions)
 * @param {Array<{from, to}>} o.spans when to follow (typing, zoom-hint close-ups); samples outside are ignored
 * @param {number} [o.aspect] output width / height (a margin is the same distance on both axes)
 * @returns {{keys: Array, follows: Array, problems: string[]}}
 */
export function followActivity({ keys, duration, samples, spans, aspect = 16 / 9, margin = 0.035, fitRatio = 0.75, minHold = 1.0, minMove = 0.6, lead = 0.25 }) {
  const sorted = [...(keys ?? [])].sort((a, b) => a.t - b.t);
  const follows = [], problems = [];
  if (!sorted.length || !samples?.length || !spans?.length) return { keys: sorted, follows, problems };
  const inSpan = t => spans.some(s => t >= s.from - 1e-6 && t <= s.to + 1e-6);
  const moveTime = (a, b) => r3(Math.max(minMove, 1.1 * Math.abs(Math.log(b.zoom / a.zoom)) / PACING.maxZoomRate, 1.1 * Math.hypot(a.x - b.x, a.y - b.y) / PACING.maxPanRate));
  const replaced = new Map(); // hold start index -> new keys for keys[i..j]
  for (const h of holds(sorted, duration)) {
    const from = h.i > 0 ? sorted[h.i - 1].t : h.from; // while the camera arrives too
    const seen = samples.filter(s => s.t >= from - 1e-6 && s.t <= h.to + 1e-6 && inSpan(s.t)).sort((a, b) => a.t - b.t);
    if (!seen.length) continue;
    const boxes = seen.map(s => inflate(s.box, margin, aspect));
    const all = union(boxes);
    if (shows(h.cam, all)) continue;
    const key = (t, cam) => ({ t: r3(t), zoom: cam.zoom, x: cam.x, y: cam.y, ease: "in-out" });
    const w = all.x1 - all.x0, hgt = all.y1 - all.y0;
    if (w <= 1 / h.cam.zoom + 1e-6 && hgt <= 1 / h.cam.zoom + 1e-6) {
      // 1. shift just enough
      const half = 0.5 / h.cam.zoom;
      const cam = { zoom: h.cam.zoom, x: r3(clamp(clamp(h.cam.x, all.x1 - half, all.x0 + half), half, 1 - half)), y: r3(clamp(clamp(h.cam.y, all.y1 - half, all.y0 + half), half, 1 - half)) };
      replaced.set(h.i, { j: h.j, keys: sorted.slice(h.i, h.j + 1).map(k => key(k.t, cam)) });
      follows.push({ from: h.from, to: h.to, how: "shift", zoom: cam.zoom, was: h.cam, cam });
      continue;
    }
    const fit = Math.max(1, Math.floor(1000 / Math.max(w, hgt)) / 1000);
    if (fit >= h.cam.zoom * fitRatio || fit <= 1.001) {
      // 2. zoom out to show all of it (or wide, when nothing narrower holds it)
      const cam = frameBox(all, fit);
      replaced.set(h.i, { j: h.j, keys: sorted.slice(h.i, h.j + 1).map(k => key(k.t, cam)) });
      follows.push({ from: h.from, to: h.to, how: "fit", zoom: cam.zoom, was: h.cam, cam });
      continue;
    }
    // 3. pan with the text: stretches that fit one shot at this zoom (narrower if it is too tall for it)
    const zoom = r3(Math.min(h.cam.zoom, Math.max(1, Math.floor(1000 / Math.max(...boxes.map(b => b.y1 - b.y0), hgt)) / 1000)));
    const span = 1 / zoom;
    const stretches = [];
    seen.forEach((s, n) => {
      const cur = stretches.at(-1), b = boxes[n];
      const grown = cur ? union([cur.box, b]) : b;
      if (cur && grown.x1 - grown.x0 <= span && grown.y1 - grown.y0 <= span) { cur.box = grown; cur.to = s.t; return; }
      stretches.push({ from: s.t, to: s.t, box: b });
    });
    const shots = stretches.map(s => ({ ...s, cam: frameBox(s.box, zoom) }));
    const out = [key(h.from, shots[0].cam)];
    let free = h.from + minHold;
    for (let n = 1; n < shots.length; n++) {
      const move = moveTime(shots[n - 1].cam, shots[n].cam);
      // arrive `lead` seconds before the text gets there; never before the last shot has been seen
      const start = Math.max(free, shots[n].from - lead - move);
      if (start + move > h.to) { problems.push(`the text at ${r3(shots[n].from)} s runs on past the close-up's end; it is followed as far as the shot lasts`); break; }
      out.push(key(start, shots[n - 1].cam), key(start + move, shots[n].cam));
      free = start + move + minHold;
    }
    const lastCam = { zoom: out.at(-1).zoom, x: out.at(-1).x, y: out.at(-1).y };
    if (h.to > out.at(-1).t + 1e-6) out.push(key(h.to, lastCam));
    replaced.set(h.i, { j: h.j, keys: out });
    follows.push({ from: h.from, to: h.to, how: "pan", zoom, was: h.cam, shots: shots.length });
  }
  if (!replaced.size) return { keys: sorted, follows, problems };
  let out = [];
  const fresh = new Set();
  for (let i = 0; i < sorted.length; i++) {
    const r = replaced.get(i);
    if (r) { for (const k of r.keys) fresh.add(out.push(k) - 1); i = r.j; continue; }
    out.push(sorted[i]);
  }
  // Moves into and out of a re-framed close-up keep review's pace: the close-up starts a little later or ends a
  // little sooner rather than the camera rushing (the planner timed those moves for the old framing).
  for (let i = 1; i < out.length; i++) {
    const a = out[i - 1], b = out[i];
    if (!(fresh.has(i) || fresh.has(i - 1)) || same(a, b)) continue;
    const need = moveTime(a, b);
    if (b.t - a.t >= need - 1e-6) continue;
    const next = out[i + 1], prev = out[i - 2];
    if (fresh.has(i) && next && same(b, next) && a.t + need < next.t - 1e-6) out[i] = { ...b, t: r3(a.t + need) };
    else if (fresh.has(i - 1) && prev && same(prev, a) && b.t - need > prev.t + 1e-6) out[i - 1] = { ...a, t: r3(b.t - need) };
  }
  // keys stay strictly ordered
  for (let i = 1; i < out.length; i++) if (out[i].t <= out[i - 1].t) out[i] = { ...out[i], t: r3(out[i - 1].t + 0.001) };
  out = out.filter(k => duration === undefined || k.t <= duration + 1e-6);
  return { keys: out, follows, problems };
}
