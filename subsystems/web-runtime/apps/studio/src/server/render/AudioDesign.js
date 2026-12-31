// Sound design: the music bed (ducked under narration, swelling at chapter cards, faded
// in and out), the voice chain, sound effects placed from what happened on screen, the two-pass master and the
// measurements a listen-check needs. Pure apart from masterMix, which takes its runners, so the exact filters
// and numbers are unit-tested.
//
// The bed's level is a gain envelope computed from the timeline, not a compressor listening to the speech: the
// compiler knows where every narration line starts and ends, so the bed is already down when the first word
// comes (attack before the line), comes back after it (release), stays down through short gaps between lines
// (hold) and lifts for chapter cards. Raised-cosine ramps keep every move smooth; the depth is exact.

import { windowAt, envelopeDb } from "../../client/preview/curves.js";
import { joinBalanced } from "./ExpressionTree.js";
export { windowAt, envelopeDb };

const r3 = v => Math.round(v * 1000) / 1000;
const num = v => Number(Number(v).toFixed(4)).toString();

export const SPEECH_ROLES = Object.freeze(["narration", "dialogue"]);

/** The bed processor's defaults (plugin `bed`); dB values are positive amounts. */
export const BED_DEFAULTS = Object.freeze({
  gainDb: 0, duckDb: 12, attack: 0.35, release: 0.9, hold: 1.2, under: SPEECH_ROLES,
  hushDb: 40, hushRelease: 0.8,
  sections: "swell", swellDb: 4, swellIn: 1, swellOut: 1.6, breathDb: 14, breathLength: 1.5,
  fadeIn: 1.5, fadeOut: 3,
});

export const BED_LUFS = -24; // a bed sits about 6 LU under narration before ducking

/** The gain (dB) that brings music of this loudness to a bed's level; 0 when it was never measured. */
export const bedGain = (integrated, level = BED_LUFS) => (Number.isFinite(integrated) ? Math.max(-40, Math.min(20, Math.round((level - integrated) * 100) / 100)) : 0);

/** Speech on the timeline, merged so short gaps (or ramps that would meet) stay ducked: [{start, end}]. */
export function speechSpans(audio, { under = SPEECH_ROLES, attack = BED_DEFAULTS.attack, release = BED_DEFAULTS.release, hold = BED_DEFAULTS.hold } = {}) {
  // a clip that knows where its own sound is speech (clip `speech`) ducks the bed there only
  const spans = audio.filter(a => under.includes(a.role) && a.duration > 0)
    .flatMap(a => a.speech ? a.speech : [{ start: a.at, end: a.at + a.duration }]).sort((x, y) => x.start - y.start);
  const gap = Math.max(hold, attack + release);
  const out = [];
  for (const s of spans) {
    const last = out[out.length - 1];
    if (last && s.start - last.end < gap) last.end = Math.max(last.end, s.end);
    else out.push({ ...s });
  }
  return out.map(s => ({ start: r3(s.start), end: r3(s.end) }));
}

// Overlay templates that hide a cut (they cover the frame at their midpoint): a whoosh on the cut, not a card pop.
export const OVERLAY_TRANSITIONS = /^(wipe|dip|light-sweep|logo-wipe)$/;
const CARD_EXCLUDE = /^(captions|click-ripple|speed-badge|wipe|dip|light-sweep|logo-wipe)$/;

/**
 * Section marks: chapter cards (overlays on a `chapters` track or from a chapter template), else the starts of
 * timeline scenes after the first. [{start, end, clip}]
 */
export function sectionMarks(plan) {
  const cards = (plan.layers ?? []).filter(l => l.type === "overlay" && l.trackId !== "captions"
    && (l.trackId === "chapters" || /chapter/.test(l.template ?? "")))
    .map(l => ({ start: l.at, end: l.at + l.duration, clip: l.clipId })).sort((a, b) => a.start - b.start);
  // a template's own swell cues (e.g. the music rising on a logo reveal) are sections too
  const swells = templateCues(plan, "swell").map(c => ({ start: r3(c.at), end: r3(c.end ?? c.at), clip: c.clip }));
  const base = cards.length ? cards.map(c => ({ start: r3(c.start), end: r3(c.end), clip: c.clip }))
    : (plan.scenes ?? []).filter(s => s.start > 0).map(s => ({ start: r3(s.start), end: r3(s.start), clip: null }));
  return [...base, ...swells].sort((a, b) => a.start - b.start);
}

