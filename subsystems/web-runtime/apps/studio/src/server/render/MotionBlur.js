// Motion blur for camera moves (pans and zooms) in the offline renderer: a real shutter, not frame blending.
//
// Each output frame is the average of `samples` renders of the camera at instants spread over the shutter interval
// (`shutter` of a frame, 0.5 = the film-look 180°), centred on the frame time. The source picture is the same for
// all of them (frames are duplicated, not interpolated), so only the camera's motion blurs: text in a still shot
// stays sharp, and a held recording frame never smears into the next one.
//
// ffmpeg chain, per media layer with animated camera keys (after fit, clip-relative timestamps):
//   fps=F*M                 M sub-frame slots per frame (M = samples / shutter)
//   select first `samples`  of every M slots (the shutter is open for samples/M of the frame)
//   scale+crop              the camera at each slot's own time, shifted so the shutter is centred
//   tmix=frames=samples     the average over the open shutter
//   select last of each group, setpts=N/F/TB, fps=F   one frame per output frame, back on the frame grid
// Cost: the camera stage runs `samples` times per frame (see `shutterCost`).
//
// Only where the camera moves: a frame whose whole shutter interval lies where the camera is still averages
// `samples` identical renders, which is exactly the frame without a shutter. So the clip is cut into spans
// (`motionSpans`): moving spans go through the shutter, still ones through the plain camera, joined again in order
// (FfmpegGraph). The output is bit-identical to the shutter over the whole clip (tests/motion-blur-spans.test.js) and
// a mostly still clip costs about one render per frame instead of `samples`.

import { expressionFor } from "./Motion.js";
import { track } from "../../client/preview/curves.js";

const num = v => Number(v.toFixed(6)).toString();

export const MOTION_BLUR_DEFAULTS = { samples: 8, shutter: 0.5 };

/** Sub-frame slots per frame and the shutter's real length for a sample count and shutter fraction. */
export function shutterSlots({ samples = 8, shutter = 0.5 } = {}) {
  const n = Math.max(2, Math.min(32, Math.round(samples)));
  const slots = Math.max(n, Math.round(n / Math.min(1, Math.max(0.05, shutter))));
  return { samples: n, slots, open: n / slots };
}

/** The usual camera filters (one sample per frame), as FfmpegGraph has always built them. */
export function cameraFilters(camera, { cw, ch, T = "t" }) {
  const Z = `(${expressionFor(camera, k => k.zoom, T, 1)})`;
  const CX = `(${expressionFor(camera, k => k.x, T, 0.5)})`;
  const CY = `(${expressionFor(camera, k => k.y, T, 0.5)})`;
  return [`scale=w='max(${cw},trunc(${cw}*${Z}/2)*2)':h='max(${ch},trunc(${ch}*${Z}/2)*2)':eval=frame`,
    `crop=w=${cw}:h=${ch}:x='clip(${CX}*${cw}*${Z}-${cw}/2,0,${cw}*${Z}-${cw})':y='clip(${CY}*${ch}*${Z}-${ch}/2,0,${ch}*${Z}-${ch})':exact=1`];
}

/** Camera filters with a shutter: `samples` camera positions averaged over the open shutter of every frame. */
export function shutterCameraFilters(camera, { cw, ch, fps, samples, shutter }) {
  const s = shutterSlots({ samples, shutter });
  const rate = fps * s.slots;
  // slot j of frame k is at k/F + j/(F*M); the open slots are j < samples: centre them on k/F
  const shift = (s.samples - 1) / (2 * rate);
  return [
    `fps=${rate}`,
    `select='lt(mod(n,${s.slots}),${s.samples})'`,
    ...cameraFilters(camera, { cw, ch, T: `(t-${num(shift)})` }),
    `tmix=frames=${s.samples}`,
    `select='eq(mod(n,${s.samples}),${s.samples - 1})'`,
    `setpts=N/${fps}/TB`,
    `fps=${fps}`, // back to the frame rate the rest of the graph expects (the stream still says fps*slots)
  ];
}

