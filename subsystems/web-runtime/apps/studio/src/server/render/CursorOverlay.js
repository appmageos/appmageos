// The synthetic cursor as a seekable composition page (rendered by the overlay renderer like any other composition,
// frame-exact and cached). The page draws the cursor track (CursorTrack.js) through the video clip's own layout and
// camera keys, so the cursor sits on the zoomed picture; it scales with the zoom like part of the screen, shrinks
// while a button is down, ripples on clicks, fades out while typing (and outside track.visible, when given), and blurs along its motion with the same
// shutter model as the camera (MotionBlur.js): each frame averages `samples` positions over the open shutter.
import { easeAt } from "./Motion.js";

export const CURSOR_STYLE_DEFAULTS = { size: 1.6, theme: "dark", ripple: true, hideWhileTyping: true, scaleWithZoom: true, samples: 8, shutter: 0.5 };

/**
 * @param {object} o
 * @param {object} o.track the clip's cursor track
 * @param {Array} o.camera the video clip's camera keys (clip time)
 * @param {{box: {x,y,w,h}, fit: string, focus: {x,y}}} o.layout where the video clip sits (fractions of the frame)
 * @param {{width, height}} o.output the recorded output, logical pixels (its aspect and the native cursor size)
 * @param {object} o.style CURSOR_STYLE_DEFAULTS overrides
 * @returns {string} the HTML source of the composition
 */
