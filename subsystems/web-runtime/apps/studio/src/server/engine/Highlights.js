// Director highlights: an editorial layer that points the viewer at the input (what the person said or typed) and
// the output (the result) of a moment in a screen recording. It is drawn over the picture like a film director's
// mark, never like part of the app: a light spotlight dims the rest of the frame, a rounded, slightly hand-drawn
// stroke draws itself on and fades, and an optional short tag ("You asked", "Result") names the moment.
//
// The `highlight` effect sits on a video clip, like `redact`: each mark has a region in shares of the recording and
// a time range in clip seconds. The compiler turns every mark into an overlay layer (template `highlight-mark`)
// just above that clip, carrying the region's place in the output frame for every frame: the region is pushed
// through the clip's box, fit and camera keys exactly as the renderer crops (FfmpegGraph / MotionBlur
// cameraFilters), so the mark stays on its target through zooms and pans.
//
// Rules shared by every style (consistent placement and timing, varied looks): one mark at a time per clip; a mark
// lasts 0.8-8 s (2.6 s by default); the stroke draws on over its first 0.7 s and everything fades over its last
// 0.45 s; the tag sits above the region (below when there is no room), inside the frame and clear of the recorded
// desktop's panel (SafeArea). Pure and deterministic: no I/O.
//
// Spark's arrow ("when Spark points at something we need a highlight, and an arrow animation"): a
// mark in style `aim` (or any mark with `aim: true`) also draws a short curved arrow from Spark's hand toward the
// target, from the effect's `spark` box (where the take parked Spark, never typed), through the clip's camera like
// the target. The arrow is one of the mark, so it keeps the one-at-a-time rule; no Spark in view, no arrow.
import { sampleAt } from "../render/Motion.js";

/** The style family: which look suits which moment. */
export const HIGHLIGHT_STYLES = Object.freeze({
  ripple: { role: "input", use: "voice input: rings ripple out from what was said (the voice panel, the mic)" },
  soundwave: { role: "input", use: "voice input: a soundwave draws itself under what was said" },
  underline: { role: "input", use: "typed input: a highlighter band sweeps behind the typed words as they appear (the mark's `words`, measured on the take); without them (a clicked button, unclear frames), a thin ring hugging the element" },
  pulse: { role: "result", use: "a changed setting or a small result: outline plus a pulse ring" },
  wipe: { role: "result", use: "a whole-desktop or large change: outline plus a sweeping light wipe" },
  lift: { role: "result", use: "a document, card or app result: the region lifts with a glow" },
  frame: { role: "approval", use: "a warning or an approval card: a firm amber frame with corner brackets" },
  music: { role: "result", use: "music or audio now playing: the outline with a music-note tag and an equaliser bouncing to a beat under the region" },
  aim: { role: "result", use: "Spark points at it or names it: a curved arrow draws from Spark's hand toward the target, with a soft frame on it (Spark's box is the effect's `spark`; without it, just the frame)" },
});

/** Default colours by role: coral input, cyan result, amber approval (the brand's accent palette). */
export const HIGHLIGHT_PALETTE = Object.freeze({ input: "#fb7185", result: "#22d3ee", approval: "#f59e0b" });

/**
 * The colours a role falls back to, in order, when its own would read as the chapter accent or as another role
 * (input and result always look different from each other and from the chapter's accent).
 */
export const HIGHLIGHT_FALLBACKS = Object.freeze(["#fb7185", "#22d3ee", "#f59e0b", "#34d399", "#ec4899", "#a78bfa", "#f8fafc"]);
/**
 * An approval (a card that needs the person, a warning) is always a warm colour: it never falls back to green or any
 * other success-coded hue (coordinator 2026-12-10). Its own fallbacks, in order: amber, orange, coral.
 */
export const APPROVAL_FALLBACKS = Object.freeze(["#f59e0b", "#fb923c", "#fb7185"]);
/** Warm: saturated, hue within these degrees (red through amber). */
export const WARM_HUES = Object.freeze({ from: 345, to: 50, saturation: 0.25 });
/** Two colours clash when they are this close in RGB, or both saturated and this close in hue (degrees). */
export const HIGHLIGHT_CLASH = Object.freeze({ rgb: 90, hue: 25, saturation: 0.25 });

