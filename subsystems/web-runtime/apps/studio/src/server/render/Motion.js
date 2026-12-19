// Keyframes and easing, shared by the compiler (validation, sampling) and the
// ffmpeg graph (per-frame expressions). A keyframe's `ease` shapes the segment
// that ends at it, as in most motion tools: "arrive at this value, easing out".
//
// Two forms of the same curve exist and must agree:
//   - easeAt(name, p)  — JavaScript (client/preview/curves.js), for sampled values and the preview player;
//   - easeExpr(name, P) — an ffmpeg expression over P in [0, 1].

// The JavaScript forms live in the browser-safe client/preview/curves.js (the preview player uses them too).
import { EASES, easeAt, track, sampleAt, animates } from "../../client/preview/curves.js";
export { EASES, easeAt, sampleAt, animates };

export function easeExpr(name, P) {
  switch (name) {
    case "linear": return P;
    case "in": return `pow(${P},3)`;
    case "out": return `(1-pow(1-${P},3))`;
    case "back-out": return `(1+2.70158*pow(${P}-1,3)+1.70158*pow(${P}-1,2))`;
    case "hold": return `gte(${P},1)`;
    case "in-out":
    default: return `if(lt(${P},0.5),4*pow(${P},3),1-pow(2-2*${P},3)/2)`;
  }
}

const n = v => Number(v.toFixed(5)).toString();

/** ffmpeg expression over the time variable T (already clip-relative). */
export function expressionFor(keys, get, T, fallback) {
  const k = track(keys, get);
  if (!k.length) return n(fallback);
  if (k.every(x => x.v === k[0].v)) return n(k[0].v);
  let expr = n(k.at(-1).v);
  for (let i = k.length - 1; i >= 1; i--) {
    const a = k[i - 1], b = k[i];
    const span = Math.max(b.t - a.t, 1e-6);
    const P = `clip((${T}-${n(a.t)})/${n(span)},0,1)`;
    const seg = `(${n(a.v)}+${n(b.v - a.v)}*${easeExpr(b.ease, P)})`;
    expr = `if(lt(${T},${n(b.t)}),${seg},${expr})`;
  }
  return `if(lt(${T},${n(k[0].t)}),${n(k[0].v)},${expr})`;
}

/**
 * Per-frame values where they change, for filters driven by commands (opacity).
 * Returns [{t, v}] including the first frame; frames with an unchanged value
 * are dropped so a steady clip sends no commands.
 */
export function frameSamples(keys, get, { duration, fps, fallback }) {
  const out = [];
  let last;
  const frames = Math.max(1, Math.round(duration * fps));
  for (let f = 0; f < frames; f++) {
    const t = f / fps;
    const v = Math.round(sampleAt(keys, get, t, fallback) * 1000) / 1000;
    if (v !== last) { out.push({ t: Number(t.toFixed(4)), v }); last = v; }
  }
  return out;
}