/** Sound cues declared by templates (library `studioCues`), in timeline seconds: [{clip, kind, at, end?, offset}]. */
export function templateCues(plan, kind) {
  return (plan.layers ?? []).filter(l => l.type === "overlay" && Array.isArray(l.cues) && !l.clipId.includes("~"))
    .flatMap(l => l.cues.filter(c => !kind || c.kind === kind).map(c => ({ clip: l.clipId, kind: c.kind, offset: c.t, at: l.at + c.t,
      ...(c.end !== undefined ? { end: l.at + c.end } : {}) })));
}

/**
 * Gain terms of one bed clip in its own time (0 = the clip's start): each adds `db` inside [s, e], with a
 * raised-cosine ramp of `a` seconds before s and `r` seconds after e.
 */
export function bedTerms({ at, duration, speech, sections, hushes = [], scenes = [], own = [], params, regions = [], duckRegions = [] }) {
  const p = { ...BED_DEFAULTS, ...params };
  const terms = [];
  // music in a clip's own sound (ownMusicSpans): the bed silent for as long as it plays
  for (const m of own) terms.push({ kind: "own-music", db: OWN_MUSIC.db, s: m.start - at, e: m.end - at, a: OWN_MUSIC.fade, r: OWN_MUSIC.fade });
  // a scene's own music setting (sceneMusic): the bed held down for the whole scene
  for (const sc of scenes) terms.push({ kind: "scene", db: sc.db, s: sc.start - at, e: sc.end - at, a: sc.fade, r: sc.fade });
  // a template's hush cue: the music drops out for a beat of silence (a hard cut down, a softer return)
  for (const h of hushes) terms.push({ kind: "hush", db: -p.hushDb, s: h.start - at, e: h.end - at, a: 0.06, r: p.hushRelease });
  if (p.gainDb) terms.push({ kind: "level", db: p.gainDb, s: -1e6, e: 1e6, a: 1, r: 1 });
  // a music region's duck depth (engine/Regions.js) replaces the bed's own where the speech falls inside it
  const duckAt = s => duckRegions.find(d => s >= d.s && s < d.e)?.duckDb ?? p.duckDb;
  for (const sp of speech) terms.push({ kind: "duck", db: -duckAt(sp.start - at), s: sp.start - at, e: sp.end - at, a: p.attack, r: p.release });
  // track regions (engine/Regions.js): level or off over a range, in clip time already
  for (const g of regions) terms.push({ ...g });
  if (p.sections !== "none") {
    for (const sec of sections) {
      const s = sec.start - at, e = sec.end - at;
      if (p.sections === "breath") {
        terms.push({ kind: "breath", db: -p.breathDb, s, e: s, a: p.breathLength, r: Math.min(0.6, p.swellIn) });
        terms.push({ kind: "swell", db: p.swellDb, s: s + p.swellIn, e: Math.max(e, s + p.swellIn), a: p.swellIn, r: p.swellOut });
      } else terms.push({ kind: "swell", db: p.swellDb, s, e: Math.max(e, s), a: p.swellIn, r: p.swellOut });
    }
  }
  return terms.filter(t => t.db !== 0 && t.e + t.r > 0 && t.s - t.a < duration)
    .map(t => ({ ...t, s: r3(t.s), e: r3(t.e), a: Math.max(0.01, t.a), r: Math.max(0.01, t.r) }));
}

// windowAt and envelopeDb (the JavaScript form) live in client/preview/curves.js: the preview player plays the same envelope.

/** One term as an ffmpeg expression (raised cosines, `t` the frame time). */
export function termExpression(term) {
  if (term.kind === "level") return `(${num(term.db)})`;
  const from = num(term.s - term.a), to = num(term.e + term.r);
  const rise = `(0.5-0.5*cos(PI*clip((t-(${from}))/${num(term.a)},0,1)))`;
  const fall = `(0.5-0.5*cos(PI*clip(((${to})-t)/${num(term.r)},0,1)))`;
  // if() evaluates one branch, so a term costs a comparison outside its window
  return `if(between(t,${from},${to}),(${num(term.db)})*${rise}*${fall},0)`;
}

