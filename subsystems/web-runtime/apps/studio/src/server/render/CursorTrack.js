// Cursor track: a take's pointer and click log -> a smooth cursor path for one clip (Studio polish, spec §6).
// Pure: the service reads the events and the take's output geometry; the cursor overlay draws from the result.
//
// Two sources, in priority order:
//   1. "pointer": the real pointer (60 Hz `pointer` events, `button` presses/releases, `key` presses) when the clip
//      has real movement. The path follows it through a critically damped spring, which removes hand shake and
//      jitter without overshoot; clicks land where they were made.
//   2. "marks": `cursor` director marks a shot list writes for each UI-controller click/type (the clicks of a
//      scripted take are DOM events, so the compositor never sees a pointer move). The cursor glides to each
//      target and arrives exactly when the click happened, like a person moving the mouse.
// A clip with neither keeps the cursor where the pointer last was ("static"), or has no cursor ("none").
//
// Marks the take did not log can be given (`marks`: a click the recorder made without marking it, e.g. an approval
// pressed by a take helper, with the press time and the button's place measured on the take's frames); each keeps
// its `source`. `only` (a pattern over mark labels) keeps the clicks of the marks that match; the others stay as
// waypoints (where the hand rested), without a click. `show: "clicks"` draws the cursor only around its clicks: it
// fades in just before it glides to one and out after it, so a clip shows the person's press and nothing else.
//
// Positions are fractions of the recorded output (0..1); times are clip seconds.

import { windowStates } from "../engine/CameraPlanner.js";

const r4 = v => Math.round(v * 10000) / 10000;
const r3 = v => Math.round(v * 1000) / 1000;
const clamp01 = v => Math.min(1, Math.max(0, v));

// (1 + x) e^-x = 0.005: a critically damped spring released at distance d is within 0.5 % of d after x / omega.
export const ARRIVAL_X = 7.43;

/**
 * One exact step of a critically damped spring towards a fixed target (closed form, stable at any dt):
 * x(t) = target + (c1 + c2 t) e^(-omega t), c1 = x0 - target, c2 = v0 + omega c1.
 * @returns {[number, number]} position and velocity after dt
 */
export function springStep(x, v, target, omega, dt) {
  const c1 = x - target, c2 = v + omega * c1, e = Math.exp(-omega * dt);
  return [target + (c1 + c2 * dt) * e, (c2 - omega * (c1 + c2 * dt)) * e];
}

/** The spring stiffness that brings a glide of `seconds` to within 0.5 % of its distance. */
export function omegaForGlide(seconds) {
  return ARRIVAL_X / Math.max(0.05, seconds);
}

const PRESSED = new Set(["pressed", "down", "press", 1, true]);

/**
 * Where a `cursor` mark's target is on screen (logical pixels). The mark carries the element's rectangle in its
 * surface (CSS pixels) and the surface's viewport; the surface's place on screen comes from the take's own window
 * log: a full-screen surface sits at the output origin, a bar on the panel's edge (`data.panel`, written by the
 * shot runner from the live panel; default top), a full-width overlay beside it, an application surface at the
 * window of the same size. `data.screen` {x, y} overrides all of it.
 */
