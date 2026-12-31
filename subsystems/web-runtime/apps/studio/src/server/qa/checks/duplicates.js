// Duplicate speech (preview 2026-12-10): the same stretch of a take's sound heard twice in the mix -- the
// picture clip's own sound and its voice twin (an audio clip of the same take), or two twins -- is an echo or a
// repeated reply. Every heard source of a take is mapped to the take's clock; two that share more than `minOverlap`
// s of it (with speech in it, when the take's speech map is known) fail.
import { assetIndex, finding, r2, sceneAt, takeLayers } from "../common.js";

export const DUPLICATE_RULES = Object.freeze({ minOverlap: 0.4 });

/** Everything that plays a take's sound: [{asset, from, to (take clock), at (timeline), clip}]. */
export function heardTakeSources(plan, state) {
  const { byMedia } = assetIndex(state);
  const takeOf = media => { const a = byMedia.get(media); return a?.facts?.take ? a : null; };
  return [
    ...takeLayers(plan, state).filter(tl => tl.take && (tl.layer.volume ?? 1) > 0 && tl.layer.hasAudio).map(tl => ({ asset: tl.asset.id, from: tl.from, to: tl.to, at: tl.at, clip: tl.layer.clipId, kind: "picture" })),
    ...(plan.audio ?? []).filter(a => a.media && (a.volume ?? 1) > 0 && takeOf(a.media)).map(a => ({ asset: takeOf(a.media).id, from: a.in ?? 0, to: (a.in ?? 0) + a.duration, at: a.at, clip: a.clipId, kind: "sound" })),
  ];
}

export const duplicates = {
  id: "duplicates",
  title: "No speech is heard twice",
  run({ plan, state, speech, options }) {
    const rules = { ...DUPLICATE_RULES, ...(options?.duplicates ?? {}) };
    const sources = heardTakeSources(plan, state);
    const findings = [];
    for (let i = 0; i < sources.length; i++) for (let j = i + 1; j < sources.length; j++) {
      const a = sources[i], b = sources[j];
      if (a.asset !== b.asset) continue;
      const s = Math.max(a.from, b.from), e = Math.min(a.to, b.to);
      if (e - s < rules.minOverlap) continue;
      const map = speech?.get?.(a.asset);
      const spoken = map ? [...(map.person ?? []), ...(map.assistant ?? [])].reduce((n, v) => n + Math.max(0, Math.min(e, v.to) - Math.max(s, v.from)), 0) : e - s;
      if (spoken < rules.minOverlap) continue;
      const at = Math.min(a.at + (s - a.from), b.at + (s - b.from));
      findings.push(finding("fail", `${r2(spoken)} s of "${a.asset}" (take ${r2(s)}-${r2(e)} s) is heard twice: ${a.clip} (${a.kind}) and ${b.clip} (${b.kind}); mute one`,
        { at, clip: b.clip, scene: sceneAt(plan, at), code: "heard-twice", data: { asset: a.asset, take: [r2(s), r2(e)], clips: [a.clip, b.clip] } }));
    }
    return { findings, meta: { sources: sources.length, speechMaps: speech?.size ?? 0 } };
  },
};