/**
 * The bed's filters: the envelope as a volume evaluated every 8 samples (steps of at most ~0.01 dB, below what
 * a listener or the click check can find) and
 * half-sine fades at the clip's start and end. Applied in clip time, before the clip is placed on the timeline.
 */
export function bedFilters({ terms, duration, params }) {
  const p = { ...BED_DEFAULTS, ...params };
  const f = [];
  if (terms.length) f.push("asetnsamples=n=8:p=0", `volume='pow(10,(${joinBalanced(terms.map(termExpression))})/20)':eval=frame`);
  if (p.fadeIn > 0) f.push(`afade=t=in:st=0:d=${num(Math.min(p.fadeIn, duration / 2))}:curve=hsin`);
  if (p.fadeOut > 0) { const d = Math.min(p.fadeOut, duration / 2); f.push(`afade=t=out:st=${num(Math.max(0, duration - d))}:d=${num(d)}:curve=hsin`); }
  return f;
}

export const SCENE_MUSIC = Object.freeze({ mute: -60, duck: -12, fade: 0.6 });

/** How the bed leaves room for music a clip carries itself: silent, easing out and back over `fade` seconds. */
export const OWN_MUSIC = Object.freeze({ db: -60, fade: 0.4 });

/**
 * Where clips that carry their own music (`music: true`: a recording in which a song plays) sound on the timeline,
 * merged: [{start, end}]. The bed is silent there, so the two musics never mix (benchmark 2026-12-10).
 */
export function ownMusicSpans(plan) {
  const spans = [...(plan.audio ?? []), ...(plan.layers ?? [])]
    .filter(x => x.music && x.duration > 0 && (x.volume ?? 1) > 0 && (x.role !== undefined || x.hasAudio))
    .map(x => ({ start: x.at, end: x.at + x.duration })).sort((a, b) => a.start - b.start);
  const out = [];
  for (const s of spans) {
    const last = out[out.length - 1];
    if (last && s.start - last.end < 2 * OWN_MUSIC.fade) last.end = Math.max(last.end, s.end);
    else out.push({ ...s });
  }
  return out.map(s => ({ start: r3(s.start), end: r3(s.end) }));
}

/**
 * Timeline scenes that set their own music bed level (`music` on presentation.scenes): [{scene, start, end, db, fade}],
 * each running from the scene's start to the next scene's start (or the end of the timeline). The bed eases down
 * over `fade` before the scene starts and back up over `fade` after it ends.
 */
export function sceneMusic(plan) {
  const scenes = [...(plan.scenes ?? [])].sort((a, b) => a.start - b.start);
  return scenes.flatMap((s, i) => {
    if (!s.music) return [];
    const m = typeof s.music === "string" ? { db: SCENE_MUSIC[s.music], fade: SCENE_MUSIC.fade } : { fade: SCENE_MUSIC.fade, ...s.music };
    return [{ scene: s.id, start: r3(s.start), end: r3(scenes[i + 1]?.start ?? plan.duration), db: m.db, fade: m.fade }];
  });
}

/**
 * Resolve the timeline-aware processors (`design` on plan.audio entries, from the compiler) into filters, once
 * every clip's place is known. Returns the plan, changed in place.
 */
