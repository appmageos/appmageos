// The preview executor's frame-state function (Studio UI spec §6.2): a pure function of the compiled, snapped plan
// (the same plan OfflineRenderer.prepare() gives the render) and a time. For every layer visible at t it gives what
// the ffmpeg graph (server/render/FfmpegGraph.js) computes for that frame: the source time, the box, the camera crop,
// opacity, redactions and the grade, in numbers the player turns into CSS. No DOM, no I/O: unit-tested against the
// graph's own arithmetic, and read by agents as `studio.preview.frame` ("seeing" the frame without pixels).
import { sampleAt, animates, fadeAt } from "./curves.js";

const EPS = 1e-6;
const even = v => Math.max(0, Math.round(v / 2) * 2);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** The frame-grid time of t (the renderer's frames are at n / fps). */
export function frameTime(t, fps) {
  return Math.floor(t * fps + EPS) / fps;
}

/** Whether a layer shows at t (its clip start inclusive, its end exclusive), as the graph's enable=between(). */
export function visibleAt(layer, t) {
  if (!(t >= layer.at - EPS && t < layer.at + layer.duration - EPS)) return false;
  // a track region turned it off here (engine/Regions.js `off` gaps), as the render's enable gate does
  return !layer.off?.some(([s, e]) => t >= s - EPS && t < e - EPS);
}

/**
 * The grade filters the preview can reproduce (eq and a two-point curves line), as numbers for an SVG
 * feComponentTransfer/feColorMatrix chain; other filters are listed as `unsupported`.
 */
export function parseGrade(filters = []) {
  const steps = [];
  const unsupported = [];
  for (const f of filters) {
    if (typeof f !== "string") { unsupported.push("filter"); continue; }
    const eq = /^eq=(.*)$/.exec(f);
    if (eq) {
      const p = Object.fromEntries(eq[1].split(":").map(kv => kv.split("=")).map(([k, v]) => [k, Number(v)]));
      steps.push({ kind: "eq", contrast: p.contrast ?? 1, brightness: p.brightness ?? 0, saturation: p.saturation ?? 1, gamma: p.gamma ?? 1 });
      continue;
    }
    const curves = /^curves=all='([\d.]+)\/([\d.]+) ([\d.]+)\/([\d.]+)'$/.exec(f);
    if (curves) {
      const [x0, y0, x1, y1] = curves.slice(1).map(Number);
      const slope = (y1 - y0) / Math.max(EPS, x1 - x0);
      steps.push({ kind: "linear", slope, intercept: y0 - slope * x0 });
      continue;
    }
    if (/^fade=.*:alpha=1$/.test(f)) continue; // drawn as opacity (curves.js fadeAt)
    unsupported.push(f.split("=")[0]);
  }
  return { steps, unsupported };
}

/**
 * A redaction of the ffmpeg graph's redactRegion: the region padded by its feather (content pixels), and whether it
 * is on at clip time `local`. The preview's frosted box covers at least the padded region, so coverage is exact.
 */
export function redactionBox(r, local) {
  const feather = Math.max(4, even(Math.min(r.w, r.h) * 0.35));
  const fw = r.frameW ?? Infinity, fh = r.frameH ?? Infinity;
  const x = even(Math.max(0, r.x - feather)), y = even(Math.max(0, r.y - feather));
  const w = Math.max(8, even(Math.min(fw - x, r.w + 2 * feather))), h = Math.max(8, even(Math.min(fh - y, r.h + 2 * feather)));
  const on = r.from === undefined || (local >= r.from - EPS && local <= r.to + EPS);
  return { x, y, w, h, feather, region: { x: r.x, y: r.y, w: r.w, h: r.h }, sigma: Math.max(6, Math.round(Math.min(r.h, 120) * 0.45)), on };
}

/** The camera crop of the graph's cameraFilters: the zoomed content's size and the window's offset in it. */
export function cameraCrop(camera, local, { cw, ch }) {
  const zoom = Math.max(1, sampleAt(camera, k => k.zoom, local, 1));
  const cx = sampleAt(camera, k => k.x, local, 0.5), cy = sampleAt(camera, k => k.y, local, 0.5);
  const iw = Math.max(cw, Math.trunc(cw * zoom / 2) * 2), ih = Math.max(ch, Math.trunc(ch * zoom / 2) * 2);
  return {
    zoom, x: cx, y: cy, width: iw, height: ih,
    // ffmpeg's crop truncates the offset to whole pixels and keeps the window inside the (even) scaled picture
    left: Math.trunc(clamp(cx * cw * zoom - cw / 2, 0, Math.min(cw * zoom - cw, iw - cw))),
    top: Math.trunc(clamp(cy * ch * zoom - ch / 2, 0, Math.min(ch * zoom - ch, ih - ch))),
  };
}

/** What the preview shows of a media layer, and how faithfully (Studio UI spec §6.5 classes). */
export function mediaFidelity(layer) {
  const out = [];
  if (layer.motion?.camera?.length) out.push({ effect: "camera", class: "E" });
  if (layer.motion?.keyframes?.length) out.push({ effect: "keyframes", class: "E" });
  if (layer.preFilters?.some(f => f?.redact)) out.push({ effect: "redact", class: "G" });
  if (layer.fit === "blur") out.push({ effect: "fit-blur", class: "A" });
  if (layer.motion?.shadow) out.push({ effect: "shadow", class: "G" });
  const grade = parseGrade(layer.filters);
  if (grade.steps.length) out.push({ effect: "grade", class: "A" });
  for (const f of new Set(grade.unsupported)) out.push({ effect: f, class: "X" });
  if (layer.preFilters?.some(f => typeof f === "string")) out.push({ effect: "pre-filter", class: "X" });
  if (layer.stage) out.push({ effect: "stage", class: "X" });
  if (layer.transitionIn || layer.transition) out.push({ effect: "transition", class: "X" });
  if (layer.motionBlur) out.push({ effect: "motion-blur", class: "X" });
  if (layer.handlesScale) out.push({ effect: "ken-burns", class: "X" });
  return out;
}

/** One media layer at time t: everything the player needs to place its <video>/<img> for this frame. */
export function mediaState(layer, plan, t) {
  const { width: W, height: H } = plan.format;
  const local = t - layer.at;
  const m = layer.motion;
  const cw = m?.content.w ?? W, ch = m?.content.h ?? H;
  let box = { x: 0, y: 0, w: 1, h: 1 }, opacity = 1, radius = 0, camera = null, shadow = null;
  if (m) {
    const boxKeys = m.keyframes.filter(k => k.box);
    box = {
      x: sampleAt(boxKeys, k => k.box.x, local, m.box.x), y: sampleAt(boxKeys, k => k.box.y, local, m.box.y),
      w: sampleAt(boxKeys, k => k.box.w, local, m.box.w), h: sampleAt(boxKeys, k => k.box.h, local, m.box.h),
    };
    // a still box is placed on whole pixels, as the graph's overlay=x:y
    if (!animates(boxKeys, k => k.box.x) && !animates(boxKeys, k => k.box.y)) box = { ...box, x: Math.round(box.x * W) / W, y: Math.round(box.y * H) / H };
    opacity = sampleAt(m.keyframes.filter(k => k.opacity !== undefined), k => k.opacity, local, m.opacity);
    radius = m.radius;
    shadow = m.shadow;
    if (m.camera.length && (animates(m.camera, k => k.zoom) || m.camera.some(k => k.zoom !== 1))) camera = cameraCrop(m.camera, local, { cw, ch });
  }
  opacity *= fadeAt(layer.filters, local);
  return {
    clipId: layer.clipId, type: "media", mediaKind: layer.mediaKind, media: layer.media,
    sourceTime: Math.max(0, (layer.in ?? 0) + local), local,
    fit: layer.fit ?? "contain", focus: layer.focus ?? { x: 0.5, y: 0.5 },
    content: { w: cw, h: ch }, box, opacity, radius, shadow, camera,
    redactions: (layer.preFilters ?? []).filter(f => f?.redact).map(f => redactionBox(f.redact, local)),
    grade: parseGrade(layer.filters).steps,
  };
}

/**
 * The viewer's layer toggles (captions, highlights, Spark; voice, music, SFX): which one a compiled layer or audio
 * entry belongs to, or null for the picture itself. The same kinds as engine/Regions.js kindOf, in the viewer's words.
 */
export const VIEWER_LAYERS = Object.freeze(["captions", "music", "voice", "sfx", "highlights", "spark"]);
export function viewerLayer(item) {
  if (item.type === undefined) { // an audio entry (plan.audio)
    if (item.role === "narration" || item.role === "dialogue") return "voice";
    if (item.role === "music" || item.music) return "music";
    return "sfx";
  }
  if (item.trackId === "captions" || /^caption-/.test(item.template ?? "")) return "captions";
  if (item.template === "spark") return "spark";
  if (item.template === "highlight-mark" || /~highlight/.test(item.clipId ?? "")) return "highlights";
  return null;
}

/** The layers visible at t, bottom to top, with clip-relative times on the frame grid. */
export function stateAt(plan, t, { hide = null } = {}) {
  const ft = frameTime(Math.min(Math.max(0, t), plan.duration), plan.fps);
  const layers = [];
  for (const layer of plan.layers) {
    if (!visibleAt(layer, ft) || hide?.(layer)) continue;
    if (layer.type === "overlay") layers.push({ clipId: layer.clipId, type: "overlay", template: layer.template ?? null, local: Math.max(0, ft - layer.at) });
    else layers.push(mediaState(layer, plan, ft));
  }
  return { t: ft, layers };
}

/** The timeline scene at t (plan.scenes are sorted by start). */
export function sceneAt(plan, t) {
  let found = null;
  for (const s of plan.scenes ?? []) if (s.start <= t + EPS) found = s;
  return found;
}

/**
 * The agent-facing summary of one frame (`studio.preview.frame`): each visible layer's clip id, box in frame
 * fractions, what it applies, and which of those the preview only approximates.
 */
export function frameSummary(plan, t) {
  const s = stateAt(plan, t);
  const byId = new Map(plan.layers.map(l => [l.clipId, l]));
  return {
    t: s.t, scene: sceneAt(plan, s.t)?.id ?? null,
    layers: s.layers.map(l => {
      const layer = byId.get(l.clipId);
      if (l.type === "overlay") return { clip: l.clipId, kind: "overlay", template: l.template, local: round3(l.local) };
      const fidelity = mediaFidelity(layer);
      return {
        clip: l.clipId, kind: "media", source: round3(l.sourceTime), box: Object.fromEntries(Object.entries(l.box).map(([k, v]) => [k, round3(v)])),
        opacity: round3(l.opacity), ...(l.camera ? { camera: { zoom: round3(l.camera.zoom), x: round3(l.camera.x), y: round3(l.camera.y) } } : {}),
        redactions: l.redactions.filter(r => r.on).length, effects: fidelity.map(f => f.effect),
        approximated: fidelity.filter(f => f.class !== "E").map(f => `${f.effect} (${f.class})`),
      };
    }),
  };
}

const round3 = v => Math.round(v * 1000) / 1000;

/**
 * Layers that show the same video at the same source times share one decoder: a transition's tail and head
 * (`~out`, `~in`) and the clip they extend. Returns clipId -> group key, only for groups of two or more; the player
 * decodes each group once and paints the other layers from it (two decoders of one file at a crossfade dropped
 * frames and, under load, left a black frame; STUDIO-preview).
 */
export function decoderGroups(plan) {
  const by = new Map();
  for (const l of plan.layers) {
    if (l.type !== "media" || l.mediaKind === "image" || !l.media) continue;
    const offset = Math.round(((l.in ?? 0) - l.at) * plan.fps * 2); // half-frame buckets
    const key = `${l.media}|${offset}`;
    by.set(key, [...(by.get(key) ?? []), l.clipId]);
  }
  const out = new Map();
  for (const [key, ids] of by) if (ids.length > 1) for (const id of ids) out.set(id, key);
  return out;
}