export function cursorCompositionHtml({ track, camera = [], layout = {}, output, style = {} }) {
  const data = {
    rate: track.rate, x: track.x, y: track.y, clicks: track.clicks, downs: track.downs, typing: track.typing, visible: track.visible ?? null,
    camera: [...camera].sort((a, b) => a.t - b.t).map(k => ({ t: k.t, zoom: k.zoom ?? 1, x: k.x ?? 0.5, y: k.y ?? 0.5, ease: k.ease ?? "in-out" })),
    layout: { box: layout.box ?? { x: 0, y: 0, w: 1, h: 1 }, fit: layout.fit ?? "contain", focus: layout.focus ?? { x: 0.5, y: 0.5 } },
    output: { width: output.width, height: output.height },
    style: { ...CURSOR_STYLE_DEFAULTS, ...style },
  };
  const json = JSON.stringify(data).replace(/</g, "\\u003c");
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><style>html,body{margin:0;background:transparent;overflow:hidden}canvas{position:fixed;inset:0}</style></head>
<body><canvas id="c"></canvas>
<script>
const D = ${json};
const easeAt = ${easeAt.toString()};
const canvas = document.getElementById("c");
const ctx = canvas.getContext("2d");
const ARROW = new Path2D("M0 0 L0 17.2 L4.4 13.1 L7.2 19.6 L10 18.4 L7.3 12.1 L12.9 12.1 Z");
const camAt = (t, get, fallback) => {
  const k = D.camera;
  if (!k.length) return fallback;
  if (t <= k[0].t) return get(k[0]);
  for (let i = 1; i < k.length; i++) if (t < k[i].t) {
    const p = (t - k[i - 1].t) / Math.max(1e-6, k[i].t - k[i - 1].t);
    return get(k[i - 1]) + (get(k[i]) - get(k[i - 1])) * easeAt(k[i].ease, p);
  }
  return get(k[k.length - 1]);
};
const trackAt = t => {
  const n = D.x.length;
  const f = Math.min(n - 1, Math.max(0, t * D.rate)), i = Math.floor(f), k = f - i, j = Math.min(n - 1, i + 1);
  return { u: D.x[i] + (D.x[j] - D.x[i]) * k, v: D.y[i] + (D.y[j] - D.y[i]) * k };
};
const within = (list, t) => list.some(r => t >= r.from && t <= r.to);
// A point of the recording (fractions of the output) -> frame pixels through the clip's box, fit and camera,
// exactly as the renderer crops (FfmpegGraph camera: crop origin clamped inside the scaled picture).
function place(u, v, t, W, H) {
  const L = D.layout, b = { x: L.box.x * W, y: L.box.y * H, w: L.box.w * W, h: L.box.h * H };
  const A = D.output.width / D.output.height;
  let fw, fh, ox, oy;
  const wider = b.w / b.h > A;
  if (L.fit === "cover") { fw = wider ? b.w : b.h * A; fh = wider ? b.w / A : b.h; ox = -(fw - b.w) * L.focus.x; oy = -(fh - b.h) * L.focus.y; }
  else { fw = wider ? b.h * A : b.w; fh = wider ? b.h : b.w / A; ox = (b.w - fw) / 2; oy = (b.h - fh) / 2; }
  const Z = camAt(t, k => k.zoom, 1), CX = camAt(t, k => k.x, 0.5), CY = camAt(t, k => k.y, 0.5);
  const cu = (ox + u * fw) / b.w, cv = (oy + v * fh) / b.h;
  const l = Math.min(Z - 1, Math.max(0, CX * Z - 0.5)), tp = Math.min(Z - 1, Math.max(0, CY * Z - 0.5));
  return { X: b.x + (cu * Z - l) * b.w, Y: b.y + (cv * Z - tp) * b.h, scale: fh / D.output.height * (D.style.scaleWithZoom ? Z : 1), box: b };
}
function pressAt(t) {
  let s = 1;
  for (const d of D.downs) {
    if (t >= d.from - 0.06 && t <= d.to + 0.12) {
      const a = Math.min(1, (t - d.from + 0.06) / 0.06), r = t > d.to ? Math.max(0, 1 - (t - d.to) / 0.12) : 1;
      s = Math.min(s, 1 - 0.18 * Math.min(a, r));
    }
  }
  return s;
}
// track.visible (show "clicks"): drawn only in these spans, fading in and out over FADE seconds
const FADE = 0.2;
function shownAt(t) {
  if (!D.visible) return 1;
  let o = 0;
  for (const r of D.visible) o = Math.max(o, Math.min(1, Math.max(0, (t - r.from) / FADE), Math.max(0, (r.to - t) / FADE)));
  return o;
}
function opacityAt(t) {
  if (!D.style.hideWhileTyping) return shownAt(t);
  let o = shownAt(t);
  for (const r of D.typing) {
    const a = Math.min(1, Math.max(0, (t - r.from - 0.3) / 0.2)), z = Math.min(1, Math.max(0, (r.to - t) / 0.25));
    o = Math.min(o, 1 - Math.min(a, z));
  }
  return o;
}
function drawCursor(p, s, alpha) {
  const k = 22 / 19.6 * D.style.size * p.scale * s; // a 22-logical-pixel arrow at size 1
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.translate(p.X, p.Y);
  ctx.scale(k, k);
  ctx.shadowColor = "rgba(0,0,0,0.35)"; ctx.shadowBlur = 3 * k; ctx.shadowOffsetY = 1.2 * k;
  const dark = D.style.theme !== "light";
  ctx.lineJoin = "round";
  ctx.lineWidth = 1.6;
  ctx.strokeStyle = dark ? "#ffffff" : "#111111";
  ctx.stroke(ARROW);
  ctx.shadowColor = "transparent";
  ctx.fillStyle = dark ? "#111111" : "#ffffff";
  ctx.fill(ARROW);
  ctx.restore();
}
function drawRipples(t, W, H) {
  if (!D.style.ripple) return;
  for (const c of D.clicks) {
    const age = t - c.t;
    if (age < 0 || age > 0.5) continue;
    const p = place(c.x, c.y, t, W, H), e = 1 - Math.pow(1 - age / 0.5, 3);
    const r = (6 + 30 * e) * D.style.size * p.scale;
    ctx.save();
    ctx.globalAlpha = 0.55 * (1 - age / 0.5);
    ctx.fillStyle = "rgba(255,255,255,0.35)"; ctx.strokeStyle = "rgba(40,120,255,0.9)"; ctx.lineWidth = 2.2 * D.style.size * p.scale;
    ctx.beginPath(); ctx.arc(p.X, p.Y, r, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    ctx.restore();
  }
}
window.__studio.onSeek(t => {
  const W = window.__studio.frame.width || window.innerWidth, H = window.__studio.frame.height || window.innerHeight;
  if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }
  ctx.globalCompositeOperation = "source-over";
  ctx.clearRect(0, 0, W, H);
  if (!D.x.length) return;
  const fps = window.__studio.frame.fps || 30;
  const p0 = place(trackAt(t).u, trackAt(t).v, t, W, H);
  ctx.save();
  ctx.beginPath(); ctx.rect(p0.box.x, p0.box.y, p0.box.w, p0.box.h); ctx.clip();
  drawRipples(t, W, H);
  const alpha = opacityAt(t);
  if (alpha > 0.01) {
    // the shutter: positions over shutter/fps seconds centred on t; a still cursor is drawn once, crisp
    const base = Math.max(1, Math.round(D.style.samples)), span = D.style.shutter / fps;
    const at = ts => { const q = trackAt(ts); return { p: place(q.u, q.v, ts, W, H), s: pressAt(ts) }; };
    // a fast glide needs more samples than the setting, or the streak shows as separate copies: about one per 1.5 px
    let n = base;
    if (base > 1) {
      const a = at(t - span / 2).p, b = at(t + span / 2).p;
      n = Math.min(64, Math.max(base, Math.ceil(Math.hypot(b.X - a.X, b.Y - a.Y) / 1.5)));
    }
    const pts = [];
    for (let j = 0; j < n; j++) {
      pts.push(at(n > 1 ? t + span * (j / (n - 1) - 0.5) : t));
    }
    const travel = Math.hypot(pts[n - 1].p.X - pts[0].p.X, pts[n - 1].p.Y - pts[0].p.Y) + Math.abs(pts[n - 1].p.scale - pts[0].p.scale) * 20;
    if (n === 1 || travel < 0.75) drawCursor(p0, pressAt(t), alpha);
    else {
      // premultiplied sum of n draws at alpha/n = the average over the open shutter
      ctx.globalCompositeOperation = "lighter";
      for (const q of pts) drawCursor(q.p, q.s, alpha / n);
      ctx.globalCompositeOperation = "source-over";
    }
  }
  ctx.restore();
});
</script></body></html>
`;
}
