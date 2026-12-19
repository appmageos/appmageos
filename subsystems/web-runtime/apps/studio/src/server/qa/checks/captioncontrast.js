// Caption contrast (with the caption plate gone): burned-in caption words stay readable over
// whatever the take shows. For each caption cue (sampled), the caption overlay's own frame says where the glyphs
// are (alpha and white fill); the rendered picture at that moment says what is actually on screen there. The glyph
// fill is compared with the picture just outside the glyph edge (a ring of a few pixels): WCAG contrast
// (L1 + 0.05) / (L2 + 0.05) of the fill's median against the ring's 90th percentile (the brightest tenth of the
// edge, where a light take shows through). Under 4.5:1 fails, naming the clip. A plate (solid) or an outline (none)
// passes; white words straight over a light window do not.
import { finding, r2, sceneAt } from "../common.js";

export const CONTRAST_RULES = Object.freeze({ min: 4.5, maxCues: 40, glyphAlpha: 0.9, glyphLuma: 0.7, ringPercentile: 0.9 });

const lin = c => { const v = c / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
const LIN = Float64Array.from({ length: 256 }, (_, i) => lin(i));
const luma = (d, i) => 0.2126 * LIN[d[i]] + 0.7152 * LIN[d[i + 1]] + 0.0722 * LIN[d[i + 2]];
const quantile = (arr, q) => { if (!arr.length) return null; const s = Float64Array.from(arr).sort(); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };

/**
 * Contrast at the glyph edge. `overlay` {width, height, data RGBA}: the caption layer alone; `picture` {width,
 * height, data RGB}: the frame on screen, the same size. Returns {ratio, glyph, ring, glyphPixels, ringPixels}, or
 * null when the overlay shows no glyphs.
 */
export function glyphEdgeContrast(overlay, picture, rules = CONTRAST_RULES) {
  const { width: W, height: H } = overlay;
  if (picture.width !== W || picture.height !== H) throw new Error(`picture ${picture.width}x${picture.height} is not the overlay's ${W}x${H}`);
  const o = overlay.data, p = picture.data;
  const mask = new Uint8Array(W * H);
  let x0 = W, y0 = H, x1 = -1, y1 = -1, n = 0;
  const alphaMin = rules.glyphAlpha * 255;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const k = y * W + x, i = k * 4;
    if (o[i + 3] >= alphaMin && luma(o, i) >= rules.glyphLuma) { mask[k] = 1; n++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  if (!n) return null;
  // the ring: pixels 2..R+1 px from a glyph (Chebyshev), skipping the one-pixel anti-aliased band that blends the
  // glyph's own white into whatever is next to it; about 2-3 px at 1080p, the edge rather than the line's surroundings
  const R = Math.max(2, Math.round(H / 540));
  const near = new Uint8Array(W * H); // 1: within 1 px of a glyph, 2: within R+1
  const reach = (k0, x, y, r, v) => {
    for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
      const xx = x + dx, yy = y + dy;
      if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
      const kk = yy * W + xx;
      if (!near[kk] || near[kk] > v) near[kk] = v;
    }
  };
  const glyph = [], ring = [];
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    const k = y * W + x;
    if (!mask[k]) continue;
    glyph.push(luma(p, k * 3));
    reach(k, x, y, 1, 1);
    reach(k, x, y, R + 1, 2);
  }
  for (let y = Math.max(0, y0 - R - 1); y <= Math.min(H - 1, y1 + R + 1); y++) for (let x = Math.max(0, x0 - R - 1); x <= Math.min(W - 1, x1 + R + 1); x++) {
    const k = y * W + x;
    if (near[k] === 2 && !mask[k]) ring.push(luma(p, k * 3));
  }
  const g = quantile(glyph, 0.5), r = quantile(ring, rules.ringPercentile);
  const ratio = g >= r ? (g + 0.05) / (r + 0.05) : (r + 0.05) / (g + 0.05);
  return { ratio: r2(ratio), glyph: r2(g), ring: r2(r), glyphPixels: glyph.length, ringPixels: ring.length };
}

/** The caption layers to sample: shown (not turned off by a region), spread evenly over the video. */
export function captionSamples(plan, max = CONTRAST_RULES.maxCues) {
  const caps = (plan.layers ?? []).filter(l => l.type === "overlay" && (l.trackId === "captions" || /^caption-/.test(l.template ?? "")))
    .map(l => ({ layer: l, t: l.at + l.duration * 0.6 })) // past the fade-in, most words lit
    .filter(s => !(s.layer.off ?? []).some(([a, b]) => s.t >= a && s.t < b));
  if (caps.length <= max) return caps;
  return Array.from({ length: max }, (_, i) => caps[Math.floor((i * caps.length) / max)]);
}

export const captioncontrast = {
  id: "captioncontrast",
  title: "Caption words keep 4.5:1 contrast at their edge",
  async run({ plan, captionFrames, options, signal }) {
    const rules = { ...CONTRAST_RULES, ...(options?.captioncontrast ?? {}) };
    const samples = captionSamples(plan, rules.maxCues);
    if (!samples.length) return { skipped: "no burned-in captions" };
    if (!captionFrames) return { skipped: "no render to measure (render once, then run the gate)" };
    const findings = [], measured = [];
    for (const s of samples) {
      if (signal?.aborted) break;
      const frames = await captionFrames(s);
      if (!frames) continue;
      const c = glyphEdgeContrast(frames.overlay, frames.picture, rules);
      if (!c) continue;
      measured.push({ clip: s.layer.clipId, t: r2(s.t), ratio: c.ratio });
      if (c.ratio < rules.min) {
        findings.push(finding("fail", `caption "${String(s.layer.params?.text ?? "").slice(0, 60)}" is ${c.ratio}:1 against the picture at its edge (under ${rules.min}:1; plate ${s.layer.params?.plate ?? "?"}): give it a plate or an outline there (a captions region can set plate)`,
          { at: r2(s.t), clip: s.layer.clipId, scene: sceneAt(plan, s.t), data: c }));
      }
    }
    if (!measured.length) return { skipped: "no caption frames could be read (overlays not cached for this render)" };
    const ratios = measured.map(m => m.ratio);
    return { findings, meta: { cues: measured.length, min: Math.min(...ratios), median: quantile(ratios, 0.5), measured } };
  },
};
