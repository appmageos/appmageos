// Director highlights (engine/Highlights.js): the `highlight` effect on a video clip and the `highlight-mark`
// template page each of its marks renders with. The page draws one mark per frame from studio time (SVG plus one
// HTML tag), so every render is identical; the stroke wobble comes from a seeded noise, never Math.random.
import { z } from "@appmage/app-sdk/server";
import { compositionPage, escapeHtml } from "../compositions/runtime.js";
import { HIGHLIGHT_STYLES, HIGHLIGHT_TEMPLATE, HIGHLIGHT_TIMING } from "../Highlights.js";

const STYLE_IDS = Object.keys(HIGHLIGHT_STYLES);
const color = z.string().regex(/^#[0-9a-fA-F]{3,8}$|^rgba?\([\d\s.,%]+\)$/, "a CSS color like #22d3ee");
const share = z.number().min(-1).max(2);
const rect = z.union([
  z.tuple([share, share, z.number().min(0.001).max(3), z.number().min(0.001).max(3)]),
  z.object({ x: share, y: share, w: z.number().min(0.001).max(3), h: z.number().min(0.001).max(3) }).strict(),
]);
const styleEnum = z.enum(STYLE_IDS).describe(STYLE_IDS.map(s => `${s}: ${HIGHLIGHT_STYLES[s].use}`).join("; "));
const tag = z.string().min(1).max(40).describe("Short tag beside the region, e.g. \"You asked\" or \"Result\" (drawn at 30 px at 1080p)");
const tagSide = z.enum(["auto", "above", "below"]).describe("Where the tag sits; auto is above, below when there is no room");
const dim = z.number().min(0).max(0.8).describe("Spotlight: how much the rest of the frame darkens (0 = none)");
const padding = z.number().min(0).max(80).describe("Space around the region, 1080p pixels");
const radius = z.number().min(0).max(80).describe("Corner radius, 1080p pixels");
const box4 = z.tuple([z.number().min(-2).max(3), z.number().min(-2).max(3), z.number().min(0).max(3), z.number().min(0).max(3)]);
const words = z.object({
  at: z.number().min(0).describe("Clip seconds the first frame is at (the mark's `from` when measured)"),
  frames: z.array(z.object({
    t: z.number().min(0).describe("Seconds from `at`"),
    lines: z.array(box4).max(8).describe("Each line of the words, [x, y, w, h] shares of the recording; [] before the first key"),
  }).strict()).min(1).max(400),
  source: z.object({
    take: z.string().max(200).describe("The take the words were measured on"),
    how: z.enum(["frames", "typed-mark"]).describe("frames: read off the take's frames; typed-mark: the take's own text measure at typing time"),
  }).strict(),
}).strict().describe("Where the typed words are over the mark (measured on the take, never typed: render/TypedText.js); style underline draws its highlighter band behind them, and without them a ring on the field");

export function registerHighlight(registry) {
  registry.register({
    id: "highlight", kind: "effect", title: "Director highlight",
    description: "Draw the viewer's eye to the input (what was said or typed) and the output (the result) of a moment: a light spotlight dims the rest of the frame, a rounded, slightly hand-drawn mark draws itself on and fades, with an optional short tag. Each mark has a `region` in shares of the recording ([x, y, w, h], like redact and the camera's regions) and a time range in clip seconds; it follows the clip's box, fit and camera, so it stays on its target through zooms. Styles: ripple or soundwave (voice input), underline (typed input: a highlighter band behind the typed words, from the mark's measured `words`; without them, as on a clicked button, a ring hugging the element), pulse, wipe or lift (results), frame (approvals and warnings), aim (Spark points at it: an arrow from Spark's hand, from the effect's `spark` box, and a soft frame; `aim: true` adds the arrow to any style). One mark at a time; 0.8-8 s each (2.6 s by default).",
  }, z.object({
    marks: z.array(z.object({
      from: z.number().min(0).describe("Clip seconds the mark starts"),
      to: z.number().min(0).optional().describe(`Clip seconds it ends (default from + duration)`),
      duration: z.number().min(HIGHLIGHT_TIMING.minDuration).max(HIGHLIGHT_TIMING.maxDuration).optional().describe(`Seconds it lasts when \`to\` is not given (default ${HIGHLIGHT_TIMING.defaultDuration})`),
      region: rect.describe("[x, y, w, h] shares of the recording"),
      style: styleEnum,
      tag: tag.optional(),
      tagSide: tagSide.optional(),
      aim: z.boolean().optional().describe("Also draw Spark's arrow toward it (always on for style aim); needs the effect's `spark`"),
      accent: color.optional().describe("This mark's colour (default: the role's colour from the palette)"),
      dim: dim.optional(),
      padding: padding.optional(),
      radius: radius.optional(),
      note: z.string().max(200).optional(),
      words: words.optional(),
      source: z.object({
        take: z.string().max(200).describe("The take asset the region was measured on"),
        mark: z.string().max(200).optional().describe("The take's mark that recorded the element's rect (label, #n for the nth)"),
        target: z.string().max(200).optional().describe("The click the region was taken from (cursor mark label, #n)"),
        look: z.union([z.string().max(120), z.record(z.unknown())]).optional().describe("The look the take was recorded in"),
        text: z.string().max(200).optional().describe("Text the target shows, for an OCR check"),
      }).strict().optional().describe("Where the region came from (written when it is resolved from a recorded rect, never typed): the QA gate checks it"),
    }).strict()).min(1).max(40),
    accent: color.optional().describe("Wished colour for result marks; kept only when it differs from the chapter accent and the other roles"),
    palette: z.object({ input: color.optional(), result: color.optional(), approval: color.optional() }).strict().optional()
      .describe("Role colours (default coral input #fb7185, cyan result #22d3ee, amber approval #f59e0b); a colour that clashes with the chapter accent or another role is replaced by the next brand colour that does not (Highlights.resolveHighlightPalette)"),
    chapterAccent: color.optional().describe("The chapter's accent: input, result and approval marks are always coloured unlike it and unlike each other"),
    dim: dim.default(0.4),
    spark: z.object({
      region: rect.describe("[x, y, w, h] shares of the recording: Spark's box"),
      source: z.object({
        take: z.string().max(200).describe("The take Spark's place was recorded in"),
        look: z.union([z.string().max(120), z.record(z.unknown())]).optional().describe("The look (its spark park spot) of that take"),
      }).strict().describe("Where the box came from (written when it is resolved from the take's look, never typed)"),
    }).strict().optional().describe("Where Spark stands in the recording, for the arrows of `aim` marks (from the take's parked spot)"),
  }), {
    video: () => [], // drawn as overlay layers by the compiler (engine/Highlights.expandHighlights), not as filters
    overlay: HIGHLIGHT_TEMPLATE,
  });

  registry.register({
    id: HIGHLIGHT_TEMPLATE, kind: "template", title: "Highlight mark",
    description: "One director highlight over the frame: spotlight, a drawn-on mark in one of the highlight styles and an optional tag. `region` is in shares of the frame; the `highlight` effect fills `track` (the region per frame through the camera) so the mark follows zooms. Usable on its own over any picture.",
  }, z.object({
    region: rect.describe("[x, y, w, h] shares of the frame"),
    track: z.array(z.object({ t: z.number().min(0), x: z.number(), y: z.number(), w: z.number(), h: z.number() }).strict()).max(2000).optional()
      .describe("The region per time (seconds from the mark's start, shares of the frame); filled by the highlight effect"),
    style: styleEnum.default("pulse"),
    words: z.array(z.object({ t: z.number().min(0), lines: z.array(box4).max(8) }).strict()).max(400).optional()
      .describe("Style underline: the words' lines per time (seconds from the mark's start; [x, y, w, h] as shares of `region`, so they follow it through the camera); filled by the highlight effect"),
    tag: tag.optional(),
    tagSide: tagSide.default("auto"),
    aim: z.boolean().default(false).describe("Draw Spark's arrow from `spark` toward the region (style aim always does)"),
    spark: rect.optional().describe("Spark's box, [x, y, w, h] shares of the frame: where the arrow starts"),
    sparkTrack: z.array(z.object({ t: z.number().min(0), x: z.number(), y: z.number(), w: z.number(), h: z.number() }).strict()).max(2000).optional()
      .describe("Spark's box per time (seconds from the mark's start, shares of the frame); filled by the highlight effect"),
    accent: color.default("#22d3ee"),
    dim: dim.default(0.4),
    padding: padding.default(12),
    radius: radius.default(16),
    seed: z.number().int().min(1).max(1e6).default(7).describe("Seed of the hand-drawn wobble"),
  }), {
    defaultDuration: HIGHLIGHT_TIMING.defaultDuration,
    html: ({ params, width, height, duration, locale, fps = 30, safe }) => highlightPage({ params, width, height, duration, locale, fps, safe }),
  });
  return registry;
}

const ICONS = {
  // mic for voice, text cursor for typing, check for results, alert for approvals (24-unit boxes, stroked)
  input: '<path d="M12 3a3 3 0 0 1 3 3v6a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3z"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/>',
  typed: '<path d="M9 4h6M9 20h6M12 4v16"/>',
  result: '<path d="M4.5 12.5l4.5 4.5L19.5 6.5"/>',
  approval: '<path d="M12 3.5l9 16H3z"/><path d="M12 10v4.5M12 17.2v.3"/>',
  music: '<path d="M9 18V5.5l11-2V16"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="17.5" cy="16" r="2.5"/>',
};

/** The page for one mark. Exported for tests. */
export function highlightPage({ params, width, height, duration, locale = "en", fps = 30, safe = null }) {
  const box = r => (Array.isArray(r) ? { x: r[0], y: r[1], w: r[2], h: r[3] } : r);
  const p = { ...params, region: box(params.region), ...(params.spark ? { spark: box(params.spark) } : {}) };
  const role = HIGHLIGHT_STYLES[p.style]?.role ?? "result";
  const icon = p.style === "underline" ? ICONS.typed : p.style === "music" ? ICONS.music : ICONS[role];
  const data = { p, W: width, H: height, D: duration, fps, safe: safe ?? {}, T: HIGHLIGHT_TIMING };
  return compositionPage({
    width, height, locale, params: p,
    css: `
svg.hl { position:absolute; inset:0; width:${width}px; height:${height}px; overflow:visible; }
.tag { position:absolute; left:0; top:0; display:flex; align-items:center; gap: calc(10*var(--u)); white-space:nowrap;
       padding: calc(9*var(--u)) calc(20*var(--u)) calc(9*var(--u)) calc(14*var(--u)); border-radius: 999px;
       font: 700 calc(30*var(--u))/1.1 "Outfit", "Inter", "Noto Sans", sans-serif; letter-spacing: .01em;
       box-shadow: 0 calc(10*var(--u)) calc(28*var(--u)) rgba(0,0,0,.5), inset 0 calc(1.5*var(--u)) 0 rgba(255,255,255,.35);
       opacity: 0; will-change: transform, opacity; }
.tag svg { width: calc(28*var(--u)); height: calc(28*var(--u)); fill:none; stroke: currentColor; stroke-width: 2.4; stroke-linecap: round; stroke-linejoin: round; }`,
    body: `<svg class="hl" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">
<defs>
  <filter id="feather" filterUnits="userSpaceOnUse" x="0" y="0" width="${width}" height="${height}"><feGaussianBlur id="featherBlur" stdDeviation="10"/></filter>
  <filter id="glow" filterUnits="userSpaceOnUse" x="0" y="0" width="${width}" height="${height}"><feGaussianBlur id="glowBlur" stdDeviation="6"/></filter>
  <filter id="shadow" filterUnits="userSpaceOnUse" x="0" y="0" width="${width}" height="${height}"><feGaussianBlur id="shadowBlur" stdDeviation="22"/></filter>
  <mask id="spot" maskUnits="userSpaceOnUse" x="0" y="0" width="${width}" height="${height}"><rect width="${width}" height="${height}" fill="#fff"/><rect id="hole" fill="#000" filter="url(#feather)"/><rect id="sparkHole" fill="#000" filter="url(#feather)" width="0" height="0"/></mask>
  <mask id="outside" maskUnits="userSpaceOnUse" x="0" y="0" width="${width}" height="${height}"><rect width="${width}" height="${height}" fill="#fff"/><rect id="inside" fill="#000"/></mask>
  <clipPath id="within"><rect id="clipRect"/></clipPath>
  <linearGradient id="sheen" x1="0" y1="0" x2="1" y2="0">
    <stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset=".5" stop-color="#fff" stop-opacity=".3"/><stop offset="1" stop-color="#fff" stop-opacity="0"/>
  </linearGradient>
</defs>
<rect id="dim" width="${width}" height="${height}" fill="rgb(3,5,12)" fill-opacity="0" mask="url(#spot)"/>
<g id="under"></g>
<g id="marks"></g>
<g id="trail"></g>
<g id="arrow"></g>
</svg>
<div class="tag" id="tag">${p.tag ? `<svg viewBox="0 0 24 24">${icon}</svg><span>${escapeHtml(p.tag)}</span>` : ""}</div>`,
    script: PAGE_SCRIPT.replace("__DATA__", JSON.stringify(data).replace(/</g, "\\u003c")),
  });
}

// The drawing, per frame. Kept as plain page JS (no imports): the page must stand alone in WebKit.
const PAGE_SCRIPT = String.raw`
const { p, W, H, D, fps, safe, T } = __DATA__;
const u = Math.min(W, H) / 1080;
const NS = "http://www.w3.org/2000/svg";
const $ = id => document.getElementById(id);
const clamp01 = v => Math.min(1, Math.max(0, v));
const easeInOut = x => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);
const easeOut = x => 1 - Math.pow(1 - x, 3);
const backOut = x => { const c = 1.70158; return 1 + (c + 1) * Math.pow(x - 1, 3) + c * Math.pow(x - 1, 2); };
const rnd = window.__studio.random(p.seed);
const phase = [rnd() * 6.283, rnd() * 6.283, rnd() * 6.283, rnd() * 6.283];
// smooth seeded wobble along a stroke, s in [0, 1+]: the "slightly hand-drawn" line
const wob = s => Math.sin(s * 6.283 * 2 + phase[0]) * 0.5 + Math.sin(s * 6.283 * 5 + phase[1]) * 0.32 + Math.sin(s * 6.283 * 11 + phase[2]) * 0.18;
const accent = p.accent;
// dark tag text on light accents, white on dark ones
const lum = (() => { const c = document.createElement("canvas").getContext("2d"); c.fillStyle = accent; const h = c.fillStyle; if (!/^#/.test(h)) return 0.6;
  const n = parseInt(h.slice(1), 16), ch = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
  return 0.2126 * ch(n >> 16 & 255) + 0.7152 * ch(n >> 8 & 255) + 0.0722 * ch(n & 255); })();
const tagEl = $("tag");
tagEl.style.background = accent; tagEl.style.color = lum > 0.28 ? "#0a0d16" : "#ffffff";
if (!p.tag) tagEl.remove();
$("featherBlur").setAttribute("stdDeviation", 12 * u);
$("glowBlur").setAttribute("stdDeviation", 7 * u);
$("shadowBlur").setAttribute("stdDeviation", 22 * u);

/** A box in frame shares at time t: its track interpolated, else the box itself. */
function trackAt(t, r, k) {
  if (k && k.length) {
    if (t <= k[0].t) r = k[0];
    else if (t >= k[k.length - 1].t) r = k[k.length - 1];
    else for (let i = 1; i < k.length; i++) if (t < k[i].t) {
      const a = k[i - 1], b = k[i], f = (t - a.t) / Math.max(1e-6, b.t - a.t);
      r = { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, w: a.w + (b.w - a.w) * f, h: a.h + (b.h - a.h) * f };
      break;
    }
  }
  return r;
}

/** The region in frame pixels at time t (track interpolated), padded. */
function rectAt(t) {
  const r = trackAt(t, p.region, p.track), pad = p.padding * u;
  return { x: r.x * W - pad, y: r.y * H - pad, w: r.w * W + 2 * pad, h: r.h * H + 2 * pad };
}
/** The region itself (unpadded) in frame pixels at time t: the target field. */
function fieldAt(t) {
  const r = trackAt(t, p.region, p.track);
  return { x: r.x * W, y: r.y * H, w: r.w * W, h: r.h * H };
}
/**
 * Style underline: the typed words' lines in frame pixels at time t (p.words, shares of the region per time), or null
 * when the mark has no measured words. Between two samples with the same lines a line's reach is interpolated, so the
 * band grows smoothly with the typing; a sample with another set of lines (a wrap) is taken as it comes.
 */
function wordsAt(t) {
  const k = p.words;
  if (!k || !k.length) return null;
  let i = 0;
  while (i + 1 < k.length && k[i + 1].t <= t) i++;
  const a = k[i], b = k[i + 1];
  let lines = a.lines;
  if (b && t > a.t && b.lines.length === a.lines.length && a.lines.every((l, j) => Math.abs(l[1] - b.lines[j][1]) < 0.05)) {
    const f = (t - a.t) / Math.max(1e-6, b.t - a.t);
    lines = a.lines.map((l, j) => [l[0] + (b.lines[j][0] - l[0]) * f, l[1], l[2] + (b.lines[j][2] - l[2]) * f, l[3]]);
  }
  const F = fieldAt(t);
  return lines.map(l => ({ x: F.x + l[0] * F.w, y: F.y + l[1] * F.h, w: l[2] * F.w, h: l[3] * F.h }));
}
/**
 * The words' line height over the mark (shares of the region): every band has it, so they match. The upper quartile of
 * the measured lines, so letters that hang below the line count and a stray tall sample does not.
 */
const wordsLineH = (() => {
  const hs = p.words ? p.words.flatMap(f => f.lines.map(l => l[3])).sort((a, b) => a - b) : [];
  return hs.length ? hs[Math.min(hs.length - 1, Math.floor(hs.length * 0.75))] : 0;
})();
/** When the first words show (seconds into the mark): the band's sweep starts there. */
const wordsFrom = p.words ? (p.words.find(f => f.lines.length) || { t: Infinity }).t : Infinity;

/**
 * The highlighter bands behind the words at time t: one per line, a little taller than the letters and a little
 * wider than the words, never outside the field (the region's sides; its top and bottom grow with a field that grew
 * as the text wrapped), sweeping left to right over the lines in reading order as the words appear.
 */
function bandsAt(t, lines) {
  const F = fieldAt(t), lh = wordsLineH * F.h;
  const sweep = easeInOut(clamp01((t - Math.max(0.1, wordsFrom)) / T.drawOn));
  const total = lines.reduce((n, l) => n + l.w, 0);
  let left = sweep * total;
  const out = [];
  for (const l of lines) {
    const show = Math.min(l.w, Math.max(0, left));
    left -= l.w;
    if (show <= 0.5) continue;
    const padX = 0.2 * lh, padY = 0.1 * lh;
    const x0 = Math.max(F.x, l.x - padX), x1 = Math.min(F.x + F.w, l.x + show + (show >= l.w - 0.5 ? padX : 0));
    if (x1 - x0 < 1) continue;
    out.push({ x: x0, y: l.y - padY, w: x1 - x0, h: lh + 2 * padY });
  }
  return out;
}
function unionBox(list) {
  const x0 = Math.min(...list.map(b => b.x)), y0 = Math.min(...list.map(b => b.y));
  const x1 = Math.max(...list.map(b => b.x + b.w)), y1 = Math.max(...list.map(b => b.y + b.h));
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** Spark's box in frame pixels at time t, or null (no arrow). */
function sparkAt(t) {
  if (!(p.aim || p.style === "aim") || !p.spark) return null;
  const r = trackAt(t, p.spark, p.sparkTrack);
  return { x: r.x * W, y: r.y * H, w: r.w * W, h: r.h * H };
}

/** A point at perimeter distance d along a rounded rectangle (clockwise from the top edge), with its outward normal. */
function perim(R, rr, d) {
  const sw = Math.max(0, R.w - 2 * rr), sh = Math.max(0, R.h - 2 * rr), arc = Math.PI * rr / 2;
  const L = 2 * sw + 2 * sh + 4 * arc;
  d = ((d % L) + L) % L;
  const segs = [
    [sw, s => ({ x: R.x + rr + s, y: R.y, nx: 0, ny: -1 })],
    [arc, s => { const a = -Math.PI / 2 + s / Math.max(rr, 1e-6); return { x: R.x + R.w - rr + rr * Math.cos(a), y: R.y + rr + rr * Math.sin(a), nx: Math.cos(a), ny: Math.sin(a) }; }],
    [sh, s => ({ x: R.x + R.w, y: R.y + rr + s, nx: 1, ny: 0 })],
    [arc, s => { const a = s / Math.max(rr, 1e-6); return { x: R.x + R.w - rr + rr * Math.cos(a), y: R.y + R.h - rr + rr * Math.sin(a), nx: Math.cos(a), ny: Math.sin(a) }; }],
    [sw, s => ({ x: R.x + R.w - rr - s, y: R.y + R.h, nx: 0, ny: 1 })],
    [arc, s => { const a = Math.PI / 2 + s / Math.max(rr, 1e-6); return { x: R.x + rr + rr * Math.cos(a), y: R.y + R.h - rr + rr * Math.sin(a), nx: Math.cos(a), ny: Math.sin(a) }; }],
    [sh, s => ({ x: R.x, y: R.y + R.h - rr - s, nx: -1, ny: 0 })],
    [arc, s => { const a = Math.PI + s / Math.max(rr, 1e-6); return { x: R.x + rr + rr * Math.cos(a), y: R.y + rr + rr * Math.sin(a), nx: Math.cos(a), ny: Math.sin(a) }; }],
  ];
  for (const [len, at] of segs) { if (d <= len) return at(d); d -= len; }
  return segs[0][1](0);
}

/**
 * A hand-drawn loop around R: starts a little into the top edge, runs once round and overshoots past its start
 * slightly outside, as a marker would; drawn up to fraction 'upto'. Returns path data.
 */
function loopPath(R, rr, upto, wobble) {
  const sw = Math.max(0, R.w - 2 * rr), sh = Math.max(0, R.h - 2 * rr);
  const L = 2 * sw + 2 * sh + 2 * Math.PI * rr, over = 0.07, start = sw * 0.12;
  const n = 180, last = Math.max(1, Math.round(n * clamp01(upto)));
  const pts = [];
  for (let i = 0; i <= last; i++) {
    const s = (i / n) * (1 + over);
    const q = perim(R, rr, start + s * L);
    const drift = (s > 1 ? (s - 1) / over * 5 * u : 0) - (s < 0.05 ? (0.05 - s) / 0.05 * 3 * u : 0);
    const off = wobble * wob(s) + drift;
    pts.push((i ? "L" : "M") + (q.x + q.nx * off).toFixed(1) + " " + (q.y + q.ny * off).toFixed(1));
  }
  return pts.join("");
}

function roundRect(R, rr) {
  rr = Math.min(rr, R.w / 2, R.h / 2);
  return "M" + (R.x + rr) + " " + R.y + "H" + (R.x + R.w - rr) + "A" + rr + " " + rr + " 0 0 1 " + (R.x + R.w) + " " + (R.y + rr) +
    "V" + (R.y + R.h - rr) + "A" + rr + " " + rr + " 0 0 1 " + (R.x + R.w - rr) + " " + (R.y + R.h) + "H" + (R.x + rr) +
    "A" + rr + " " + rr + " 0 0 1 " + R.x + " " + (R.y + R.h - rr) + "V" + (R.y + rr) + "A" + rr + " " + rr + " 0 0 1 " + (R.x + rr) + " " + R.y + "Z";
}
const inflate = (R, d) => ({ x: R.x - d, y: R.y - d, w: R.w + 2 * d, h: R.h + 2 * d });

// A small retained scene: elements created once, attributes set per frame. Spark's arrow has its own layers (its
// trail, then the arrow over every mark), so the stacking never depends on which frame was drawn first.
const pool = new Map();
function el(parent, key, tag, attrs) {
  let e = pool.get(key);
  if (!e) { e = document.createElementNS(NS, tag); $(parent).appendChild(e); pool.set(key, e); }
  e.style.display = "";
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  return e;
}
const hideAll = () => { for (const e of pool.values()) e.style.display = "none"; };

/** A stroke with a soft glow under a crisp core and a thin bright highlight: the premium marker look. */
function stroke(key, d, { width, opacity = 1, glow = 0.55, core = accent, sheen = true, parent = "marks" }) {
  el(parent, key + ":g", "path", { d, fill: "none", stroke: accent, "stroke-width": width * 2.4, "stroke-linecap": "round", "stroke-linejoin": "round", filter: "url(#glow)", opacity: glow * opacity });
  el(parent, key + ":c", "path", { d, fill: "none", stroke: core, "stroke-width": width, "stroke-linecap": "round", "stroke-linejoin": "round", opacity });
  if (sheen) el(parent, key + ":s", "path", { d, fill: "none", stroke: "#fff", "stroke-width": Math.max(1, width * 0.28), "stroke-linecap": "round", "stroke-linejoin": "round", opacity: 0.55 * opacity });
}
function tipAt(d, opacity) {
  const m = /([-\d.]+) ([-\d.]+)$/.exec(d);
  if (!m) return;
  el("marks", "tip:g", "circle", { cx: m[1], cy: m[2], r: 13 * u, fill: accent, filter: "url(#glow)", opacity: 0.9 * opacity });
  el("marks", "tip:c", "circle", { cx: m[1], cy: m[2], r: 4.5 * u, fill: "#fff", opacity });
}

function ring(key, R, rr, k, opacity) { // k in [0,1]: an expanding, fading ring
  if (k <= 0 || k >= 1) return;
  const e = easeOut(k);
  el("marks", key, "path", { d: roundRect(inflate(R, e * 44 * u), rr + e * 40 * u), fill: "none", stroke: accent, "stroke-width": (6 - 4.5 * e) * u, opacity: (1 - k) * opacity });
}

function placeTag(R, t, fade, below) {
  if (!p.tag) return;
  const k = clamp01((t - 0.45) / 0.35);
  const tw = tagEl.offsetWidth, th = tagEl.offsetHeight, m = 24 * u, gap = 14 * u;
  const lo = (safe.top || 0) * H + m, hi = H - (safe.bottom || 0) * H - m;
  let y = R.y - th - gap;
  const wantBelow = p.tagSide === "below" || (p.tagSide !== "above" && y < lo);
  if (wantBelow) y = R.y + R.h + gap + below;
  y = Math.min(Math.max(y, lo), hi - th);
  const x = Math.min(Math.max(R.x, (safe.left || 0) * W + m), W - (safe.right || 0) * W - m - tw);
  const s = 0.94 + 0.06 * backOut(k), dy = (1 - easeOut(k)) * 10 * u * (wantBelow ? -1 : 1);
  tagEl.style.transform = "translate(" + x.toFixed(1) + "px," + (y + dy).toFixed(1) + "px) scale(" + s.toFixed(4) + ")";
  tagEl.style.transformOrigin = "0 50%";
  tagEl.style.opacity = (easeOut(k) * fade).toFixed(3);
}

/** From (ox, oy) inside box B along the unit direction (dx, dy): the distance to B's edge. */
function exitBox(B, ox, oy, dx, dy) {
  let m = Infinity;
  if (dx > 1e-9) m = Math.min(m, (B.x + B.w - ox) / dx); else if (dx < -1e-9) m = Math.min(m, (B.x - ox) / dx);
  if (dy > 1e-9) m = Math.min(m, (B.y + B.h - oy) / dy); else if (dy < -1e-9) m = Math.min(m, (B.y - oy) / dy);
  return Number.isFinite(m) ? Math.max(0, m) : 0;
}

/**
 * Spark's arrow: a gentle curve from Spark's hand (the side of its box facing the target, at hand height) to just
 * outside the target. The curve bows upward (or, for a near-vertical throw, toward the frame's middle), so every arrow
 * of the film reads the same. Returns the curve sampled by arc length ({pts, len}), or null when Spark and the target
 * are too close for an arrow.
 */
function arrowCurve(S, R) {
  const hx = S.x + S.w / 2, hy = S.y + S.h * 0.65; // the hands' height in Spark's box (its halo is the top of the box)
  const cx = R.x + R.w / 2, cy = R.y + R.h / 2;
  let dx = cx - hx, dy = cy - hy;
  const d = Math.hypot(dx, dy);
  if (d < 1e-6) return null;
  dx /= d; dy /= d;
  const a = exitBox(inflate(S, -S.w * 0.12), hx, hy, dx, dy) + 8 * u; // leave from the body's edge, not the box's empty corner
  const b = exitBox(inflate(R, 18 * u), cx, cy, -dx, -dy);
  const x0 = hx + dx * a, y0 = hy + dy * a, x1 = cx - dx * b, y1 = cy - dy * b;
  const len0 = (x1 - x0) * dx + (y1 - y0) * dy;
  if (len0 < T.aim.minLength * u) return null;
  // the bow: perpendicular to the throw, toward up (or the frame's middle for a near-vertical throw)
  let nx = -dy, ny = dx;
  const flip = Math.abs(dx) > 0.35 ? ny > 0 : (nx > 0) !== ((x0 + x1) / 2 < W / 2);
  if (flip) { nx = -nx; ny = -ny; }
  const bow = Math.min(0.18 * len0, 140 * u);
  const qx = (x0 + x1) / 2 + nx * bow, qy = (y0 + y1) / 2 + ny * bow;
  const n = 64, raw = [];
  for (let i = 0; i <= n; i++) {
    const s = i / n, m = 1 - s;
    raw.push({ x: m * m * x0 + 2 * m * s * qx + s * s * x1, y: m * m * y0 + 2 * m * s * qy + s * s * y1 });
  }
  let len = 0;
  raw[0].d = 0;
  for (let i = 1; i <= n; i++) { len += Math.hypot(raw[i].x - raw[i - 1].x, raw[i].y - raw[i - 1].y); raw[i].d = len; }
  return { pts: raw, len };
}
/** The point and unit tangent at arc length d along a sampled curve. */
function along(c, d) {
  const P = c.pts;
  d = Math.max(0, Math.min(c.len, d));
  let i = 1;
  while (i < P.length - 1 && P[i].d < d) i++;
  const a = P[i - 1], b = P[i], f = (d - a.d) / Math.max(1e-6, b.d - a.d);
  const tx = b.x - a.x, ty = b.y - a.y, tl = Math.hypot(tx, ty) || 1;
  return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, tx: tx / tl, ty: ty / tl };
}
/** Path data of the curve between arc lengths d0 and d1. */
function slice(c, d0, d1) {
  const out = [along(c, d0)];
  for (const q of c.pts) if (q.d > d0 && q.d < d1) out.push(q);
  out.push(along(c, d1));
  return out.map((q, i) => (i ? "L" : "M") + q.x.toFixed(1) + " " + q.y.toFixed(1)).join("");
}

/**
 * Spark's arrow at time t (seconds into the mark): it leaves Spark's hand and flies along the curve to the target,
 * its tail following, so what rests is a short arrow at the target, still on the line from Spark, nudging gently
 * toward it while Spark talks; a faint dotted trail keeps the line back to Spark. Returns when it lands (s), or null.
 */
function drawArrow(t, S, R, fade) {
  const c = arrowCurve(S, R);
  if (!c) return null;
  const A = T.aim, start = 0.08, fly = Math.min(A.flyMax, Math.max(A.flyMin, D * 0.22));
  const k = easeInOut(clamp01((t - start) / fly));
  if (k <= 0) return start + fly;
  const keep = Math.min(c.len, A.keep * u);
  const landed = clamp01((t - start - fly) / 0.4);
  // once landed, the tip eases back a few pixels and returns, about once a second: "this one"
  const nudge = landed * (0.5 - 0.5 * Math.cos((t - start - fly) * Math.PI * 2 * A.nudgeHz)) * A.nudge * u;
  const head = Math.max(0, c.len * k - nudge), tail = Math.max(0, head - keep * Math.min(1, 0.35 + k));
  // the trail: small dots from Spark's hand to the arrow's tail, fading in behind the flight
  const gap = 22 * u;
  for (let i = 0, d = gap * 0.5; d < tail - gap * 0.4 && i < 80; i++, d += gap) {
    const q = along(c, d);
    el("trail", "trail" + i, "circle", { cx: q.x.toFixed(1), cy: q.y.toFixed(1), r: (2.6 * u).toFixed(2), fill: accent, opacity: (0.5 * fade * clamp01((tail - d) / (gap * 3))).toFixed(3) });
  }
  const body = slice(c, tail, head);
  stroke("arrow", body, { width: 5 * u, opacity: fade, glow: 0.6, parent: "arrow" });
  // the head: a chevron at the tip along the curve's direction, popping to full size as the flight ends
  const tip = along(c, head), hl = A.head * u * (0.55 + 0.45 * easeOut(clamp01(k * 1.25))), ang = A.headAngle * Math.PI / 180;
  const back = (s) => { const ca = Math.cos(s * ang), sa = Math.sin(s * ang); return { x: tip.x - hl * (tip.tx * ca - tip.ty * sa), y: tip.y - hl * (tip.ty * ca + tip.tx * sa) }; };
  const l = back(1), r = back(-1);
  stroke("arrowHead", "M" + l.x.toFixed(1) + " " + l.y.toFixed(1) + "L" + tip.x.toFixed(1) + " " + tip.y.toFixed(1) + "L" + r.x.toFixed(1) + " " + r.y.toFixed(1), { width: 5.5 * u, opacity: fade, glow: 0.7, sheen: false, parent: "arrow" });
  // a soft glint at Spark's hand as the arrow leaves it
  const h0 = along(c, 0), glint = Math.max(0, 1 - Math.abs((t - start - 0.12) / 0.3));
  if (glint > 0) el("arrow", "glint", "circle", { cx: h0.x.toFixed(1), cy: h0.y.toFixed(1), r: (12 * u).toFixed(2), fill: accent, filter: "url(#glow)", opacity: (0.8 * glint * fade).toFixed(3) });
  return start + fly;
}

function draw(t) {
  hideAll();
  let R = rectAt(t);
  const rr = p.radius * u;
  // style underline with measured words: the spotlight and the tag take in every line of them (a field that grew
  // upward as the text wrapped is taller than the measured region, and the tag must not sit on its first line)
  const lines = p.style === "underline" ? wordsAt(t) : null;
  const bands = lines ? bandsAt(t, lines) : null;
  if (lines && lines.length) R = unionBox([R, ...lines.map(l => inflate(l, p.padding * u))]);
  const fade = 1 - easeInOut(clamp01((t - (D - T.fadeOut)) / T.fadeOut));
  const dimEnv = Math.min(easeOut(clamp01(t / 0.35)), fade);
  const drawP = easeInOut(clamp01((t - 0.1) / T.drawOn));
  // spotlight (Spark, when it points, stays lit with its target)
  $("dim").setAttribute("fill-opacity", (p.dim * dimEnv).toFixed(4));
  for (const [k, v] of Object.entries({ x: R.x, y: R.y, width: R.w, height: R.h, rx: rr })) { $("hole").setAttribute(k, v); $("inside").setAttribute(k, v); $("clipRect").setAttribute(k, v); }
  const S = sparkAt(t), SH = S ? inflate(S, 6 * u) : { x: 0, y: 0, w: 0, h: 0 };
  for (const [k, v] of Object.entries({ x: SH.x, y: SH.y, width: SH.w, height: SH.h, rx: Math.min(SH.w, SH.h) / 2 })) $("sparkHole").setAttribute(k, v);
  const landAt = S ? drawArrow(t, S, R, fade) : null;
  const width = 4.5 * u, wobble = 2.2 * u;
  let below = 0;
  switch (p.style) {
    case "aim": {
      // a soft frame that settles onto the target as the arrow lands (straight away when there is no arrow): a wide
      // glow under a clean rim, no wobble, so the arrow carries the motion
      const k = easeOut(clamp01((t - (landAt === null ? 0.1 : landAt - 0.2)) / 0.45));
      const F = inflate(R, (1 - k) * 14 * u);
      el("marks", "aglow", "path", { d: roundRect(F, rr), fill: "none", stroke: accent, "stroke-width": 14 * u, filter: "url(#glow)", opacity: 0.45 * fade * k });
      el("marks", "arim", "path", { d: roundRect(F, rr), fill: "none", stroke: accent, "stroke-width": 3.5 * u, opacity: fade * k });
      el("marks", "arimHi", "path", { d: roundRect(inflate(F, -1.5 * u), Math.max(0, rr - 1.5 * u)), fill: "none", stroke: "#fff", "stroke-width": 1.2 * u, opacity: 0.4 * fade * k });
      break;
    }
    case "underline": {
      // a highlighter band behind the typed words (the rule drawn under the field struck through the
      // chat beneath it): a soft accent band per line, sweeping left to right as the words appear, never outside the
      // field. Without measured words (a clicked button, whose colours a band would muddy; unclear on the take's frames;
      // a hand-placed region), a thin ring hugging the element's own rounded border instead: never a line below it,
      // never a guess.
      if (bands) {
        const hl = wordsLineH * fieldAt(t).h;
        bands.forEach((B, i) => {
          const rx = Math.min(B.h / 2, Math.max(3 * u, 0.28 * hl));
          el("under", "band" + i + ":g", "rect", { x: B.x, y: B.y, width: B.w, height: B.h, rx, fill: accent, filter: "url(#glow)", opacity: (0.22 * fade).toFixed(3) });
          el("under", "band" + i, "rect", { x: B.x, y: B.y, width: B.w, height: B.h, rx, fill: accent, opacity: (0.34 * fade).toFixed(3) });
        });
      } else if (!lines) {
        const F = inflate(rectAt(t), -p.padding * u); // the region itself: the element and a hair around it
        const d = roundRect(F, Math.min(F.h / 2, rr));
        el("marks", "ringGlow", "path", { d, fill: "none", stroke: accent, "stroke-width": 8 * u, filter: "url(#glow)", pathLength: 1, "stroke-dasharray": drawP.toFixed(4) + " 1", opacity: drawP > 0.002 ? 0.35 * fade : 0 });
        el("marks", "ring", "path", { d, fill: "none", stroke: accent, "stroke-width": 2.5 * u, "stroke-linecap": "round", pathLength: 1, "stroke-dasharray": drawP.toFixed(4) + " 1", opacity: drawP > 0.002 ? fade : 0 });
      }
      break;
    }
    case "lift": {
      const k = backOut(clamp01((t - 0.1) / 0.55)), lift = clamp01(k) * 6 * u;
      const L2 = inflate(R, lift);
      el("under", "shadow", "path", { d: roundRect({ ...L2, y: L2.y + 16 * u * clamp01(k) }, rr + lift), fill: "#000", filter: "url(#shadow)", mask: "url(#outside)", opacity: 0.7 * fade * clamp01(k) });
      el("marks", "halo", "path", { d: roundRect(L2, rr + lift), fill: "none", stroke: accent, "stroke-width": 16 * u, filter: "url(#glow)", opacity: 0.5 * fade * clamp01(k) });
      el("marks", "rim", "path", { d: roundRect(L2, rr + lift), fill: "none", stroke: accent, "stroke-width": 3.5 * u, opacity: fade * clamp01(k * 1.4) });
      el("marks", "rimHi", "path", { d: roundRect(inflate(L2, -1.5 * u), rr + lift), fill: "none", stroke: "#fff", "stroke-width": 1.2 * u, opacity: 0.45 * fade * clamp01(k) });
      break;
    }
    case "frame": {
      const snap = easeOut(clamp01((t - 0.05) / 0.3)), body = easeOut(clamp01((t - 0.2) / 0.3));
      const pulse = Math.max(0, Math.sin(clamp01((t - 0.55) / 1.1) * Math.PI * 2)) * (t > 0.55 && t < 1.65 ? 1 : 0);
      const F = inflate(R, 2 * u);
      el("marks", "fglow", "path", { d: roundRect(F, rr), fill: "none", stroke: accent, "stroke-width": 14 * u, filter: "url(#glow)", opacity: (0.35 + 0.35 * pulse) * fade * body });
      el("marks", "frame", "path", { d: roundRect(F, rr), fill: "none", stroke: accent, "stroke-width": 5 * u, opacity: fade * body });
      const c = Math.min(Math.max(28 * u, 0.18 * Math.min(F.w, F.h)), 70 * u) * snap, o = 7 * u;
      const corners = [
        [F.x - o, F.y - o + c, F.x - o, F.y - o, F.x - o + c, F.y - o],
        [F.x + F.w + o - c, F.y - o, F.x + F.w + o, F.y - o, F.x + F.w + o, F.y - o + c],
        [F.x + F.w + o, F.y + F.h + o - c, F.x + F.w + o, F.y + F.h + o, F.x + F.w + o - c, F.y + F.h + o],
        [F.x - o + c, F.y + F.h + o, F.x - o, F.y + F.h + o, F.x - o, F.y + F.h + o - c],
      ];
      corners.forEach((q, i) => stroke("br" + i, "M" + q[0] + " " + q[1] + "L" + q[2] + " " + q[3] + "L" + q[4] + " " + q[5], { width: 9 * u, opacity: fade * (snap > 0.01 ? 1 : 0), glow: 0.6, sheen: false }));
      break;
    }
    default: { // ripple, soundwave, pulse, wipe, music: the hand-drawn loop, then the style's motion
      const d = loopPath(R, rr, drawP, wobble);
      if (p.style === "wipe") {
        const k = easeInOut(clamp01((t - 0.45) / 0.9)), band = Math.min(Math.max(R.w * 0.3, 120 * u), 300 * u);
        el("marks", "tint", "rect", { x: R.x, y: R.y, width: R.w, height: R.h, rx: rr, fill: accent, opacity: 0.09 * fade * easeOut(clamp01((t - 0.3) / 0.4)) });
        if (k > 0 && k < 1) {
          const x = R.x - band * 1.5 + (R.w + band * 3) * k;
          el("marks", "sheen", "rect", { x, y: R.y - R.h, width: band, height: R.h * 3, fill: "url(#sheen)", "clip-path": "url(#within)", transform: "rotate(18 " + (x + band / 2) + " " + (R.y + R.h / 2) + ")" });
        }
      }
      stroke("loop", d, { width, opacity: fade });
      if (drawP < 1) tipAt(d, fade);
      if (p.style === "pulse") { ring("p1", R, rr, (t - 0.75) / 0.75, fade); ring("p2", R, rr, (t - 1.3) / 0.75, fade); }
      if (p.style === "ripple") for (let i = 0; i < 3; i++) { const a = t - 0.55 - i * 0.32; if (a > 0) ring("r" + i, R, rr, (a % 1.0) / 1.0, fade * 0.85); }
      if (p.style === "soundwave") {
        const n = Math.max(12, Math.min(44, Math.round(R.w / (15 * u)))), cy = R.y + R.h + 30 * u, span = R.w * 0.86, x0 = R.x + (R.w - span) / 2;
        for (let i = 0; i < n; i++) {
          const s = n > 1 ? i / (n - 1) : 0.5, show = clamp01((drawP * 1.2 - s) / 0.2);
          if (show <= 0) continue;
          const env = 0.3 + 0.7 * Math.sin(Math.PI * s);
          const a = 0.5 + 0.5 * Math.abs(Math.sin(t * 8.5 + i * 0.75 + phase[3]) * Math.sin(t * 4.7 + i * 1.31));
          const h = (6 + 30 * env * a) * u * show, x = x0 + span * s;
          el("marks", "bar" + i + ":g", "rect", { x: x - 3.5 * u, y: cy - h / 2, width: 7 * u, height: h, rx: 3.5 * u, fill: accent, filter: "url(#glow)", opacity: 0.6 * fade });
          el("marks", "bar" + i, "rect", { x: x - 2.5 * u, y: cy - h / 2, width: 5 * u, height: h, rx: 2.5 * u, fill: accent, opacity: fade });
        }
        below = 50 * u;
      }
      if (p.style === "music") {
        // An equaliser under the region: a few wide bars bouncing to a steady beat (about 112 bpm), so it reads as
        // music, not speech (the soundwave's quick, uneven bars); seeded and a function of t only.
        const n = 9, gap = 9 * u, bw = 12 * u, span = n * bw + (n - 1) * gap, x0 = R.x + (R.w - span) / 2, base = R.y + R.h + 52 * u;
        const beat = t * (112 / 60) * Math.PI * 2;
        for (let i = 0; i < n; i++) {
          const show = clamp01((drawP * 1.25 - i / n) / 0.25);
          if (show <= 0) continue;
          const a = 0.35 + 0.65 * Math.abs(Math.sin(beat / 2 + i * 0.9 + phase[3]) * (0.6 + 0.4 * Math.cos(beat + i * 1.7)));
          const h = (8 + 34 * a) * u * show, x = x0 + i * (bw + gap);
          el("marks", "eq" + i + ":g", "rect", { x: x - 2 * u, y: base - h, width: bw + 4 * u, height: h, rx: 4 * u, fill: accent, filter: "url(#glow)", opacity: 0.55 * fade });
          el("marks", "eq" + i, "rect", { x, y: base - h, width: bw, height: h, rx: 3 * u, fill: accent, opacity: fade });
        }
        below = 64 * u;
      }
    }
  }
  placeTag(R, t, fade, below);
}
window.__studio.onSeek(t => draw(t));
draw(0);
`;