/** "#rgb", "#rrggbb", "#rrggbbaa" or "rgb(a)(r, g, b, …)" -> [r, g, b] (0-255), or null. */
export function colorRgb(c) {
  const s = String(c ?? "").trim();
  let m = /^#([0-9a-f]{3,4})$/i.exec(s);
  if (m) return [...m[1].slice(0, 3)].map(h => parseInt(h + h, 16));
  m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(s);
  if (m) return [0, 2, 4].map(i => parseInt(m[1].slice(i, i + 2), 16));
  m = /^rgba?\(\s*([\d.]+%?)[\s,]+([\d.]+%?)[\s,]+([\d.]+%?)/i.exec(s);
  if (m) return [m[1], m[2], m[3]].map(v => (v.endsWith("%") ? parseFloat(v) * 2.55 : parseFloat(v)));
  return null;
}

const hueSat = ([r, g, b]) => {
  const [R, G, B] = [r / 255, g / 255, b / 255];
  const max = Math.max(R, G, B), min = Math.min(R, G, B), d = max - min, l = (max + min) / 2;
  if (d === 0) return { h: 0, s: 0 };
  const s = d / (1 - Math.abs(2 * l - 1));
  const h = max === R ? ((G - B) / d) % 6 : max === G ? (B - R) / d + 2 : (R - G) / d + 4;
  return { h: (h * 60 + 360) % 360, s };
};

/** True for a saturated red, coral, orange or amber (WARM_HUES); false for greens, blues, purples, greys. */
export function isWarm(c) {
  const x = colorRgb(c);
  if (!x) return false;
  const { h, s } = hueSat(x);
  return s >= WARM_HUES.saturation && (h >= WARM_HUES.from || h <= WARM_HUES.to);
}

/** True when two colours would read as the same mark colour (see HIGHLIGHT_CLASH); unparsable colours never clash. */
export function colorsClash(a, b) {
  const x = colorRgb(a), y = colorRgb(b);
  if (!x || !y) return false;
  if (Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]) < HIGHLIGHT_CLASH.rgb) return true;
  const p = hueSat(x), q = hueSat(y);
  if (p.s < HIGHLIGHT_CLASH.saturation || q.s < HIGHLIGHT_CLASH.saturation) return false;
  const dh = Math.abs(p.h - q.h);
  return Math.min(dh, 360 - dh) < HIGHLIGHT_CLASH.hue;
}

/**
 * The role colours for one highlight effect: the defaults, then the effect's `palette`, then its `accent` (a wish for
 * results). Deterministic rule: roles are settled in the order approval, result, input (an approval stays amber
 * first); a role whose wished colour clashes with the chapter accent or with a role already settled takes the first
 * HIGHLIGHT_FALLBACKS colour that clashes with none of them nor with the wishes of the roles still to settle. An
 * approval is always warm: a wish that is not warm is replaced, and it falls back only to APPROVAL_FALLBACKS (amber,
 * orange, coral), so a chapter accent that takes amber gives it the next warm colour, never green. Returns
 * {input, result, approval, changed: [roles]}.
 */
export function resolveHighlightPalette({ palette = {}, accent = null, chapterAccent = null } = {}) {
  const wanted = { ...HIGHLIGHT_PALETTE, ...(palette ?? {}), ...(accent ? { result: accent } : {}) };
  const taken = chapterAccent ? [chapterAccent] : [];
  const out = { changed: [] };
  const order = ["approval", "result", "input"];
  order.forEach((role, i) => {
    let c = wanted[role];
    // an approval wish that is not warm (a green "OK" colour, say) is replaced like a clash
    if (taken.some(t => colorsClash(c, t)) || (role === "approval" && !isWarm(c))) {
      // a fallback also keeps clear of the roles still to settle (so a moved result never takes the input's coral);
      // an approval only ever takes a warm fallback
      const list = role === "approval" ? APPROVAL_FALLBACKS : HIGHLIGHT_FALLBACKS;
      const pending = order.slice(i + 1).map(r => wanted[r]);
      const free = f => !taken.some(t => colorsClash(f, t));
      c = list.find(f => free(f) && !pending.some(p => colorsClash(f, p))) ?? list.find(free) ?? (role === "approval" ? APPROVAL_FALLBACKS[0] : c);
      out.changed.push(role);
    }
    out[role] = c;
    taken.push(c);
  });
  return out;
}