export function markPoint(mark, state, output) {
  const d = mark.data ?? {};
  if (Number.isFinite(d.screen?.x) && Number.isFinite(d.screen?.y)) return { x: d.screen.x, y: d.screen.y, how: "screen" };
  const rect = d.rect, vp = d.viewport;
  if (!rect || !(vp?.width > 0 && vp?.height > 0)) return null;
  const cx = rect.x + rect.width / 2, cy = rect.y + rect.height / 2;
  const near = (a, b, tol) => Math.abs(a - b) <= tol;
  let origin = null, how;
  // Shell surfaces are layer surfaces around the panel; `data.panel` is the panel's live edge (default top).
  const edge = ["top", "bottom", "left", "right"].includes(d.panel) ? d.panel : "top";
  if (near(vp.width, output.width, 2) && near(vp.height, output.height, 2)) { origin = { x: output.x, y: output.y }; how = "full screen"; }
  else if (near(vp.width, output.width, 2)) {
    // a bar (the panel) sits on its edge; a taller full-width surface (overlays) fills the rest
    const bar = vp.height <= 120;
    const atBottom = bar ? edge === "bottom" : edge === "top";
    origin = { x: output.x, y: output.y + (atBottom ? output.height - vp.height : 0) };
    how = bar ? `bar (${edge})` : "overlay";
  } else if (near(vp.height, output.height, 2) && ["left", "right"].includes(edge)) {
    const bar = vp.width <= 120;
    const atRight = bar ? edge === "right" : edge === "left";
    origin = { x: output.x + (atRight ? output.width - vp.width : 0), y: output.y };
    how = bar ? `bar (${edge})` : "overlay";
  } else {
    const views = state ? [...state.views.values()].filter(w => w.mapped !== false && !w.minimized && w.width > 0) : [];
    const exact = views.filter(w => near(w.width, vp.width, 4) && near(w.height, vp.height, 4));
    const framed = views.filter(w => near(w.width, vp.width, 4) && w.height > vp.height && w.height - vp.height <= 64);
    const pick = list => list.find(w => w.id === state.focused) ?? list[0];
    const w = pick(exact) ?? pick(framed);
    if (w) { origin = { x: w.x, y: w.y + (w.height - vp.height) }; how = `window "${String(w.title ?? w.appId ?? w.id).split(" - ")[0]}"`; }
    else { origin = { x: output.x + (output.width - vp.width) / 2, y: output.y + (output.height - vp.height) / 2 }; how = "approximate (no window of that size)"; }
  }
  return { x: origin.x + cx, y: origin.y + cy, how };
}

function stateAt(states, v) {
  let s = null;
  for (const x of states) { if (x.v <= v + 1e-6) s = x; else break; }
  return s;
}

/** Key presses -> typing intervals (presses closer than `gap` seconds belong together), on the video clock. */
export function typingIntervals(events, { gap = 1.2, tail = 0.4 } = {}) {
  const out = [];
  for (const e of events) {
    if (e.type !== "key" || !PRESSED.has(e.state) || e.modifiers?.some(m => m !== "shift")) continue;
    const last = out.at(-1);
    if (last && e.v - last.to <= gap) last.to = e.v;
    else out.push({ from: e.v, to: e.v });
  }
  return out.map(i => ({ from: i.from, to: i.to + tail }));
}

/**
 * Builds the cursor path of one clip.
 * @param {object} o
 * @param {Array} o.events the take's events with `v` (video seconds): pointer, button, key, window(s), director
 * @param {number} o.clipIn where the clip starts in the take (seconds)
 * @param {number} o.duration clip length (seconds)
 * @param {{x,y,width,height}} o.output the recorded output, logical pixels
 * @param {number} [o.rate] samples per second of the stored path
 * @param {number} [o.smoothing] spring stiffness (1/s) for real pointer paths: lower is smoother and lags more
 * @param {number} [o.travel] seconds a scripted glide takes to reach its click
 * @param {Array} [o.marks] cursor marks the take did not log ({v, label, data, source}), joined to its own
 * @param {string} [o.only] a pattern over mark labels: only matching marks click (the rest are waypoints)
 * @param {"always"|"clicks"} [o.show] "clicks": the cursor is drawn only around its clicks (track.visible)
 * @returns {{mode, rate, x: number[], y: number[], clicks: Array, downs: Array, typing: Array, problems: string[]}}
 */
