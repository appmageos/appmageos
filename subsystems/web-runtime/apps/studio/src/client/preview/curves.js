// The JavaScript form of Studio's keyframe curves, shared by the engine (server/render/Motion.js, which keeps the
// ffmpeg form of the same curves beside it) and the preview player in the browser. Pure: no imports, no I/O.
// A keyframe's `ease` shapes the segment that ends at it: "arrive at this value, easing out".

export const EASES = ["linear", "in", "out", "in-out", "back-out", "hold"];

export function easeAt(name, p) {
  switch (name) {
    case "linear": return p;
    case "in": return p * p * p;
    case "out": return 1 - (1 - p) ** 3;
    case "back-out": { const c = 1.70158; return 1 + (c + 1) * (p - 1) ** 3 + c * (p - 1) ** 2; }
    case "hold": return p < 1 ? 0 : 1;
    case "in-out":
    default: return p < 0.5 ? 4 * p * p * p : 1 - (-2 * p + 2) ** 3 / 2;
  }
}

/** Keys sorted by time; values read with `get(key)`; undefined values are skipped. */
export function track(keys, get) {
  return keys.filter(k => get(k) !== undefined).map(k => ({ t: k.t, v: get(k), ease: k.ease ?? "in-out" })).sort((a, b) => a.t - b.t);
}

/** Value at time t (seconds from clip start). Before the first key: first value; after the last: last. */
export function sampleAt(keys, get, t, fallback) {
  const k = track(keys, get);
  if (!k.length) return fallback;
  if (t <= k[0].t) return k[0].v;
  for (let i = 1; i < k.length; i++) {
    if (t < k[i].t) {
      const p = (t - k[i - 1].t) / (k[i].t - k[i - 1].t);
      return k[i - 1].v + (k[i].v - k[i - 1].v) * easeAt(k[i].ease, p);
    }
  }
  return k.at(-1).v;
}

/** True when the keyed value actually changes over time. */
export function animates(keys, get) {
  const k = track(keys, get);
  return k.length > 1 && k.some(x => x.v !== k[0].v);
}

// ── the music bed's gain envelope (server/render/AudioDesign.js keeps its ffmpeg form, termExpression) ──
const clamp01 = x => Math.min(1, Math.max(0, x));
const rc = x => 0.5 - 0.5 * Math.cos(Math.PI * clamp01(x)); // raised cosine 0..1

/** 0..1: how much of a bed term ({s, e, a, r, db}) applies at time t (clip time). */
export function windowAt(term, t) {
  return rc((t - (term.s - term.a)) / term.a) * rc((term.e + term.r - t) / term.r);
}

/** The envelope in dB at time t (clip time), as the render's volume filter computes it. */
export function envelopeDb(terms, t) {
  return terms.reduce((sum, term) => sum + term.db * windowAt(term, t), 0);
}

/**
 * A live-mix clip's gain in dB at clip time t: its bed or region envelope (`env`) plus its dialogue level (`level`,
 * server/render/DialogueLevel.js), the same terms the render's volume filters are built from.
 */
export function clipGainDb({ env, level } = {}, t) {
  return (env?.length ? envelopeDb(env, t) : 0) + (level?.length ? envelopeDb(level, t) : 0);
}

/** How much of a clip its fade leaves at clip time t (0 to 1): the graph's fade and afade filters (builtins.js `fade`). */
export function fadeAt(filters = [], t) {
  let left = 1;
  for (const f of filters) {
    const m = typeof f === "string" ? /^a?fade=t=(in|out):st=([\d.]+):d=([\d.]+)(?::alpha=1)?$/.exec(f) : null;
    if (!m) continue;
    const done = Math.min(1, Math.max(0, (t - Number(m[2])) / Number(m[3])));
    left *= m[1] === "in" ? done : 1 - done;
  }
  return left;
}

/**
 * Where in its media a sound clip is at clip time `local`: `in + local`, wrapped by the media's length when the clip
 * loops (a music bed shorter than the film). The live preview stopped the bed at the end of its file (181.97 s, the
 * end of s05) because it ignored `loop`; the render loops it (ffmpeg -stream_loop -1).
 */
export function mediaTimeAt({ in: inn = 0, loop = false } = {}, local, mediaDuration) {
  const t = inn + Math.max(0, local);
  if (!loop || !(mediaDuration > 0) || !Number.isFinite(mediaDuration)) return t;
  return t % mediaDuration;
}