/** How many camera renders per output frame a motion-blur setting costs (1 without blur). */
export function shutterCost(blur) {
  return blur ? shutterSlots(blur).samples : 1;
}

/**
 * Where one keyed value is constant: [{s, e, v}] in clip seconds, merged where they meet with the same value. Before
 * the first key and after the last the value holds; a segment between equal values holds; a "hold" segment keeps
 * its start value until (not including) its end.
 */
export function constantIntervals(keys, get) {
  const k = track(keys, get);
  if (!k.length || k.every(x => x.v === k[0].v)) return [{ s: -Infinity, e: Infinity, v: k[0]?.v ?? null }];
  const raw = [{ s: -Infinity, e: k[0].t, v: k[0].v }];
  for (let i = 1; i < k.length; i++) {
    const a = k[i - 1], b = k[i];
    if (a.v === b.v || b.ease === "hold") raw.push({ s: a.t, e: b.t, v: a.v });
  }
  raw.push({ s: k.at(-1).t, e: Infinity, v: k.at(-1).v });
  const out = [];
  for (const r of raw) {
    const last = out.at(-1);
    if (last && last.v === r.v && r.s <= last.e) last.e = Math.max(last.e, r.e);
    else out.push({ ...r });
  }
  return out;
}

/** A margin on the still test, wider than the expression's rounding of key times (5 decimals). */
const EDGE = 1e-4;

/**
 * The clip's frames cut into spans [{from, to, moving}] (frame numbers, `to` exclusive): a frame is still when the
 * camera's zoom, x and y are each constant over its whole shutter interval, moving otherwise. Covers 0..frames.
 */
export function motionSpans(camera, { fps, frames, samples, shutter }) {
  const s = shutterSlots({ samples, shutter });
  const rate = fps * s.slots;
  const half = (s.samples - 1) / (2 * rate);
  const props = [k => k.zoom, k => k.x, k => k.y].map(get => constantIntervals(camera, get));
  const within = (w0, w1) => props.every(list => list.some(iv => w0 >= iv.s + EDGE && w1 <= iv.e - EDGE));
  const raw = [];
  for (let f = 0; f < frames; f++) {
    const t = f / fps;
    const moving = !within(t - half, t + half);
    const last = raw.at(-1);
    if (last && last.moving === moving) last.to = f + 1;
    else raw.push({ from: f, to: f + 1, moving });
  }
  // A span shorter than MIN_SPAN frames goes through the shutter (a still frame through it is the same picture):
  // ffmpeg's concat placed the span after a one-frame shutter span a frame early, and every frame after it was off
  // by one (found 2026-12-11, tests/motion-blur-spans.test.js).
  // as a mask: a moving run is lengthened to MIN_SPAN frames (forwards, or backwards at the clip's end), and a still
  // run shorter than MIN_SPAN becomes moving
  const mask = new Array(frames).fill(false);
  for (const r of raw) if (r.moving) for (let f = r.from; f < Math.min(frames, Math.max(r.to, r.from + MIN_SPAN)); f++) mask[f] = true;
  // a moving span cut short by the clip's end grows backwards instead
  const lastMoving = mask.lastIndexOf(true);
  if (lastMoving >= 0) { let start = lastMoving; while (start > 0 && mask[start - 1]) start--; for (let f = Math.max(0, lastMoving + 1 - MIN_SPAN); f < start; f++) mask[f] = true; }
  const spans = [];
  for (let f = 0; f < frames; f++) {
    const last = spans.at(-1);
    if (last && last.moving === mask[f]) last.to = f + 1;
    else spans.push({ from: f, to: f + 1, moving: mask[f] });
  }
  // short still runs: through the shutter as well
  for (const sp of spans) if (!sp.moving && sp.to - sp.from < MIN_SPAN && spans.length > 1) sp.moving = true;
  const merged = [];
  for (const sp of spans) { const last = merged.at(-1); if (last && last.moving === sp.moving) last.to = sp.to; else merged.push({ ...sp }); }
  return merged;
}

/** The shortest span cut out of a clip (frames). */
export const MIN_SPAN = 4;
