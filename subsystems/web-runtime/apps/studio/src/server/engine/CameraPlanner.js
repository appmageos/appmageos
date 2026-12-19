// Camera planner: a take's event log -> camera keys for one clip (spec §6: takes carry what happened, so framing
// is derived, not guessed from thumbnails). Pure: the service loads events and output geometry and decides
// whether to apply the proposal; agents can read `shots` to see why each key is there.
//
// Targets, in priority order at any moment of the clip:
//   1. a zoom-hint director mark with data.rect {x, y, width, height} (screen/logical pixels), held for
//      data.hold seconds (default 2.5);
//   2. the followed window: the first mapped, visible window whose title or app id contains `match`, else the
//      focused window; its rectangle changes (move, resize, maximize) re-frame the shot.
//      `within` frames a part of it ({x, y, width, height} as fractions of the window), still following it;
//   3. no window: `within` as a part of the screen (a presenter on an empty desktop), else the whole screen.

const r3 = v => Math.round(v * 1000) / 1000;

/**
 * A rectangle in output (logical) pixels -> camera {zoom, x, y}. `contain` shows all of it with `padding` around it;
 * `cover` fills the frame with it, cropping its longer side (a wide region at the top of a maximized window).
 */
export function frameRect(rect, output, { padding = 0.05, maxZoom = 1.8, minZoom = 1, fit = "contain", maxCrop = 0.04 } = {}) {
  const w = rect.width / output.width, h = rect.height / output.height;
  if (!(w > 0 && h > 0)) return { zoom: 1, x: 0.5, y: 0.5 };
  const pick = fit === "cover" ? Math.min : Math.max;
  // Crop budget: whatever is framed loses at most `maxCrop` of its size per side, even with `cover`
  // (a zoom that cuts a sidebar or the start of every line reads as a mistake, not a close-up).
  const budget = 1 / Math.max(w * (1 - 2 * maxCrop), h * (1 - 2 * maxCrop));
  const zoom = Math.max(minZoom, Math.min(maxZoom, budget, 1 / pick(w + 2 * padding, h + 2 * padding)));
  const half = 0.5 / zoom; // the crop never leaves the frame
  const clamp = (v, lo, hi) => (lo > hi ? 0.5 : Math.min(hi, Math.max(lo, v)));
  const cx = (rect.x - output.x + rect.width / 2) / output.width;
  const cy = (rect.y - output.y + rect.height / 2) / output.height;
  return { zoom: r3(zoom), x: r3(clamp(cx, half, 1 - half)), y: r3(clamp(cy, half, 1 - half)) };
}

/** How much of `rect` (output pixels) the camera {zoom, x, y} cuts off on each side, as fractions of the rect. */
export function cropOf(rect, cam, output) {
  const r = { x0: Math.max(rect.x, output.x), y0: Math.max(rect.y, output.y),
    x1: Math.min(rect.x + rect.width, output.x + output.width), y1: Math.min(rect.y + rect.height, output.y + output.height) };
  const rw = r.x1 - r.x0, rh = r.y1 - r.y0;
  if (!(rw > 0 && rh > 0)) return { left: 0, right: 0, top: 0, bottom: 0, max: 0 };
  const vw = output.width / cam.zoom, vh = output.height / cam.zoom;
  const vx0 = output.x + cam.x * output.width - vw / 2, vy0 = output.y + cam.y * output.height - vh / 2;
  const c = { left: Math.max(0, vx0 - r.x0) / rw, right: Math.max(0, r.x1 - (vx0 + vw)) / rw,
    top: Math.max(0, vy0 - r.y0) / rh, bottom: Math.max(0, r.y1 - (vy0 + vh)) / rh };
  for (const k of Object.keys(c)) c[k] = r3(Math.min(1, c[k]));
  return { ...c, max: Math.max(c.left, c.right, c.top, c.bottom) };
}