/**
 * One mark's colour: its own `accent` when it clashes with neither the chapter accent nor the other two roles,
 * else its role's resolved colour.
 */
function markColor(role, markAccent, resolved, chapterAccent) {
  if (!markAccent) return resolved[role];
  if (role === "approval" && !isWarm(markAccent)) return resolved[role];
  const others = ["input", "result", "approval"].filter(r => r !== role).map(r => resolved[r]);
  return [chapterAccent, ...others].some(c => c && colorsClash(markAccent, c)) ? resolved[role] : markAccent;
}

/**
 * Re-colour an expanded highlight layer (template `highlight-mark`) with a new palette and/or chapter accent, through
 * the same rule (resolveHighlightPalette); track regions call it for `highlights` regions that set either. Uses the
 * `highlight` facts expandHighlights leaves on the layer ({role, markAccent, effectAccent, palette, chapterAccent});
 * a layer without them (a hand-placed highlight-mark) is left alone. Returns the layer (changed in place).
 */
export function recolorHighlightLayer(layer, { palette, chapterAccent } = {}) {
  const h = layer?.highlight;
  if (!h || !layer.params) return layer;
  const next = {
    ...h,
    palette: palette ? { ...(h.palette ?? {}), ...palette } : h.palette,
    chapterAccent: chapterAccent ?? h.chapterAccent,
  };
  // a region's palette.result overrides the effect's accent wish (the more specific setting wins)
  const accent = palette?.result ? null : h.effectAccent;
  const resolved = resolveHighlightPalette({ palette: next.palette, accent, chapterAccent: next.chapterAccent });
  layer.params.accent = markColor(h.role, h.markAccent, resolved, next.chapterAccent);
  layer.highlight = { ...next, colors: { input: resolved.input, result: resolved.result, approval: resolved.approval } };
  return layer;
}

export const HIGHLIGHT_TIMING = Object.freeze({
  defaultDuration: 2.6, minDuration: 0.8, maxDuration: 8, drawOn: 0.7, fadeOut: 0.45,
  // Spark's arrow: its flight from the hand to the target (a share of the mark, within flyMin-flyMax s), the length that
  // rests at the target (1080p px), its head (px, degrees) and the gentle nudge while it holds (px, Hz)
  aim: Object.freeze({ flyMin: 0.35, flyMax: 0.6, keep: 260, head: 30, headAngle: 32, nudge: 5, nudgeHz: 1.1, minLength: 60 }),
});

/**
 * Spark's arrow (style `aim`, or `aim: true` on another style): drawn only when Spark's box is at least this share in
 * the frame while the mark shows (a camera that crops Spark out leaves just the target's mark), and only when the
 * arrow would be at least `minLength` 1080p pixels long (a target right beside Spark needs no arrow).
 */
export const AIM_RULES = Object.freeze({ sparkVisible: 0.6, minLength: HIGHLIGHT_TIMING.aim.minLength });

export const HIGHLIGHT_TEMPLATE = "highlight-mark";

/** The least share of a mark's box that must be inside the frame at every moment it shows. */
export const HIGHLIGHT_MIN_VISIBLE = 0.6;

/** The share of a box ({x, y, w, h} in frame shares) inside the frame. */
export function visibleShare(r) {
  const w = Math.max(0, Math.min(1, r.x + r.w) - Math.max(0, r.x)), h = Math.max(0, Math.min(1, r.y + r.h) - Math.max(0, r.y));
  return r.w > 0 && r.h > 0 ? (w * h) / (r.w * r.h) : 0;
}