export function applySoundDesign(plan) {
  const sections = sectionMarks(plan);
  const hushes = templateCues(plan, "hush").map(c => ({ start: r3(c.at), end: r3(c.end ?? c.at + 0.6), clip: c.clip }));
  const own = ownMusicSpans(plan);
  for (const a of plan.audio) {
    // a track region on a plain clip (narration, sfx): its gain terms as a volume filter, the same form as the bed's
    if (!a.design?.length) {
      if (a.regionGain?.length) {
        const terms = a.regionGain.filter(t => t.e + t.r > 0 && t.s - t.a < a.duration).map(t => ({ ...t, a: Math.max(0.01, t.a), r: Math.max(0.01, t.r) }));
        if (terms.length) { a.filters.push("asetnsamples=n=8:p=0", `volume='pow(10,(${joinBalanced(terms.map(termExpression))})/20)':eval=frame`); a.envelope = terms; }
      }
      continue;
    }
    const summary = [];
    for (const d of a.design) {
      if (d.kind !== "bed") continue;
      const p = { ...BED_DEFAULTS, ...d.params };
      const speech = speechSpans(plan.audio.filter(x => x !== a), p);
      // per-scene music is a music region now (Regions.sceneMusicRegions): it arrives in a.regionGain
      const terms = bedTerms({ at: a.at, duration: a.duration, speech, sections, hushes, own, params: p, regions: a.regionGain ?? [], duckRegions: a.regionDuck ?? [] });
      a.filters.push(...bedFilters({ terms, duration: a.duration, params: p }));
      a.envelope = terms; // the live mix plays these very terms (StudioPreview.bedEnvelopes)
      const sceneTerms = terms.filter(t => t.kind === "region" && String(t.region).startsWith("scene-music-")).length;
      const regionTerms = terms.filter(t => t.kind === "region").length - sceneTerms;
      summary.push({ plugin: d.plugin, ducks: terms.filter(t => t.kind === "duck").length, swells: terms.filter(t => t.kind === "swell").length,
        ...(sceneTerms ? { scenes: sceneTerms } : {}), ...(regionTerms ? { regions: regionTerms } : {}),
        ...(own.length ? { ownMusic: terms.filter(t => t.kind === "own-music").length } : {}) });
    }
    a.design = summary;
  }
  return plan;
}

// ── voice ──

export const VOICE_DEFAULTS = Object.freeze({ gainDb: 0, highpass: 80, deess: 0.45, presenceDb: 1.5, compress: true });

/** The narration chain: loudness-match gain, rumble high-pass, a little presence, de-esser, gentle compression. */
export function voiceFilters(params = {}) {
  const p = { ...VOICE_DEFAULTS, ...params };
  return [
    p.gainDb ? `volume=${num(p.gainDb)}dB` : null,
    p.highpass > 0 ? `highpass=f=${num(p.highpass)}:poles=2` : null,
    p.presenceDb ? `equalizer=f=3200:t=q:w=0.9:g=${num(p.presenceDb)}` : null,
    p.deess > 0 ? `deesser=i=${num(p.deess)}:m=0.5:f=0.5:s=o` : null,
    p.compress ? "acompressor=threshold=0.125:ratio=2.5:attack=8:release=150:knee=4:makeup=1" : null,
  ].filter(Boolean);
}

/**
 * The gain that brings one narration line to `target` LUFS, held back so its true peak stays under
 * `peakCeiling` dBTP (a line that would have to clip to be loud enough is reported, not clipped).
 */
export function voiceGain({ integrated, truePeak } = {}, { target = -18, peakCeiling = -1 } = {}) {
  if (!Number.isFinite(integrated)) return { gainDb: 0, capped: false, silent: true };
  let gainDb = target - integrated;
  let capped = false;
  if (Number.isFinite(truePeak) && truePeak + gainDb > peakCeiling) { gainDb = peakCeiling - truePeak; capped = true; }
  gainDb = Math.round(gainDb * 100) / 100;
  return { gainDb, capped, silent: false, expected: { integrated: r3(integrated + gainDb), truePeak: Number.isFinite(truePeak) ? r3(truePeak + gainDb) : null } };
}

/** Runs of at least `run` consecutive samples at full scale: a recording that clipped. */
export function clippedRuns(samples, { level = 0.999, run = 3 } = {}) {
  let runs = 0, n = 0;
  for (let i = 0; i < samples.length; i++) {
    if (Math.abs(samples[i]) >= level) { n++; if (n === run) runs++; } else n = 0;
  }
  return runs;
}

// ── generated / imported music ──