/** The camera at clip time t from its keys (linear between keys; enough to measure framing). */
export function cameraAt(keys, t) {
  if (!keys?.length) return { zoom: 1, x: 0.5, y: 0.5 };
  const sorted = [...keys].sort((a, b) => a.t - b.t);
  if (t <= sorted[0].t) return sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    const a = sorted[i - 1], b = sorted[i];
    if (t <= b.t) { const k = (t - a.t) / Math.max(1e-6, b.t - a.t); return { zoom: a.zoom + (b.zoom - a.zoom) * k, x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k }; }
  }
  return sorted.at(-1);
}

/**
 * Review check: where the camera cuts off part of the window the viewer is looking at (the focused one, or the
 * one matching `match`), outside zoom-hint close-ups. Returns intervals in clip time with the worst side.
 */
export function croppedWindows({ events, clipIn = 0, duration, output, camera, match = null, threshold = 0.06, minSeconds = 0.8, step = 0.25 }) {
  if (!camera?.length || !(output?.width > 0)) return [];
  const states = windowStates(events);
  const hints = events.filter(e => e.type === "director" && e.kind === "zoom-hint" && e.data?.rect).map(e => ({ v: e.v, until: e.v + (Number(e.data.hold) || 2.5) }));
  const stateAt = v => { let st = null; for (const x of states) { if (x.v <= v + 1e-6) st = x; else break; } return st; };
  const out = [];
  let open = null;
  const close = t => { if (open && t - open.from >= minSeconds) out.push({ from: r3(open.from), to: r3(t), window: open.window, side: open.side, cut: open.cut }); open = null; };
  for (let t = 0; t <= duration + 1e-6; t += step) {
    const v = clipIn + t;
    const w = hints.some(h => h.v <= v && v < h.until) ? null : pickWindow(stateAt(v), match);
    const c = w ? cropOf(w, cameraAt(camera, t), output) : null;
    if (c && c.max > threshold) {
      const side = ["left", "right", "top", "bottom"].find(k => c[k] === c.max);
      const name = String(w.title ?? w.appId ?? w.id).split(" - ")[0];
      if (!open) open = { from: t, window: name, side, cut: c.max };
      else if (c.max > open.cut) Object.assign(open, { side, cut: c.max });
    } else close(t);
  }
  close(duration);
  return out;
}

const visible = v => v && v.mapped !== false && !v.minimized && v.width > 0 && v.height > 0;

/** Window state over time from `windows` (snapshot) and `window` (change) events, both carrying `v` seconds. */
export function windowStates(events) {
  const views = new Map();
  let focused = null;
  const states = []; // {v, views: Map, focused}
  const snap = v => states.push({ v, views: new Map([...views].map(([k, x]) => [k, { ...x }])), focused });
  for (const e of events) {
    if (e.type === "windows") {
      for (const x of e.views ?? []) { views.set(x.id, { ...x, mapped: true }); if (x.activated) focused = x.id; }
      snap(e.v ?? 0);
    } else if (e.type === "window" && e.view?.id !== undefined) {
      const prev = views.get(e.view.id) ?? {};
      const next = { ...prev, ...Object.fromEntries(Object.entries(e.view).filter(([, x]) => x !== undefined)) };
      if (e.change === "mapped") next.mapped = true;
      if (e.change === "unmapped") { next.mapped = false; if (focused === e.view.id) focused = null; }
      if (e.change === "focused" || e.view.activated) focused = e.view.id;
      views.set(e.view.id, next);
      snap(e.v ?? 0);
    }
  }
  return states;
}

function pickWindow(state, match) {
  if (!state) return null;
  const all = [...state.views.values()].filter(visible);
  if (match) {
    const m = match.toLowerCase();
    return all.find(v => `${v.title ?? ""} ${v.appId ?? ""}`.toLowerCase().includes(m)) ?? null;
  }
  return all.find(v => v.id === state.focused) ?? null;
}

/**
 * @param {object} o
 * @param {Array} o.events take events with `v` (video seconds)
 * @param {number} o.clipIn where the clip starts in the take (seconds)
 * @param {number} o.duration clip length (seconds)
 * @param {{x:number,y:number,width:number,height:number}} o.output the recorded output, logical pixels
 * @returns {{keys: Array, shots: Array, problems: string[]}}
 */