const r4 = v => Math.round(v * 10000) / 10000;
const r3 = v => Math.round(v * 1000) / 1000;

/** [x, y, w, h] or {x, y, w, h} -> {x, y, w, h}. */
export function toRect(region) {
  if (Array.isArray(region)) return { x: region[0], y: region[1], w: region[2], h: region[3] };
  return { x: region.x, y: region.y, w: region.w, h: region.h };
}

/** The recorded picture's aspect (width / height) for a media layer's asset, or null when unknown. */
export function sourceAspect(asset) {
  const take = asset?.facts?.take;
  if (take) {
    const src = String(take.source ?? "screen");
    const output = (src.startsWith("screen:") ? take.outputs?.find(o => o.name === src.slice(7)) : null) ?? take.outputs?.[0];
    if (output?.width > 0 && output?.height > 0) return output.width / output.height;
  }
  const f = asset?.facts;
  return f?.width > 0 && f?.height > 0 ? f.width / f.height : null;
}

/**
 * Where a region of the recording (fractions of the recording) is in the output frame (fractions of the frame) at
 * clip time `t`, for a compiled media layer: its box (keyframed boxes included), fit (contain/blur letterbox, cover
 * crop around `focus`) and camera (zoom toward x, y with the crop kept inside the picture).
 */
export function regionInFrame(region, layer, { format, aspect, t }) {
  const m = layer.motion;
  const boxKeys = (m?.keyframes ?? []).filter(k => k.box);
  const base = m?.box ?? { x: 0, y: 0, w: 1, h: 1 };
  const box = {
    x: sampleAt(boxKeys, k => k.box.x, t, base.x), y: sampleAt(boxKeys, k => k.box.y, t, base.y),
    w: sampleAt(boxKeys, k => k.box.w, t, base.w), h: sampleAt(boxKeys, k => k.box.h, t, base.h),
  };
  // the content area in pixels (its aspect is the box's; boxes keep their shape)
  const cw = box.w * format.width, ch = box.h * format.height;
  const A = aspect ?? cw / ch;
  const wider = cw / ch > A;
  let fw, fh, ox, oy;
  if (layer.fit === "cover") {
    fw = wider ? cw : ch * A; fh = wider ? cw / A : ch;
    ox = -(fw - cw) * (layer.focus?.x ?? 0.5); oy = -(fh - ch) * (layer.focus?.y ?? 0.5);
  } else { // contain, blur: the whole picture, letterboxed
    fw = wider ? ch * A : cw; fh = wider ? ch : cw / A;
    ox = (cw - fw) / 2; oy = (ch - fh) / 2;
  }
  // fractions of the content area before the camera
  const u0 = (ox + region.x * fw) / cw, v0 = (oy + region.y * fh) / ch;
  const uw = region.w * fw / cw, vh = region.h * fh / ch;
  // the camera, as FfmpegGraph applies it (only when some key zooms)
  const cam = m?.camera ?? [];
  const zooms = cam.length && cam.some(k => (k.zoom ?? 1) !== 1);
  const Z = zooms ? sampleAt(cam, k => k.zoom, t, 1) : 1;
  const CX = zooms ? sampleAt(cam, k => k.x, t, 0.5) : 0.5, CY = zooms ? sampleAt(cam, k => k.y, t, 0.5) : 0.5;
  const l = Math.min(Z - 1, Math.max(0, CX * Z - 0.5)), top = Math.min(Z - 1, Math.max(0, CY * Z - 0.5));
  return {
    x: box.x + (u0 * Z - l) * box.w, y: box.y + (v0 * Z - top) * box.h,
    w: uw * Z * box.w, h: vh * Z * box.h,
  };
}

/**
 * The region's place in the frame for every frame of a mark (overlay seconds, from 0), keeping only the frames
 * where it moves (the page holds the last one), so a still camera sends one sample.
 */
