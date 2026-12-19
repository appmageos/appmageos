// Click and typing auto-zoom: a clip's cursor track -> camera keys that push in where the action is, hold while it
// goes on, and ease back out (spec §6 framing from what happened). Pure; the keys are ordinary clip camera keys, so
// they are edited, undone and reviewed like any others, and a segment is turned off with an `off` range.
//
// Never seasick:
//   - one zoom level per segment, at most `maxZoom`: the QA camera check's cap (CAMERA_RULES.maxZoom, 1.4), so an
//     auto-zoomed take passes its own gate (a0b, 2026-12-11: the old 1.6 default failed every gated take);
//   - activity close in time and space stays in one shot (no zoom out and back in between clicks);
//   - the next segment pans across when it comes soon after, instead of zooming out and in again;
//   - moves are as slow as review's pacing rules ask (zoom and pan rates; the first waits until the viewer has
//     seen the shot), never under `transition`; a pan that cannot arrive in time arrives late rather than rush;
//     each shot holds `minHold` seconds; the end of the clip holds rather than snapping out;
//   - the camera arrives `arrive` seconds before the first click it frames.

import { CAMERA_RULES } from "../qa/checks/camera.js";
import { PACING } from "./Review.js";

const r3 = v => Math.round(v * 1000) / 1000;
const clamp = (v, lo, hi) => (lo > hi ? 0.5 : Math.min(hi, Math.max(lo, v)));

/** Activities from a cursor track: clicks (instants) and typing (intervals), at the cursor position. */
export function activities(track) {
  const acts = track.clicks.map(c => ({ from: c.t, to: c.t, x: c.x, y: c.y, kind: "click" }));
  for (const ty of track.typing) {
    const at = track.clicks.filter(c => c.t <= ty.from + 0.2).at(-1);
    if (at) acts.push({ from: ty.from, to: ty.to, x: at.x, y: at.y, kind: "typing" });
  }
  return acts.sort((a, b) => a.from - b.from);
}

/** Parses "3-5.5,8-9" (clip seconds) into ranges. */
export function parseRanges(text) {
  if (!text) return [];
  return String(text).split(",").map(s => s.trim()).filter(Boolean).map(s => {
    const m = /^(\d+(?:\.\d+)?)\s*-\s*(\d+(?:\.\d+)?)$/.exec(s);
    if (!m || Number(m[2]) <= Number(m[1])) throw new Error(`'${s}' is not a range of seconds like 3-5.5`);
    return { from: Number(m[1]), to: Number(m[2]) };
  });
}

/**
 * @param {object} o
 * @param {object} o.track a cursor track (CursorTrack.buildCursorTrack) of the clip
 * @param {number} o.duration clip length (seconds)
 * @param {number} [o.zoom] zoom of a single click (a group of clicks zooms less, to keep them all in view)
 * @param {Array<{from,to}>} [o.off] clip-time ranges where the camera stays wide
 * @returns {{keys: Array, segments: Array, problems: string[]}}
 */
