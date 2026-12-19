// Bed presence (preview 2026-12-10): the music bed plays everywhere except where a take's own music is heard.
// Every stretch where the bed is silent -- outside the bed clip, under a clip marked `music: true`, or in a scene
// that turns the bed off -- must carry music of its own. That is measured on the mix (render, else the preview's
// mix): music runs on without breaths, speech dips between words (media.continuity). Long speech taken for music
// (a reply marked `music: true`, so the bed went quiet over talk) fails; with no mix, the take's speech map decides.
import { coverage, finding, r2, sceneAt, union } from "../common.js";
import { ownMusicSpans, sceneMusic } from "../../render/AudioDesign.js";
import { continuity } from "../media.js";
import { takeMusicSpans } from "./audio.js";

export const BED_RULES = Object.freeze({ minSeconds: 1.5, sceneOffDb: -40, chunk: 10, minMusicShare: 0.5 });

/** Timeline stretches where the bed is silent: [{from, to, why}]. */
export function bedSilences(plan, rules = BED_RULES) {
  const beds = (plan.audio ?? []).filter(a => a.role === "music" && (a.volume ?? 1) > 0);
  const playing = union(beds.map(b => ({ from: b.at, to: b.loop ? plan.duration : b.at + b.duration })));
  const out = coverage({ from: 0, to: plan.duration }, playing).gaps.map(g => ({ ...g, why: "no bed clip" }));
  for (const s of ownMusicSpans(plan)) out.push({ from: s.start, to: s.end, why: "a clip marked music" });
  // Music regions (engine/Regions.js; per-scene music arrives as one): a region that turns the bed down is checked
  // like a scene that did (it must carry music of its own); one that turns music off is deliberate, not a finding.
  if (plan.regions) {
    for (const r of plan.regions) if (r.kind === "music" && !r.off && r.set?.level !== undefined && r.set.level <= rules.sceneOffDb)
      out.push({ from: r.start, to: r.end, why: r.id.startsWith("scene-music-") ? `scene ${r.id.slice(12)} turns the bed off` : `region ${r.id} turns the bed down` });
  } else for (const s of sceneMusic(plan)) if (s.db !== undefined && s.db <= rules.sceneOffDb) out.push({ from: s.start, to: s.end, why: `scene ${s.scene} turns the bed off` });
  return out.filter(s => s.to - s.from >= rules.minSeconds);
}

export const bed = {
  id: "bed",
  title: "The music bed plays unless the take has music",
  async run({ plan, state, speech, media, run, signal, options }) {
    const rules = { ...BED_RULES, ...(options?.bed ?? {}) };
    if (!(plan.audio ?? []).some(a => a.role === "music")) return { findings: [finding("fail", "the document has no music bed: the bed must play wherever a take has no music of its own")], meta: {} };
    const silences = bedSilences(plan, rules);
    const mix = media?.render ?? media?.mix;
    const findings = [];
    const measured = [];
    for (const s of silences) {
      let kinds = [];
      if (mix && run) {
        for (let t = s.from; t < s.to - 0.5; t += rules.chunk) {
          const c = await continuity(mix, t, Math.min(rules.chunk, s.to - t), { run, signal });
          if (c) kinds.push({ ...c, seconds: Math.min(rules.chunk, s.to - t) });
        }
      }
      const where = { at: s.from, until: s.to, scene: sceneAt(plan, s.from) };
      if (kinds.length) {
        const total = kinds.reduce((n, k) => n + k.seconds, 0);
        const music = kinds.filter(k => k.kind === "music").reduce((n, k) => n + k.seconds, 0);
        const speechy = kinds.filter(k => k.kind === "speech" || k.kind === "silence").reduce((n, k) => n + k.seconds, 0);
        measured.push({ from: r2(s.from), to: r2(s.to), why: s.why, music: r2(music / total), kinds: kinds.map(k => k.kind) });
        if (music / total >= rules.minMusicShare) continue;
        const sev = speechy / total >= rules.minMusicShare ? "fail" : "warn";
        findings.push(finding(sev, `the bed is silent for ${r2(s.to - s.from)} s (${s.why}) but no music is heard there (${kinds.map(k => k.kind).join(", ")}): speech taken for music? Let the bed play`, where));
      } else if (speech?.size) {
        const music = union(takeMusicSpans(plan, state, speech).map(x => ({ from: x.start, to: x.end })));
        const share = coverage(s, music).covered / (s.to - s.from);
        if (share < rules.minMusicShare) findings.push(finding("fail", `the bed is silent for ${r2(s.to - s.from)} s (${s.why}) where no take plays music (${Math.round(share * 100)}% music)`, where));
      } else findings.push(finding("warn", `the bed is silent for ${r2(s.to - s.from)} s (${s.why}); not measured (no mix, no speech map)`, where));
    }
    return { findings, meta: { silences: silences.length, measured, mix: mix ? (media?.render ? "render" : "preview mix") : null } };
  },
};