export function trackRegion(region, layer, { format, aspect, fps, from, duration }) {
  const frames = Math.max(1, Math.round(duration * fps));
  const out = [];
  let last = null;
  for (let f = 0; f <= frames; f++) {
    const t = f / fps;
    const r = regionInFrame(region, layer, { format, aspect, t: from + t });
    const s = { t: r4(t), x: r4(r.x), y: r4(r.y), w: r4(r.w), h: r4(r.h) };
    if (!last || s.x !== last.x || s.y !== last.y || s.w !== last.w || s.h !== last.h) { out.push(s); last = s; }
  }
  return out;
}

/**
 * A mark's measured words (shares of the recording, frames timed from `words.at` clip seconds) as the template takes
 * them: timed from the mark's start and placed as shares of the mark's region, so the page moves them with the region
 * through the camera (the mapping is a scale and a shift, so shares of the region stay put). A mark re-timed since it
 * was measured keeps its words on the take's moments; the frame in force at its start is kept at 0. Null when none
 * fall inside the mark.
 */
export function wordsInRegion(words, region, from, duration) {
  const shift = (words.at ?? from) - from;
  const rel = ([x, y, w, h]) => [r4((x - region.x) / region.w), r4((y - region.y) / region.h), r4(w / region.w), r4(h / region.h)];
  const frames = words.frames.map(f => ({ t: r3(f.t + shift), lines: f.lines.map(rel) }));
  const before = frames.filter(f => f.t <= 0).at(-1);
  const out = [...(before ? [{ ...before, t: 0 }] : []), ...frames.filter(f => f.t > 0 && f.t <= duration)];
  return out.length ? out : null;
}

/**
 * Compiler pass: every `highlight` effect on a video clip becomes overlay layers (template `highlight-mark`), one
 * per mark, just above the clip's layer. Problems (overlapping marks, a mark outside the clip, a clip the camera
 * mapping cannot follow) are added to `problems`.
 */