/** Headroom, de-click and a true-peak-safe limit for music entering a project (generated beds arrive at 0 dBFS with clicks). */
export function cleanMusicFilters({ headroomDb = -6, lowpass = 15000 } = {}) {
  return [`volume=${num(headroomDb)}dB`, "adeclick=w=55:o=75", `lowpass=f=${lowpass}`, ...truePeakLimit(-3)];
}

/** A limiter at `ceilingDb`, run 4x oversampled so inter-sample (true) peaks are caught too. */
export function truePeakLimit(ceilingDb) {
  return ["aresample=192000", `alimiter=limit=${num(Math.min(1, 10 ** (ceilingDb / 20)))}:attack=1:release=60:level=0:latency=1`, "aresample=48000"];
}

/**
 * Streaming listen-check of a mono signal: clicks are 10 ms frames where the second difference spikes
 * (crest > 9) on audible signal (peak > 0.02), and the spike itself is a real step (> 0.005, about -46 dBFS): the
 * AAC encoder's own noise on a smooth pad reaches a crest of 9-10 at a far smaller size and is not a click.
 * Clipping is a run of `clipRun` samples at full scale. Feed it
 * chunks with push(); result() gives click times (s), clipped runs and the sample peak.
 */
export class MixScanner {
  constructor(rate, { crest = 9, peak = 0.02, spike = 0.005, frame = 0.01, clipLevel = 0.999, clipRun = 3 } = {}) {
    Object.assign(this, { rate, crest, peakLevel: peak, spike, clipLevel, clipRun });
    this.n = Math.max(8, Math.round(rate * frame));
    this.buf = new Float32Array(this.n + 2);
    this.fill = 2; // the two samples before the frame (second difference)
    this.offset = 0;
    this.clicks = [];
    this.runs = 0; this.run = 0; this.peak = 0;
  }

  /** Mono samples, or interleaved stereo with channels 2: clicks on the mid signal, clipping and peak on each channel. */
  push(samples, channels = 1) {
    for (let i = 0; i + channels <= samples.length; i += channels) {
      let x = samples[i], loud = Math.abs(x);
      if (channels === 2) { const y = samples[i + 1]; loud = Math.max(loud, Math.abs(y)); x = (x + y) / 2; }
      if (loud > this.peak) this.peak = loud;
      if (loud >= this.clipLevel) { this.run++; if (this.run === this.clipRun) this.runs++; } else this.run = 0;
      this.buf[this.fill++] = x;
      if (this.fill === this.n + 2) this.frame();
    }
  }

  frame() {
    const b = this.buf, n = this.n;
    let pk = 0, d2max = 0, d2sum = 0;
    for (let i = 2; i < n + 2; i++) {
      if (Math.abs(b[i]) > pk) pk = Math.abs(b[i]);
      if (this.offset === 0 && i < 4) continue; // the stream's first two samples have no history
      const d2 = b[i] - 2 * b[i - 1] + b[i - 2];
      d2sum += d2 * d2;
      if (Math.abs(d2) > d2max) d2max = Math.abs(d2);
    }
    const rms = Math.sqrt(d2sum / n);
    if (pk > this.peakLevel && d2max > this.spike && rms > 0 && d2max / rms > this.crest) this.clicks.push(r3(this.offset / this.rate));
    b[0] = b[n]; b[1] = b[n + 1];
    this.fill = 2;
    this.offset += n;
  }

  result() {
    return { clicks: this.clicks, clippedRuns: this.runs, peakDb: this.peak > 0 ? Math.round(2000 * Math.log10(this.peak)) / 100 : null };
  }
}

/** Click times (s) in a whole signal; see MixScanner. */
export function clickFrames(samples, rate, options) {
  const s = new MixScanner(rate, options);
  s.push(samples);
  return s.result().clicks;
}

// ── sound effects ──

const PRESSED = new Set(["pressed", "down", "press", 1, true]);

export const SFX_DEFAULTS = Object.freeze({
  click: { sound: "click-soft", volume: 0.3, minGap: 0.15 },
  transition: { sound: "whoosh-soft", volume: 0.35, peak: 0.4 }, // the sound's loudest moment, seconds in
  card: { sound: "pop-soft", volume: 0.32, minGap: 0.8 },
});

