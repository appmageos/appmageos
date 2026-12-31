// Render choices that trade fidelity to the preview for the best output ("whatever gives the best
// render output, with options to disable each, defaulting to what is best"). Each is an exporter parameter (one
// render) and a document setting (presentation.render, every render and the preview's exact mix of that document);
// the exporter's wins.
//
//   motionBlur  true   the clips' motion-blur effect is rendered (a real shutter on camera moves); false drops it
//   ducking     "envelope"   music with the `duck` processor goes down by a smooth gain envelope over where the speech
//                       lines are (the way the `bed` processor ducks, and the shape the live preview plays);
//                       "sidechain": a compressor following the voice. Measured 2026-12-11 (espeak narration over a
//                       Lyria bed, 50 ms windows): the sidechain ducks 14.1 dB but swells 5.8 dB in every word gap
//                       (pumping; gain std 3.2 dB), speech-to-music 13.4 dB median, -2.2 dB at the 10th percentile;
//                       the envelope at 14 dB: no swell (std 0), 13.9 dB median, -0.5 dB at the 10th percentile.
//   master      "two-pass"   measured gain + true-peak limiter; "loudnorm" single-pass; "off": the mix as is
import { BED_DEFAULTS, speechSpans, bedFilters, SPEECH_ROLES } from "./AudioDesign.js";

export const RENDER_SETTINGS = Object.freeze({ motionBlur: true, ducking: "envelope", master: "two-pass" });

/** How deep the envelope ducks a `duck` clip (dB): the sidechain's own median depth under speech (14.1 dB, measured). */
export const DUCK_ENVELOPE_DB = 14;

/** The exporter parameters a render starts from: the document's render settings, then what the caller named. */
export function withDocumentSettings(state, exporter = {}) {
  const doc = state?.presentation?.render ?? {};
  return { ...doc, ...exporter };
}

/**
 * How good against how large, in a person's words. "standard" is what every render is (the exporter's defaults); the
 * other two name their own compression, which only the processor's encoder follows, so they use that.
 */
export const RENDER_QUALITIES = Object.freeze({ best: { crf: 15, preset: "slow", encoder: "cpu" }, standard: {}, small: { crf: 27, encoder: "cpu" } });

/** The settings in force for `exporter` (defaults filled in). */
export function renderSettings(exporter = {}) {
  return {
    motionBlur: exporter.motionBlur ?? RENDER_SETTINGS.motionBlur,
    ducking: exporter.ducking ?? RENDER_SETTINGS.ducking,
    master: exporter.master ?? RENDER_SETTINGS.master,
  };
}

/** Only the settings that differ from the defaults (empty for a document that sets none). */
export function changedSettings(exporter = {}) {
  const s = renderSettings(exporter);
  return Object.fromEntries(Object.entries(s).filter(([k, v]) => v !== RENDER_SETTINGS[k]));
}

/**
 * Apply the settings that change the plan (motion blur, ducking), in place; returns the plan. The plan then keys the
 * parts and the audio mix, so a setting never reuses work made under another.
 */
export function applyRenderSettings(plan, exporter = {}) {
  const s = renderSettings(exporter);
  if (!s.motionBlur) for (const l of plan.layers ?? []) if (l.motionBlur) delete l.motionBlur;
  // duckDb: the envelope's depth (measurements; not an exporter parameter)
  if (s.ducking === "envelope") for (const a of plan.audio ?? []) if (a.duck) envelopeDuck(plan, a, exporter.duckDb ?? DUCK_ENVELOPE_DB);
  return plan;
}

/**
 * A `duck` clip ducked by a gain envelope instead of a compressor: down DUCK_ENVELOPE_DB over every stretch of speech
 * on its `under` roles (merged across short gaps, ramped in before the first word and out after the last: the bed's
 * attack, release and hold), as a volume filter in the clip's own time. The live preview plays `envelope`.
 */
export function envelopeDuck(plan, a, depthDb = DUCK_ENVELOPE_DB) {
  const under = a.duck.under ?? SPEECH_ROLES;
  const p = { ...BED_DEFAULTS, fadeIn: 0, fadeOut: 0 };
  const speech = speechSpans((plan.audio ?? []).filter(x => x !== a), { under, attack: p.attack, release: p.release, hold: p.hold });
  const terms = speech.map(sp => ({ kind: "duck", db: -depthDb, s: sp.start - a.at, e: sp.end - a.at, a: p.attack, r: p.release }))
    .filter(t => t.e + t.r > 0 && t.s - t.a < a.duration)
    .map(t => ({ ...t, s: Math.round(t.s * 1000) / 1000, e: Math.round(t.e * 1000) / 1000 }));
  a.filters.push(...bedFilters({ terms, duration: a.duration, params: p }));
  a.envelope = terms;
  a.ducking = "envelope";
  a.duck = null;
  return a;
}
