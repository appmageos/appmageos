// The Spark performance at any time t (STUDIO-backdrop): which poses to blend and how much, the face, and the
// camera. Pure and deterministic (no clock, no Math.random): the offline page calls `at(t)` for every frame, and the
// unit tests check the same function.

const SHOTS = Object.freeze({
  "close-up": { span: 0.85, focus: 0.62 },
  medium: { span: 1.1, focus: 0.55 },
  full: { span: 1.5, focus: 0.5 },
  wide: { span: 2.4, focus: 0.5 },
});
export const SPARK_SHOTS = Object.keys(SHOTS);

const clamp01 = v => Math.max(0, Math.min(1, v));
const smooth = p => { const x = clamp01(p); return x * x * (3 - 2 * x); };
const EASES = {
  linear: p => p, in: p => p * p * p, out: p => 1 - (1 - p) ** 3, hold: p => (p < 1 ? 0 : 1),
  "in-out": p => (p < 0.5 ? 4 * p * p * p : 1 - (-2 * p + 2) ** 3 / 2),
};

const ENTRANCE = new Set(["appear"]);
const EXIT = new Set(["disappear"]);
export const GESTURE_FADE_IN = 0.3, GESTURE_FADE_OUT = 0.4, EMOTION_FADE = 0.35;

/** A seeded blink schedule: one blink every 2-6 s, 0.18 s each (the desktop's own timing). */
export function blinkTimes(seed, duration) {
  let a = (Number(seed) >>> 0) || 1;
  const rnd = () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const out = [];
  for (let t = 0.8 + rnd() * 1.5; t < duration; t += 2 + rnd() * 4) out.push(Math.round(t * 1000) / 1000);
  return out;
}
function blinkAt(times, t) {
  for (const b of times) {
    const d = t - b;
    if (d < 0) break;
    if (d < 0.06) return d / 0.06;
    if (d < 0.09) return 1;
    if (d < 0.18) return 1 - (d - 0.09) / 0.09;
  }
  return 0;
}

/**
 * Mouth shapes smoothed like the desktop's lip sync (opens fast, closes a little slower), computed once over the
 * whole track so any frame can be read directly.
 */
export function smoothVisemes(track) {
  if (!track?.frames?.length) return [];
  const keys = ["aa", "ih", "ou", "ee", "oh"];
  const pose = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };
  return track.frames.map(target => {
    for (const k of keys) pose[k] += ((target[k] ?? 0) - pose[k]) * ((target[k] ?? 0) > pose[k] ? 0.7 : 0.45);
    return { ...pose };
  });
}

/**
 * params: {idle, gestures [{t, name, duration?}], emotions [{t, name, weight}], shot, x, orbit, height,
 * camera [{t, shot?, x?, orbit?, height?, dolly?, ease}], voiceAt, talk, blinkSeed}
 * durations: gesture name -> seconds (the avatar animation catalogue).
 */