export function expandHighlights(layers, state, registry, { format, fps, assets, problems, notes = [] }) {
  if (!registry.has("highlight") || !registry.has(HIGHLIGHT_TEMPLATE)) return layers;
  for (const track of state.presentation.tracks) {
    if (track.muted || track.kind !== "video") continue;
    if (track.effects.some(e => e.plugin === "highlight")) problems.push(`track ${track.id}: put the highlight effect on a clip; its marks are timed in that clip's seconds`);
    for (const clip of track.clips) {
      const effects = (clip.effects ?? []).filter(e => e.plugin === "highlight");
      if (!effects.length) continue;
      const host = layers.find(l => l.type === "media" && l.clipId === clip.id && !l.transitionOf);
      if (!host) continue; // not rendered (empty, or its own problem is already reported)
      if (host.stage) { problems.push(`clip ${clip.id}: highlight cannot follow a staged clip (device or backdrop); highlight the plain clip`); continue; }
      const scaling = (clip.effects ?? []).find(e => ["ken-burns", "crop-zoom"].includes(e.plugin));
      if (scaling) { problems.push(`clip ${clip.id}: highlight cannot follow ${scaling.plugin}; frame the clip with camera keys instead`); continue; }
      const aspect = sourceAspect([...assets.values()].find(a => a.media === host.media));
      const marks = [];
      for (const e of effects) {
        const p = registry.parseParams("highlight", e.params);
        for (const mark of p.marks) marks.push({ mark, effect: p });
      }
      marks.sort((a, b) => a.mark.from - b.mark.from);
      let prevEnd = -Infinity, prevAt = null;
      marks.forEach(({ mark, effect }, i) => {
        const to = Math.min(mark.to ?? mark.from + (mark.duration ?? HIGHLIGHT_TIMING.defaultDuration), host.duration);
        const where = `clip ${clip.id}: highlight at ${mark.from} s`;
        // a mark that starts past its clip's end (or with no reading time left before it) can never show: left out,
        // said in the plan's notes, not a refusal of the whole timeline (s09d c-ask 2026-12-11: 6.96 s on a 6.5 s clip,
        // the timing of an older take in a re-timed clip)
        if (mark.from > host.duration - HIGHLIGHT_TIMING.minDuration) { notes.push(`${where} starts ${mark.from >= host.duration ? "after the clip ends" : "too near the clip's end"} (${host.duration} s); left out`); return; }
        const duration = r3(to - mark.from);
        if (duration < HIGHLIGHT_TIMING.minDuration) { problems.push(`${where} lasts ${duration} s; a mark needs at least ${HIGHLIGHT_TIMING.minDuration} s to read`); return; }
        if (duration > HIGHLIGHT_TIMING.maxDuration) { problems.push(`${where} lasts ${duration} s; keep a mark under ${HIGHLIGHT_TIMING.maxDuration} s`); return; }
        if (mark.from < prevEnd - 1e-6) { problems.push(`${where} overlaps the mark at ${prevAt} s; one highlight at a time`); return; }
        prevEnd = to; prevAt = mark.from;
        const style = mark.style;
        const role = HIGHLIGHT_STYLES[style].role;
        const resolved = resolveHighlightPalette({ palette: effect.palette, accent: effect.accent, chapterAccent: effect.chapterAccent });
        const accent = markColor(role, mark.accent, resolved, effect.chapterAccent);
        const region = toRect(mark.region);
        // a mark whose box the camera has put mostly outside the frame points at nothing the viewer sees (s12 and s09
        // c-ask 2026-12-11: the composer below the frame, the mark drawn on the bottom edge): refused, so the camera is
        // fixed to keep the target in view
        const track = trackRegion(region, host, { format, aspect, fps, from: mark.from, duration });
        const worst = Math.min(...track.map(visibleShare));
        if (worst < HIGHLIGHT_MIN_VISIBLE) { problems.push(`${where}: its box is ${Math.round((1 - worst) * 100)}% outside the frame (the camera crops its target out); frame the clip so the target is in view while the mark shows`); return; }
        // Spark's arrow: from Spark's box (the effect's `spark`, measured where the take parked Spark) through the same
        // box, fit and camera as the target; left out, said, when the camera crops Spark out of the frame
        const aim = style === "aim" || mark.aim === true;
        let spark = null;
        if (aim && effect.spark) {
          const sTrack = trackRegion(toRect(effect.spark.region), host, { format, aspect, fps, from: mark.from, duration });
          if (Math.min(...sTrack.map(visibleShare)) >= AIM_RULES.sparkVisible) spark = { region: regionInFrame(toRect(effect.spark.region), host, { format, aspect, t: mark.from }), track: sTrack };
          else notes.push(`${where}: Spark is not in view while it shows (the camera crops it); the arrow is left out, the target is still marked`);
        }
        const words = style === "underline" && mark.words ? wordsInRegion(mark.words, region, mark.from, duration) : null;
        const params = registry.parseParams(HIGHLIGHT_TEMPLATE, {
          style, accent, dim: mark.dim ?? effect.dim, tagSide: mark.tagSide,
          ...(words ? { words } : {}),
          ...(aim ? { aim: true } : {}), ...(spark ? { spark: spark.region, sparkTrack: spark.track } : {}),
          ...(mark.tag ? { tag: mark.tag } : {}),
          ...(mark.padding !== undefined ? { padding: mark.padding } : {}), ...(mark.radius !== undefined ? { radius: mark.radius } : {}),
          region: regionInFrame(region, host, { format, aspect, t: mark.from }),
          track,
        });
        layers.push({
          clipId: `${clip.id}~highlight-${i + 1}`, trackId: host.trackId, trackIndex: host.trackIndex + 0.75,
          at: r3(host.at + mark.from), duration, type: "overlay", template: HIGHLIGHT_TEMPLATE, params,
          // the colour facts recolorHighlightLayer (track regions) and the QA colour check read
          highlight: {
            role, markAccent: mark.accent ?? null, effectAccent: effect.accent ?? null, palette: effect.palette ?? null,
            chapterAccent: effect.chapterAccent ?? null, colors: { input: resolved.input, result: resolved.result, approval: resolved.approval },
          },
        });
      });
    }
  }
  return layers;
}