/** Clicks of a take clip, clip-relative seconds: button presses, else the shot list's click/type cursor marks. */
export function takeClicks(events, { clipIn = 0, duration, minGap = SFX_DEFAULTS.click.minGap } = {}) {
  const end = clipIn + duration;
  const inClip = v => Number.isFinite(v) && v >= clipIn && v < end - 0.05;
  let times = events.filter(e => e.type === "button" && PRESSED.has(e.state) && inClip(e.v)).map(e => e.v);
  if (!times.length) times = events.filter(e => e.type === "director" && e.kind === "cursor" && ["click", "type", undefined].includes(e.data?.action) && inClip(e.v)).map(e => e.v);
  times.sort((a, b) => a - b);
  const out = [];
  for (const v of times) if (!out.length || v - out[out.length - 1] >= minGap) out.push(v);
  return out.map(v => r3(v - clipIn));
}

/**
 * Where sound effects go, anchored to the clips they belong to (`with`), so they follow when the edit moves:
 *   clicks       [{clip, offsets: [clip seconds]}]
 *   transitions  [{to, cut, toAt}] the incoming clip, the cut time and that clip's start (timeline seconds)
 *   cards        [{clip, at, offset?}] chapter cards and other graphics, and template hit cues (offset into the clip)
 * Returns clips for the `sfx-auto` track: {id, asset, with, volume, kind}.
 */
export function planSfx({ clicks = [], transitions = [], cards = [], sounds = {} }) {
  const cfg = { click: { ...SFX_DEFAULTS.click, ...sounds.click }, transition: { ...SFX_DEFAULTS.transition, ...sounds.transition }, card: { ...SFX_DEFAULTS.card, ...sounds.card } };
  const out = [];
  const add = (kind, clip, offset) => out.push({ id: `sfx-auto-${kind}-${out.filter(o => o.kind === kind).length + 1}`, kind, asset: `asset:sfx-${cfg[kind].sound}`,
    with: { clip, offset: r3(offset) }, volume: cfg[kind].volume });
  for (const c of clicks) for (const o of c.offsets) add("click", c.clip, o);
  for (const t of transitions) add("transition", t.to, t.cut - t.toAt - cfg.transition.peak);
  let last = -Infinity;
  for (const c of [...cards].sort((a, b) => a.at - b.at)) {
    if (c.at - last < cfg.card.minGap) continue;
    last = c.at;
    add("card", c.clip, c.offset ?? 0);
  }
  return out;
}

/** Overlay transitions as sfx transitions: the cut they hide is their midpoint; the whoosh is anchored to the overlay.
 * A template's whoosh cues count as transitions at their own time. */
export function overlayTransitionCuts(plan) {
  return [...(plan.layers ?? []).filter(l => l.type === "overlay" && OVERLAY_TRANSITIONS.test(l.template ?? "") && !l.clipId.includes("~"))
    .map(l => ({ to: l.clipId, cut: r3(l.at + l.duration / 2), toAt: l.at })),
  ...templateCues(plan, "whoosh").map(c => ({ to: c.clip, cut: r3(c.at), toAt: r3(c.at - c.offset) }))];
}

/** Graphics that get a pop: overlays except captions, cursors, ripples and badges. */
export function cardLayers(plan) {
  return (plan.layers ?? []).filter(l => l.type === "overlay" && l.trackId !== "captions" && l.trackId !== "cursor"
    && !l.clipId.startsWith("caption-") && !l.clipId.endsWith("-cursor") && !CARD_EXCLUDE.test(l.template ?? "") && !l.clipId.includes("~")
    && !Array.isArray(l.cues)); // a template with its own sound cues brings its own sounds
}

// ── master ──

/**
 * The two-pass master. The mix is written unmastered as 32-bit float (it cannot clip), measured, raised or
 * lowered to the target by a plain gain (no pumping, unlike single-pass loudnorm) and limited at
 * `truePeakDb - 0.5` (the AAC encoder adds up to ~0.5 dB of inter-sample peak); a final measurement
 * corrects the gain once more when the limiter took the loudness off target.
 *   run(args)       runs ffmpeg (the renderer's runner: own unit, memory limit, cancellation)
 *   measure(file)   {integrated, truePeak} (MediaProbe.measureLoudness)
 *   mixArgs(out)    the mix's ffmpeg arguments writing the unmastered WAV to `out`
 */
