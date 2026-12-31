// Music gaps ("from after s05 the background music stops"). The bed must run the whole film, ducked
// under speech, quiet only where a scene or region says so (a `hush`, or a scene's/region's own music turning it
// down) and back after. A gap is a stretch over `maxGap` where no bed plays: no bed clip there, a bed that does not
// loop and whose file has ended (its asset's measured length), or a bed envelope at or under `silentDb` for another
// reason (ducks stacked to silence). The bed check (bed.js) asks what is heard where the bed is deliberately off;
// this one asks that the bed is never off by accident. A clip that carries its own sound (`music: true`: a recording
// with a song in it, s09c's heartbeat) silences the bed on purpose (AudioDesign.ownMusicSpans), so that is declared too. Plan only: the same terms the render and the preview play.
import { assetIndex, coverage, finding, r2, sceneAt, union } from "../common.js";
import { envelopeDb } from "../../../client/preview/curves.js";

export const MUSIC_GAP_RULES = Object.freeze({ maxGap: 3, silentDb: -30, step: 0.25, intentional: ["hush", "region", "own-music"] });

/** Where each bed clip actually sounds: [{from, to}] (a non-looping bed stops when its file ends). */
export function bedSounding(plan, state) {
  const { byMedia } = assetIndex(state);
  return (plan.audio ?? []).filter(a => a.role === "music" && (a.volume ?? 1) > 0).map(a => {
    const length = Number(byMedia.get(a.media)?.facts?.duration);
    const plays = a.loop || !(length > 0) ? a.duration : Math.min(a.duration, length - (a.in ?? 0));
    return { from: a.at, to: a.at + Math.max(0, plays), clip: a };
  });
}

/** Stretches with no bed heard and no declared reason: [{from, to, why}] */
export function musicGaps(plan, state, rules = MUSIC_GAP_RULES) {
  const beds = bedSounding(plan, state);
  if (!beds.length) return [{ from: 0, to: plan.duration, why: "the document has no music bed", none: true }];
  const gaps = coverage({ from: 0, to: plan.duration }, beds).gaps.map(g => ({ ...g, why: beds.some(b => !b.clip.loop && b.to < b.clip.at + b.clip.duration - 1e-3) ? "the bed's file ends and it does not loop" : "no bed clip" }));
  // a bed envelope down to silence, outside a declared hush or a scene's/region's own music
  for (const b of beds) {
    const env = b.clip.envelope ?? [];
    const declared = union(env.filter(e => rules.intentional.includes(e.kind)).map(e => ({ from: b.clip.at + e.s - (e.a ?? 0), to: b.clip.at + e.e + (e.r ?? 0) })));
    let start = null;
    for (let t = b.from; t <= b.to; t += rules.step) {
      const silent = t < b.to && envelopeDb(env, t - b.clip.at) <= rules.silentDb && !declared.some(d => t >= d.from && t <= d.to);
      if (silent && start === null) start = t;
      if (!silent && start !== null) { gaps.push({ from: start, to: t, why: "the bed is turned down to silence with no hush or scene music declared there" }); start = null; }
    }
  }
  return gaps.filter(g => g.to - g.from > rules.maxGap).sort((a, b) => a.from - b.from);
}

export const musicgap = {
  id: "musicgap",
  title: "The music bed runs the whole film, quiet only where a scene says so",
  async run({ plan, state, options }) {
    const rules = { ...MUSIC_GAP_RULES, ...(options?.musicgap ?? {}) };
    const gaps = musicGaps(plan, state, rules);
    return {
      findings: gaps.map(g => finding("fail", `no music for ${r2(g.to - g.from)} s from ${r2(g.from)} s (${g.why}): let the bed run (loop it), ducked under speech; mark a deliberate quiet as a hush`, { at: g.from, until: g.to, scene: sceneAt(plan, g.from), code: g.none ? "no-music" : g.from > 0.01 ? "music-lost" : "music-starts-late" })),
      meta: { gaps: gaps.length },
    };
  },
};