export function buildCursorTrack({ events, clipIn = 0, duration, output, rate = 120, smoothing = 14, travel = 0.65, start = null, marks: extra = [], only = null, show = "always" }) {
  const problems = [];
  const empty = mode => ({ mode, rate, x: [], y: [], clicks: [], downs: [], typing: [], ...(show === "clicks" ? { visible: [] } : {}), problems });
  if (!(output?.width > 0 && output?.height > 0)) { problems.push("the take has no output geometry"); return empty("none"); }
  if (!(duration > 0)) { problems.push("the clip has no duration"); return empty("none"); }
  const end = clipIn + duration;
  const fx = x => clamp01((x - output.x) / output.width), fy = y => clamp01((y - output.y) / output.height);
  const onOutput = e => !e.output || !output.name || e.output === output.name;
  // given marks join the take's own, as director cursor marks on the same clock
  const given = (extra ?? []).filter(m => Number.isFinite(m?.v)).map(m => ({ ...m, type: "director", kind: "cursor", given: true }));
  const sorted = [...events, ...given].filter(e => Number.isFinite(e.v)).sort((a, b) => a.v - b.v);
  let pattern = null;
  if (only) { try { pattern = new RegExp(only); } catch { problems.push(`only '${only}' is not a pattern; every mark clicks`); } }
  const clicks0 = m => !pattern || pattern.test(String(m.label ?? ""));
  const pointer = sorted.filter(e => (e.type === "pointer" || e.type === "button") && Number.isFinite(e.x) && Number.isFinite(e.y) && onOutput(e));
  const buttons = pointer.filter(e => e.type === "button");
  const moving = pointer.filter(e => e.type === "pointer" && e.v >= clipIn - 0.5 && e.v <= end);
  const marks = sorted.filter(e => e.type === "director" && e.kind === "cursor");
  const states = windowStates(sorted);

  // Targets on the video clock: {v (when the spring starts towards it), x, y, omega}
  const targets = [];
  const shown = []; // show "clicks": when the cursor is drawn, on the video clock
  const clicks = [], downs = [];
  let typing = [];
  let mode;
  if (moving.length >= 3 || buttons.some(b => b.v >= clipIn && b.v <= end)) {
    mode = "pointer";
    // A critically damped spring trails a steady move by 2/omega seconds; starting each target that much earlier
    // (the future is known offline) removes the lag, so clicks land under the cursor.
    const lead = 2 / smoothing;
    for (const e of pointer) targets.push({ v: e.v - lead, x: fx(e.x), y: fy(e.y), omega: smoothing });
    let open = null;
    for (const b of buttons) {
      if (PRESSED.has(b.state)) { clicks.push({ v: b.v, x: fx(b.x), y: fy(b.y), button: b.button }); open = b.v; }
      else if (open !== null) { downs.push({ from: open, to: b.v }); open = null; }
    }
    if (open !== null) downs.push({ from: open, to: open + 0.12 });
    typing = typingIntervals(sorted);
  } else if (marks.length) {
    mode = "marks";
    if (given.length && marks.every(m => m.given)) problems.push("every cursor mark of this clip was given, none logged by the take");
    let prev = -Infinity;
    for (const m of marks) {
      const p = markPoint(m, stateAt(states, m.v), output);
      if (!p) { problems.push(`cursor mark at ${r3(m.v)} s has no target rectangle`); continue; }
      if (p.how.startsWith("approximate")) problems.push(`cursor mark at ${r3(m.v)} s: ${p.how}`);
      const glide = Math.min(travel, Math.max(0.15, m.v - prev - 0.1));
      targets.push({ v: m.v - glide, x: fx(p.x), y: fy(p.y), omega: omegaForGlide(glide) });
      prev = m.v;
      if (!clicks0(m)) continue; // a waypoint: where the hand rested, no click
      if (show === "clicks") shown.push({ from: m.v - glide - SHOW_LEAD, to: m.v + SHOW_LINGER });
      const action = m.data?.action ?? "click";
      if (action === "click" || action === "type") { clicks.push({ v: m.v, x: fx(p.x), y: fy(p.y), button: "left" }); downs.push({ from: m.v, to: m.v + 0.1 }); }
      if (action === "type") {
        const seconds = Math.min(60, Math.max(0.3, (Number(m.data?.chars) || 1) * (Number(m.data?.charDelayMs) || 60) / 1000));
        typing.push({ from: m.v + 0.15, to: m.v + 0.15 + seconds + 0.4 });
        if (show === "clicks") shown.push({ from: m.v, to: m.v + 0.15 + seconds + 0.4 + SHOW_LINGER });
      }
    }
    if (!targets.length) return empty("none");
  } else {
    const last = pointer.filter(e => e.v <= end).at(-1) ?? pointer[0];
    if (!last) return empty("none");
    mode = "static";
    targets.push({ v: clipIn, x: fx(last.x), y: fy(last.y), omega: smoothing });
  }

  // Where the cursor rests when the clip starts: the real pointer before the first target, else that target.
  const lastReal = pointer.filter(e => e.v <= Math.max(clipIn, targets[0].v)).at(-1);
  const rest = start ?? (mode === "marks" && lastReal ? { x: fx(lastReal.x), y: fy(lastReal.y) } : { x: targets[0].x, y: targets[0].y });

  // Simulate on a fine grid from the first target (or the clip start) and keep samples inside the clip.
  const dt = 1 / (rate * 4);
  let t = Math.min(clipIn, targets[0].v);
  let x = rest.x, y = rest.y, vx = 0, vy = 0, ti = -1;
  const xs = [], ys = [];
  const frames = Math.round(duration * rate);
  let next = 0; // next sample index to write
  while (next <= frames) {
    while (ti + 1 < targets.length && targets[ti + 1].v <= t + 1e-9) ti++;
    const sampleV = clipIn + next / rate;
    if (t >= sampleV - 1e-9) { xs.push(r4(x)); ys.push(r4(y)); next++; continue; }
    const step = Math.min(dt, sampleV - t, ti + 1 < targets.length ? Math.max(1e-6, targets[ti + 1].v - t) : Infinity);
    if (ti >= 0) {
      const g = targets[ti];
      [x, vx] = springStep(x, vx, g.x, g.omega, step);
      [y, vy] = springStep(y, vy, g.y, g.omega, step);
    }
    t += step;
  }

  const inClip = (from, to) => to >= clipIn && from <= end;
  const rel = v => r3(v - clipIn);
  return {
    mode, rate, x: xs, y: ys,
    clicks: clicks.filter(c => c.v >= clipIn && c.v <= end).map(c => ({ t: rel(c.v), x: r4(c.x), y: r4(c.y), button: c.button })),
    downs: downs.filter(d => inClip(d.from, d.to)).map(d => ({ from: rel(d.from), to: rel(d.to) })),
    typing: typing.filter(d => inClip(d.from, d.to)).map(d => ({ from: rel(d.from), to: rel(d.to) })),
    // show "clicks" only: when the cursor is drawn (clip seconds, merged); always drawn without it
    ...(show === "clicks" ? { visible: mergeSpans(shown).filter(d => inClip(d.from, d.to)).map(d => ({ from: rel(d.from), to: rel(d.to) })) } : {}),
    problems,
  };
}

// show "clicks": the cursor fades in this long before it starts gliding to a click, and stays this long after it
export const SHOW_LEAD = 0.25, SHOW_LINGER = 0.7;

function mergeSpans(spans) {
  const out = [];
  for (const d of [...spans].sort((a, b) => a.from - b.from)) {
    const last = out.at(-1);
    if (last && d.from <= last.to + 0.3) last.to = Math.max(last.to, d.to);
    else out.push({ ...d });
  }
  return out;
}

/** The cursor position at clip time t (linear between stored samples). */
export function sampleTrack(track, t) {
  if (!track.x.length) return null;
  const f = Math.min(track.x.length - 1, Math.max(0, t * track.rate));
  const i = Math.floor(f), k = f - i, j = Math.min(track.x.length - 1, i + 1);
  return { x: track.x[i] + (track.x[j] - track.x[i]) * k, y: track.y[i] + (track.y[j] - track.y[i]) * k };
}