export async function masterMix({ run, measure, mixArgs, out, lufs = -14, truePeakDb = -1, audioKbps = 192, remove = async () => {} }) {
  const premaster = `${out}.premaster.wav`;
  try {
    await run(mixArgs(premaster));
    const before = await measure(premaster);
    let gainDb = Number.isFinite(before.integrated) ? lufs - before.integrated : 0;
    const encode = gain => run(masterArgs({ input: premaster, out, gainDb: gain, truePeakDb, audioKbps }));
    await encode(gainDb);
    let after = await measure(out);
    let passes = 1;
    if (Number.isFinite(after.integrated) && Number.isFinite(before.integrated) && Math.abs(after.integrated - lufs) > 0.4 && Math.abs(lufs - after.integrated) < 6) {
      gainDb += lufs - after.integrated;
      await encode(gainDb);
      after = await measure(out);
      passes = 2;
    }
    return { premaster: before, master: after, gainDb: Math.round(gainDb * 100) / 100, passes };
  } finally {
    await remove(premaster);
  }
}

/** ffmpeg arguments for the master pass: gain, true-peak limit, AAC at 48 kHz. */
export function masterArgs({ input, out, gainDb, truePeakDb = -1, audioKbps = 192 }) {
  const chain = [`volume=${num(gainDb)}dB`, ...truePeakLimit(truePeakDb - 0.5), "aformat=sample_rates=48000:channel_layouts=stereo"];
  return ["-hide_banner", "-nostdin", "-y", "-loglevel", "error", "-i", input, "-af", chain.join(","), "-c:a", "aac", "-b:a", `${audioKbps}k`, "-ar", "48000", out];
}

// ── analysis (listen-check by measurement) ──

/** RMS level (dBFS) per window of `window` seconds. */
export function rmsWindows(samples, rate, window = 0.1) {
  const n = Math.max(1, Math.round(rate * window));
  const out = [];
  for (let s = 0; s + n <= samples.length; s += n) {
    let sum = 0;
    for (let i = s; i < s + n; i++) sum += samples[i] * samples[i];
    const rms = Math.sqrt(sum / n);
    out.push(rms > 0 ? 20 * Math.log10(rms) : -120);
  }
  return out;
}

const median = list => { if (!list.length) return null; const s = [...list].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };

/**
 * How far the bed goes down under speech, from RMS windows of the bed stem (dB). With `dry` (the same stem
 * rendered without ducking) the depth is the per-window difference, so the music's own swells and chord
 * changes do not count; without it, the median inside speech against outside it (away from ramps, fades and
 * sections).
 */
export function duckingDepth(rms, { dry = null, window = 0.1, speech, sections = [], margin = 1, duration }) {
  const inside = [], outside = [], diffIn = [], diffOut = [];
  const near = (t, list, pad) => list.some(s => t > s.start - pad && t < s.end + pad);
  rms.forEach((db, i) => {
    const t = (i + 0.5) * window;
    if (db < -90 || t < 3 || (duration && t > duration - 3)) return; // silence, fade-in, fade-out
    if (near(t, sections, 2)) return;
    const d = dry && Number.isFinite(dry[i]) ? dry[i] - db : null;
    if (speech.some(s => t > s.start + margin && t < s.end - margin)) { inside.push(db); if (d !== null) diffIn.push(d); }
    else if (!near(t, speech, margin + 0.5)) { outside.push(db); if (d !== null) diffOut.push(d); }
  });
  const a = median(inside), b = median(outside);
  const depth = dry ? median(diffIn) : a === null || b === null ? null : b - a;
  return {
    underSpeech: a === null ? null : r3(a), between: b === null ? null : r3(b), depthDb: depth === null ? null : r3(depth),
    ...(dry ? { betweenChange: diffOut.length ? r3(median(diffOut)) : null, method: "against the stem without ducking" } : { method: "inside vs outside speech" }),
    windows: { inside: inside.length, outside: outside.length },
  };
}
