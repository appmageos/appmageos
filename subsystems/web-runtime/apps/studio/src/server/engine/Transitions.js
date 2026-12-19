// Two-clip transitions at a join (a clip's `transitionIn` naming a transition plugin with a `transition` style).
//
// A transition never changes the two clips themselves. It adds two short layers above them, copies of the
// outgoing clip's tail ("~out") and the incoming clip's head ("~in") over the transition span, and animates
// only those. So the clips' own encoded parts stay valid in the scene cache, and at a scene join the span
// falls inside the ~1 s transition parts (ScenePlan): adding, changing or removing a transition re-encodes
// only that stretch.
//
// The span:
//   - clips that overlap: the transition runs from the incoming clip's start, for the overlap (at most the
//     transition's duration);
//   - clips that meet at a cut: the span is centred on the cut and uses the media around it ("handles"): the
//     outgoing clip's media after its out point and the incoming clip's media before its in point. Images
//     have unlimited handles. When a side is short the other side takes the rest; when both are short the
//     transition is shortened and the plan says so.
// Layer order: the tail is opaque and sits under the head, so whatever they leave uncovered is never shown.
//   crossfade  head fades in over the tail;
//   push       tail and head move together in `direction` and cover the frame between them;
//   slide      head slides in over the tail, which eases back slightly;
//   zoom       tail zooms in toward (x, y) while the head zooms out from a close-up and fades in;
//   match      tail zooms in on `from`, a hard cut at the middle, head starts as close on `to` and zooms out:
//              the eye stays where it was looking across the cut.
// Pure and deterministic.

import { resolveMotion } from "./Compiler.js";
import { sampleAt } from "../render/Motion.js";

const r3 = v => Math.round(v * 1000) / 1000;

export const TRANSITION_STYLES = Object.freeze(["crossfade", "push", "slide", "zoom", "match"]);
const DIR = { left: [-1, 0], right: [1, 0], up: [0, -1], down: [0, 1] };
const FULL = { x: 0, y: 0, w: 1, h: 1 };
const box = (x, y) => ({ x: r3(x), y: r3(y), w: 1, h: 1 });

/** Media still available after the clip's out point, in seconds (Infinity for images). */
function handleAfter(layer) {
  if (layer.mediaKind === "image") return Infinity;
  const d = layer.sourceDuration;
  return Number.isFinite(d) ? Math.max(0, d - (layer.in + layer.duration)) : 0;
}
const handleBefore = layer => (layer.mediaKind === "image" ? Infinity : Math.max(0, layer.in));

/**
 * Where the transition runs. Returns {start, end, cut, requested, shortened} in timeline seconds, or {problem}.
 */
export function transitionSpan(A, B, duration, { fps = 30 } = {}) {
  const frame = 1 / fps;
  const aEnd = A.at + A.duration;
  if (B.at < A.at + frame) return { problem: `starts before or with ${A.clipId}; a transition needs the outgoing clip first` };
  const overlap = aEnd - B.at;
  if (overlap > frame / 2) {
    const d = Math.min(duration, overlap, B.duration);
    return { start: r3(B.at), end: r3(B.at + d), cut: r3(B.at + d / 2), requested: duration, shortened: d < duration - 1e-6 };
  }
  if (-overlap > frame * 1.5) return { problem: `does not meet ${A.clipId} (a gap of ${r3(-overlap)} s); place it after: {clip: "${A.clipId}"}` };
  const cut = B.at;
  const before = handleBefore(B), after = handleAfter(A);
  let pre = Math.min(duration / 2, before, A.duration), post = Math.min(duration / 2, after, B.duration);
  if (pre < duration / 2) post = Math.min(duration - pre, after, B.duration);
  if (post < duration / 2) pre = Math.min(duration - post, before, A.duration);
  const d = pre + post;
  if (d < frame * 2) return { problem: `has no media around the cut to transition with (${A.clipId} has ${r3(after)} s after its out point, this clip ${r3(before)} s before its in point): overlap the clips or trim them` };
  return { start: r3(cut - pre), end: r3(cut + post), cut: r3(cut), requested: duration, shortened: d < duration - 1e-6 };
}