export function planAutoZoom({ track, duration, zoom = CAMERA_RULES.maxZoom, maxZoom = CAMERA_RULES.maxZoom, padding = 0.08, mergeGap = 2.0, linger = 1.2, transition = 0.9,
  arrive = 0.15, minHold = 1.0, panGap = 1.2, groupZoom = 1.3, off = [] }) {
  const problems = [];
  if (!(duration > 0)) return { keys: [], segments: [], problems: ["the clip has no duration"] };
  const level = Math.min(zoom, maxZoom);
  const isOff = t => off.some(r => t >= r.from && t <= r.to);
  const acts = activities(track).filter(a => !isOff(a.from) && a.from <= duration);
  if (!acts.length) problems.push(track.clicks.length ? "every click is inside an off range" : "the clip has no clicks or typing to zoom to");

  // Group activity into segments that one shot can show.
  // A group stays one shot while it can still be shown at `groupZoom` or closer.
  const fits = b => (b.x1 - b.x0) + 2 * padding <= 1 / groupZoom && (b.y1 - b.y0) + 2 * padding <= 1 / groupZoom;
  const segments = [];
  for (const a of acts) {
    const s = segments.at(-1);
    if (s && a.from - s.to <= mergeGap) {
      const box = { x0: Math.min(s.box.x0, a.x), y0: Math.min(s.box.y0, a.y), x1: Math.max(s.box.x1, a.x), y1: Math.max(s.box.y1, a.y) };
      if (fits(box)) { s.box = box; s.to = Math.max(s.to, a.to); s.count++; continue; }
    }
    segments.push({ from: a.from, to: a.to, box: { x0: a.x, y0: a.y, x1: a.x, y1: a.y }, count: 1 });
  }

  const shots = [];
  for (const s of segments) {
    const bw = s.box.x1 - s.box.x0 + 2 * padding, bh = s.box.y1 - s.box.y0 + 2 * padding;
    const z = r3(Math.max(1, Math.min(level, 1 / bw, 1 / bh)));
    if (z < 1.15) { problems.push(`activity at ${r3(s.from)}-${r3(s.to)} s is spread too wide to zoom`); continue; }
    const half = 0.5 / z;
    shots.push({ ...s, zoom: z, x: r3(clamp((s.box.x0 + s.box.x1) / 2, half, 1 - half)), y: r3(clamp((s.box.y0 + s.box.y1) / 2, half, 1 - half)) });
  }

  // Timing. A pan takes longer the further it goes, so the eye can follow.
  const WIDE = { zoom: 1, x: 0.5, y: 0.5 };
  // as fast as review allows (PACING: zoom rate, pan rate), never under `transition`, plus a little margin
  const moveTime = (a, b) => r3(Math.min(3, Math.max(transition, 1.1 * Math.abs(Math.log(b.zoom / a.zoom)) / PACING.maxZoomRate, 1.1 * Math.hypot(a.x - b.x, a.y - b.y) / PACING.maxPanRate)));
  const keys = [];
  const key = (t, c) => {
    t = r3(Math.min(duration, Math.max(0, t)));
    const last = keys.at(-1);
    if (last && t < last.t) t = last.t;
    if (last && t === last.t) { if (last.zoom === c.zoom && last.x === c.x && last.y === c.y) return; t = r3(t + 0.001); if (t > duration) return; }
    keys.push({ t, zoom: c.zoom, x: c.x, y: c.y, ease: "in-out" });
  };
  const offStartAfter = t => off.filter(r => r.from > t).reduce((m, r) => Math.min(m, r.from), Infinity);
  const out = [];
  let cur = WIDE, freeAt = PACING.settle; // camera state and when it may move next (the viewer sees the shot first)
  key(0, WIDE);
  shots.forEach((s, i) => {
    const move = moveTime(cur, s);
    const start = Math.max(freeAt, s.from - arrive - move);
    const arrived = start + move;
    let hold = Math.max(s.to + linger, arrived + minHold);
    const next = shots[i + 1];
    const wall = offStartAfter(s.from); // an off range ahead: be wide when it starts
    const nextStart = next ? next.from - arrive - moveTime(s, next) : Infinity; // when the pan must start to be on time
    const panToNext = next && nextStart - hold < panGap && next.from < wall;
    // Panning on: leave as late as the next action allows, never while this one is still going on.
    if (panToNext) hold = Math.min(hold, Math.max(nextStart, s.to + 0.3, arrived + 0.2));
    else hold = Math.min(hold, wall - moveTime(s, WIDE));
    if (hold <= arrived) { problems.push(`no room to zoom for the activity at ${r3(s.from)} s before an off range`); return; }
    key(start, cur);
    key(arrived, s);
    key(hold, s);
    out.push({ from: r3(start), to: r3(panToNext ? hold : Math.min(duration, hold + moveTime(s, WIDE))), zoom: s.zoom, x: s.x, y: s.y, clicks: s.count, why: `${s.count} action(s) at ${r3(s.from)}-${r3(s.to)} s` });
    if (panToNext) { cur = s; freeAt = hold; return; }
    const outTime = moveTime(s, WIDE);
    if (hold + outTime > duration) { key(duration, s); cur = s; freeAt = duration; return; } // no room to ease out: hold to the end
    key(hold + outTime, WIDE);
    cur = WIDE; freeAt = hold + outTime;
  });
  if (keys.length === 1) keys.length = 0; // wide throughout: no keys at all
  return { keys, segments: out, problems };
}