export function sparkTimeline(params, { duration, durations = {}, visemes = null, visemeFps = 60 } = {}) {
  const p = params ?? {};
  const idle = p.idle ?? "idle_natural";
  const gestures = [...(p.gestures ?? [])].sort((a, b) => a.t - b.t).map(g => ({ ...g, d: g.duration ?? durations[g.name] ?? 2 }));
  const emotions = [...(p.emotions ?? [])].sort((a, b) => a.t - b.t);
  const blinks = blinkTimes(p.blinkSeed ?? 7, duration ?? 60);
  const mouth = smoothVisemes(visemes);
  const voiceAt = p.voiceAt ?? 0;
  // speaking envelope: mouth openness averaged over half a second, so the arms move with phrases, not syllables
  const open = mouth.map(m => Math.min(1, m.aa + m.oh + m.ee));
  const win = Math.round(visemeFps * 0.25);
  const env = open.map((_, i) => { let s = 0, n = 0; for (let k = Math.max(0, i - win); k <= Math.min(open.length - 1, i + win); k++) { s += open[k]; n++; } return n ? s / n : 0; });

  const baseCam = { shot: p.shot ?? "medium", x: p.x ?? 0.5, orbit: p.orbit ?? 0, height: p.height ?? 6, dolly: 1 };
  const camKeys = [...(p.camera ?? [])].sort((a, b) => a.t - b.t);
  const camValue = (k) => {
    const shot = SHOTS[k.shot ?? baseCam.shot] ?? SHOTS.medium;
    return { span: shot.span * (k.dolly ?? baseCam.dolly), focus: shot.focus, x: k.x ?? baseCam.x, orbit: k.orbit ?? baseCam.orbit, height: k.height ?? baseCam.height };
  };
  const cameraAt = t => {
    if (!camKeys.length) return camValue(baseCam);
    if (t <= camKeys[0].t) return camValue({ ...baseCam, ...camKeys[0] });
    for (let i = 1; i < camKeys.length; i++) {
      if (t < camKeys[i].t) {
        const a = camValue({ ...baseCam, ...camKeys[i - 1] }), b = camValue({ ...baseCam, ...camKeys[i] });
        const e = (EASES[camKeys[i].ease ?? "in-out"] ?? EASES["in-out"])((t - camKeys[i - 1].t) / (camKeys[i].t - camKeys[i - 1].t));
        return Object.fromEntries(Object.keys(a).map(key => [key, a[key] + (b[key] - a[key]) * e]));
      }
    }
    return camValue({ ...baseCam, ...camKeys.at(-1) });
  };

  return {
    gestures, blinks,
    at(t) {
      let visible = true;
      const active = [];
      for (const g of gestures) {
        const local = t - g.t;
        if (ENTRANCE.has(g.name) && local < 0) visible = false;
        if (EXIT.has(g.name) && local > g.d) visible = false;
        if (local < 0 || local > g.d) continue;
        // a portal carries its own scale, so it is not faded where the character is not there: an entrance
        // starts at full weight and settles into the idle at its end, an exit leaves the idle and ends at full weight
        const fadeIn = EXIT.has(g.name) || !ENTRANCE.has(g.name) ? smooth(local / GESTURE_FADE_IN) : 1;
        const fadeOut = ENTRANCE.has(g.name) || !EXIT.has(g.name) ? smooth((g.d - local) / GESTURE_FADE_OUT) : 1;
        const w = ENTRANCE.has(g.name) ? fadeOut : EXIT.has(g.name) ? fadeIn : Math.min(fadeIn, fadeOut);
        // progress 0..1 through the gesture: the page plays the animator's own version over the same span
        active.push({ anim: g.name, t: local, progress: Math.round(local / g.d * 1e4) / 1e4, w: Math.round(w * 1e4) / 1e4 });
      }
      // emotion: the latest one held, cross-faded from the one before
      const expressions = {};
      let current = -1;
      for (let i = 0; i < emotions.length; i++) if (emotions[i].t <= t) current = i;
      if (current >= 0) {
        const e = emotions[current];
        const f = smooth((t - e.t) / EMOTION_FADE);
        if (e.name !== "neutral") expressions[e.name] = (e.weight ?? 1) * f;
        const prev = emotions[current - 1];
        if (prev && f < 1 && prev.name !== "neutral") expressions[prev.name] = (expressions[prev.name] ?? 0) + (prev.weight ?? 1) * (1 - f);
      }
      const vi = Math.floor((t - voiceAt) * visemeFps);
      const m = vi >= 0 && vi < mouth.length ? mouth[vi] : { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };
      const talk = p.talk === false || vi < 0 || vi >= env.length ? 0 : smooth(env[vi] * 2.2);
      return {
        visible, scale: 1,
        idle: { anim: idle, t },
        gestures: active,
        talk: active.length ? talk * (1 - Math.max(...active.map(a => a.w))) : talk,
        expressions, blink: blinkAt(blinks, t), mouth: m, camera: cameraAt(t),
      };
    },
  };
}