/** The camera state of a layer at time t (clip-relative), or the identity camera. */
function cameraAt(layer, t) {
  const keys = layer.motion?.camera ?? [];
  return { zoom: sampleAt(keys, k => k.zoom, t, 1), x: sampleAt(keys, k => k.x, t, 0.5), y: sampleAt(keys, k => k.y, t, 0.5) };
}

/**
 * A layer's own camera keys shifted to start `offset` seconds into the clip, with the value at that point first and
 * the value at `offset + length` last. Without the last key a camera still moving past the window stood still from
 * its last key inside it, and jumped back to its path when the clip itself showed again (a stall and a pop at the end
 * of every dissolve between moving shots; showcase rewind, 2026-12-11).
 */
function shiftedCamera(layer, offset, length) {
  const keys = layer.motion?.camera ?? [];
  if (!keys.length) return [];
  const at0 = cameraAt(layer, offset);
  const inside = keys.filter(k => k.t > offset && k.t < offset + length).map(k => ({ ...k, t: r3(k.t - offset) }));
  const next = keys.find(k => k.t >= offset + length);
  const end = next ? [{ t: r3(length), ...cameraAt(layer, offset + length), ease: next.ease ?? "linear" }] : [];
  return [{ t: 0, ...at0, ease: "linear" }, ...inside, ...end];
}

/** Keyframes and camera for the two layers of one style; times are relative to each layer's own start. */
export function transitionMotion(style, params, { d, cutOffset, tailCam, headCam }) {
  const ease = params.ease ?? "in-out";
  const [dx, dy] = DIR[params.direction ?? "left"] ?? DIR.left;
  switch (style) {
    case "push":
      return {
        tail: { keyframes: [{ t: 0, box: FULL, ease: "linear" }, { t: d, box: box(dx, dy), ease }] },
        head: { keyframes: [{ t: 0, box: box(-dx, -dy), ease: "linear" }, { t: d, box: FULL, ease }] },
      };
    case "slide": {
      const z = tailCam.zoom;
      return {
        tail: { camera: [{ t: 0, ...tailCam, ease: "linear" }, { t: d, zoom: r3(z * 1.06), x: tailCam.x, y: tailCam.y, ease: "out" }] },
        head: { keyframes: [{ t: 0, box: box(-dx, -dy), ease: "linear" }, { t: d, box: FULL, ease }],
          transform: { shadow: { blur: 0.04, opacity: 0.55, y: 0 } } },
      };
    }
    case "zoom": {
      const x = params.x ?? 0.5, y = params.y ?? 0.5, z = params.zoom ?? 2.2;
      return {
        tail: { camera: [{ t: 0, ...tailCam, ease: "linear" }, { t: d, zoom: r3(Math.min(8, tailCam.zoom * z)), x, y, ease: "in" }] },
        head: {
          camera: [{ t: 0, zoom: r3(Math.min(8, Math.max(1, z * 0.75) * headCam.zoom)), x: headCam.x, y: headCam.y, ease: "linear" }, { t: d, ...headCam, ease: "out" }],
          keyframes: [{ t: 0, opacity: 0, ease: "linear" }, { t: r3(d * 0.35), opacity: 0, ease: "linear" }, { t: r3(d * 0.75), opacity: 1, ease: "out" }],
        },
      };
    }
    case "match": {
      const from = params.from ?? { x: 0.5, y: 0.5 }, to = params.to ?? from, z = params.zoom ?? 1.8;
      const half = cutOffset;
      return {
        tail: { camera: [{ t: 0, ...tailCam, ease: "linear" }, { t: r3(half), zoom: r3(Math.min(8, tailCam.zoom * z)), x: from.x, y: from.y, ease: "in" }] },
        head: { camera: [{ t: 0, zoom: r3(Math.min(8, z * headCam.zoom)), x: to.x, y: to.y, ease: "linear" }, { t: r3(d - half), ...headCam, ease: "out" }] },
      };
    }
    case "crossfade":
    default:
      return { tail: {}, head: { keyframes: [{ t: 0, opacity: 0, ease: "linear" }, { t: d, opacity: 1, ease }] } };
  }
}