// Pacing defaults (spec §8.3 review checks): zoom 1.8x at most (more upscales a 1080p take into softness), moves take
// about a second, and the first move waits `settle` seconds so the viewer sees the shot before it changes.
export function planCamera({ events, clipIn = 0, duration, output, match = null, within = null, fit = "contain", padding = 0.05, maxZoom = 1.8, maxCrop = 0.04, transition = 1.0, establish = 0, settle = 0.8 }) {
  const problems = [];
  if (!(output?.width > 0 && output?.height > 0)) return { keys: [], shots: [], problems: ["the take has no output geometry"] };
  if (!(duration > 0)) return { keys: [], shots: [], problems: ["the clip has no duration"] };
  const end = clipIn + duration;
  const states = windowStates(events);
  const hints = events.filter(e => e.type === "director" && e.kind === "zoom-hint" && e.data?.rect).map(e => ({ v: e.v, until: e.v + (Number(e.data.hold) || 2.5), rect: e.data.rect, label: e.label ?? "" }));

  // Moments the target can change: clip start, window changes, hint starts and ends.
  const moments = [...new Set([clipIn, ...states.map(s => s.v), ...hints.flatMap(h => [h.v, h.until])].filter(v => v >= clipIn && v < end))].sort((a, b) => a - b);
  const stateAt = v => { let s = null; for (const x of states) { if (x.v <= v + 1e-6) s = x; else break; } return s; };
  const shots = [];
  for (const v of moments) {
    const hint = hints.filter(h => h.v <= v + 1e-6 && v < h.until - 1e-6).at(-1);
    let target, why;
    if (hint) { target = hint.rect; why = `zoom-hint "${hint.label}"`; }
    else {
      const w = pickWindow(stateAt(v), match);
      if (w) {
        target = within ? { x: w.x + within.x * w.width, y: w.y + within.y * w.height, width: within.width * w.width, height: within.height * w.height } : w;
        why = `window "${String(w.title ?? w.appId ?? w.id).split(" - ")[0]}"${within ? " (part)" : ""}`;
      } else if (within && !match) {
        // no window to follow (an empty desktop, a presenter such as the avatar): frame that part of the screen
        target = { x: output.x + within.x * output.width, y: output.y + within.y * output.height, width: within.width * output.width, height: within.height * output.height };
        why = "screen (part)";
      }
    }
    const cam = target ? frameRect(target, output, { padding, maxZoom, maxCrop, fit: hint ? "contain" : fit }) : { zoom: 1, x: 0.5, y: 0.5 };
    const prev = shots.at(-1);
    if (prev && prev.zoom === cam.zoom && prev.x === cam.x && prev.y === cam.y) continue;
    shots.push({ t: r3(v - clipIn), ...cam, why: why ?? (match ? `no visible window matches "${match}"` : "no focused window") });
  }
  if (match && !shots.some(s => s.why.startsWith("window"))) problems.push(`no window matching "${match}" is visible during the clip`);

  // Keys: each shot holds until the next one, then eases over `transition` seconds (or less if shots are close).
  const keys = [];
  const add = (t, s) => { if (t <= duration + 1e-6) keys.push({ t: r3(Math.max(0, t)), zoom: s.zoom, x: s.x, y: s.y, ease: "in-out" }); };
  shots.forEach((s, i) => {
    if (i === 0) {
      if (establish > 0 && s.zoom > 1) { add(0, { zoom: 1, x: 0.5, y: 0.5 }); add(Math.min(settle, duration), { zoom: 1, x: 0.5, y: 0.5 }); add(Math.min(settle + establish, duration), s); }
      else add(0, s);
      return;
    }
    const prev = shots[i - 1];
    const from = Math.max(s.t, settle); // never move before the viewer has seen the shot
    const lag = Math.min(transition, Math.max(0.4, (s.t - prev.t) / 2));
    if (keys.at(-1).t < from - 1e-6) add(from, prev);
    add(from + lag, s);
  });
  return { keys, shots, problems };
}