/**
 * Expand the transitions of compiled layers. `layers` are the compiler's picture layers; a media layer with
 * `transitionIn: {style, params, plugin}` gets its tail/head pair from the previous media clip on its track.
 * Returns {layers, transitions, problems}; layers keep their order and the new pairs sit right above the
 * incoming clip.
 */
export function expandTransitions(layers, { format, fps }) {
  const problems = [];
  const transitions = [];
  const extra = [];
  const media = layers.filter(l => l.type === "media");
  for (const B of media) {
    if (!B.transitionIn) continue;
    const { style, params, plugin } = B.transitionIn;
    const A = media.filter(l => l.trackId === B.trackId && l !== B && l.at < B.at).sort((x, y) => y.at - x.at)[0];
    if (!A) { problems.push(`clip ${B.clipId}: ${plugin} needs a clip before it on track ${B.trackId}`); continue; }
    for (const L of [A, B]) {
      const m = L.motion;
      if (m && (m.keyframes.length || Object.entries(m.box).some(([k, v]) => v !== FULL[k]) || m.radius || m.shadow)) {
        problems.push(`clip ${B.clipId}: ${plugin} joins full-frame clips; ${L.clipId} has a box, keyframes or shape (only camera moves carry across)`);
      }
      if (L.handlesScale) problems.push(`clip ${B.clipId}: ${plugin} cannot continue ${L.clipId}'s ken-burns effect; use the camera instead`);
    }
    if (problems.length) continue;
    const span = transitionSpan(A, B, params.duration, { fps });
    if (span.problem) { problems.push(`clip ${B.clipId}: ${plugin} ${span.problem}`); continue; }
    const d = r3(span.end - span.start);
    const cutOffset = style === "match" ? r3(span.cut - span.start) : d;
    const tailOffset = span.start - A.at;
    const tailCam = cameraAt(A, tailOffset), headCam = cameraAt(B, Math.max(0, span.end - B.at));
    const m = transitionMotion(style, params, { d, cutOffset, tailCam, headCam });
    const tailLen = style === "match" ? cutOffset : d;
    const headStart = style === "match" ? span.start + cutOffset : span.start;
    const headLen = r3(span.end - headStart);
    const make = (src, suffix, at, len, offset, spec, order) => {
      const clip = { id: `${src.clipId}~${suffix}`, keyframes: spec.keyframes ?? [], camera: spec.camera ?? shiftedCamera(src, offset, len), transform: spec.transform ?? {} };
      if (!clip.keyframes.length && !clip.camera.length && !Object.keys(clip.transform).length) clip.transform = { opacity: 1 };
      const motion = resolveMotion(clip, {}, { format, duration: len, problems });
      return {
        ...src, clipId: clip.id, trackIndex: B.trackIndex + order, at: r3(at), duration: r3(len), in: r3(src.in + offset),
        filters: src.filters.filter(f => !/^a?fade=/.test(f)), hasAudio: false, volume: 0, motion, transitionIn: undefined,
        transitionOf: { plugin, from: A.clipId, to: B.clipId, part: suffix },
      };
    };
    extra.push(make(A, "out", span.start, tailLen, tailOffset, m.tail, 0.25));
    extra.push(make(B, "in", headStart, headLen, headStart - B.at, m.head, 0.5));
    transitions.push({ plugin, style, from: A.clipId, to: B.clipId, start: span.start, end: span.end, cut: span.cut, duration: d,
      ...(span.shortened ? { requested: span.requested, shortened: true } : {}) });
  }
  const out = [...layers, ...extra].map(l => {
    if (!("transitionIn" in l)) return l;
    const { transitionIn, ...rest } = l;
    void transitionIn;
    return rest;
  });
  return { layers: out, transitions, problems };
}
