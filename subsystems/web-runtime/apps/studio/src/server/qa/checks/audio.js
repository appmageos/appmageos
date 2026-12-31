// Check 9, audio:
//   own music   where a shown take's sound carries music (the Assistant playing a song: sound that runs on without a
//               breath, qa/speech.js) and that sound is heard, the clip is marked `music: true`, so the bed is silent
//               there (AudioDesign.ownMusicSpans); two musics never mix
//   clipping    the master mix has no clipped samples and its true peak is at or under the ceiling
//   loudness    integrated loudness within ±1 LU of the target (the exporter's, -14 LUFS by default)
//   dialogue    every voice part (narration lines, the person and the Assistant in a take: render/DialogueLevel.js)
//               measured in the mix sits within ±2 LU of the voices' median, so no voice is louder than another
//               (review 2026-12-11: the Assistant's reply 4.6 LU under the narrator)
import { coverage, finding, r2, sceneAt, takeLayers, union } from "../common.js";
import { ownMusicSpans } from "../../render/AudioDesign.js";
import { dialogueSpans } from "../../render/DialogueLevel.js";
import { measureSound, spanLoudness } from "../media.js";

export const AUDIO_RULES = Object.freeze({ target: -14, tolerance: 1, truePeak: -1, badPeak: 1, clipPeak: -0.1, minOverlap: 0.5,
  dialogueTolerance: 2, dialogueMinSeconds: 1.5, dialogueMaxSpans: 200 });

/**
 * Voice parts whose level in the mix can be judged alone: at least `min` s long and overlapping no other voice part.
 * [{start, end, clip}] in timeline seconds.
 */
export function judgedDialogue(plan, { min = AUDIO_RULES.dialogueMinSeconds, max = AUDIO_RULES.dialogueMaxSpans } = {}) {
  const spans = dialogueSpans(plan);
  const alone = spans.filter(s => s.end - s.start >= min && !spans.some(o => o !== s && o.start < s.end && o.end > s.start));
  if (alone.length <= max) return alone;
  const step = alone.length / max; // spread over the film, not its first minutes
  return Array.from({ length: max }, (_, i) => alone[Math.floor(i * step)]);
}

/** Findings for measured voice parts ([{start, end, clip, lufs}]): each within ±tolerance LU of their median. */
export function dialogueFindings(measured, plan, { tolerance = AUDIO_RULES.dialogueTolerance } = {}) {
  const ok = measured.filter(m => Number.isFinite(m.lufs));
  if (ok.length < 2) return { findings: [], median: ok[0]?.lufs ?? null, spread: 0 };
  const sorted = ok.map(m => m.lufs).sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const findings = ok.filter(m => Math.abs(m.lufs - median) > tolerance).map(m => finding("fail",
    `a voice (${m.clip}) is ${m.lufs > median ? "louder" : "quieter"} than the others: ${r2(m.lufs)} LUFS against their median ${r2(median)} (±${tolerance} LU)`,
    { at: m.start, until: m.end, clip: m.clip, scene: sceneAt(plan, m.start) }));
  return { findings, median: r2(median), spread: r2(sorted.at(-1) - sorted[0]) };
}

/** Timeline spans where a take's own sound plays music and is heard (the picture clip's sound, or a voice twin). */
export function takeMusicSpans(plan, state, speech) {
  const takes = new Map(takeLayers(plan, state).map(tl => [tl.layer.media, tl.asset]));
  const heard = [
    ...takeLayers(plan, state).filter(tl => (tl.layer.volume ?? 1) > 0 && tl.layer.hasAudio).map(tl => ({ media: tl.layer.media, from: tl.from, to: tl.to, at: tl.at, clip: tl.layer.clipId })),
    ...(plan.audio ?? []).filter(a => a.media && takes.has(a.media) && (a.volume ?? 1) > 0).map(a => ({ media: a.media, from: a.in ?? 0, to: (a.in ?? 0) + a.duration, at: a.at, clip: a.clipId })),
  ];
  const spans = [];
  for (const h of heard) {
    const map = speech?.get?.(takes.get(h.media)?.id);
    for (const m of map?.music ?? []) {
      const s = Math.max(h.from, m.from), e = Math.min(h.to, m.to);
      if (e - s > 0) spans.push({ start: h.at + s - h.from, end: h.at + e - h.from, clip: h.clip });
    }
  }
  return spans;
}

export const audio = {
  id: "audio",
  title: "Sound: no music under music, no clipping, loudness on target, voices at one level",
  async run({ plan, state, speech, media, run, signal, options }) {
    const rules = { ...AUDIO_RULES, ...(options?.audio ?? {}) };
    const findings = [];
    const meta = {};
    const bed = (plan.audio ?? []).find(a => a.role === "music");
    if (speech?.size && bed) {
      const quiet = ownMusicSpans(plan).map(s => ({ from: s.start, to: s.end }));
      const spans = takeMusicSpans(plan, state, speech);
      meta.takeMusic = spans.length;
      for (const s of union(spans.map(x => ({ from: x.start, to: x.end })), 0.5)) {
        const underBed = coverage(s, [{ from: bed.at, to: bed.at + bed.duration }]).covered;
        if (underBed < rules.minOverlap) continue;
        const { gaps } = coverage(s, quiet);
        const loud = gaps.reduce((n, g) => n + Math.min(g.to, bed.at + bed.duration) - Math.max(g.from, bed.at), 0);
        if (loud >= rules.minOverlap) {
          const clip = spans.find(x => x.start < s.to && x.end > s.from)?.clip ?? null;
          findings.push(finding("fail", `the music bed plays under the take's own music for ${r2(loud)} s (${clip}); mark the clip "music": true`, { at: s.from, until: s.to, clip, scene: sceneAt(plan, s.from) }));
        }
      }
    } else if (!speech?.size) meta.takeMusic = "not measured (no speech map)";
    const mix = media?.render ?? media?.mix;
    if (mix && run) {
      const m = await measureSound(mix, { run, signal });
      meta.mix = mix ? (media?.render ? "render" : "preview mix") : null;
      if (!m) findings.push(finding("warn", "could not measure the mix"));
      else {
        Object.assign(meta, { integrated: m.integrated, truePeak: m.truePeak, peak: m.peak, clipped: m.clipped, target: rules.target });
        if (m.integrated === null) findings.push(finding("fail", "the mix is silent"));
        else if (Math.abs(m.integrated - rules.target) > rules.tolerance) findings.push(finding("fail", `loudness ${m.integrated} LUFS, target ${rules.target} ±${rules.tolerance} LU`));
        if (m.truePeak !== null && m.truePeak > rules.truePeak) findings.push(finding("fail", `true peak ${m.truePeak} dBTP is over ${rules.truePeak} dBTP`, { code: m.truePeak > rules.badPeak ? "clipping-badly" : "true-peak" }));
        if (m.clipped) findings.push(finding("fail", `${m.clipped} clipped samples in the mix`, { code: "clipping" }));
        else if (m.peak !== null && m.peak >= rules.clipPeak) findings.push(finding("fail", `the mix reaches full scale (sample peak ${m.peak} dBFS): clipping`, { code: "clipping" }));
      }
      // the voices at one level, as heard in the mix
      const spans = judgedDialogue(plan, { min: rules.dialogueMinSeconds, max: rules.dialogueMaxSpans });
      const measured = [];
      for (const sp of spans) measured.push({ ...sp, lufs: await spanLoudness(mix, sp.start, sp.end - sp.start, { run, signal }) });
      const d = dialogueFindings(measured, plan, { tolerance: rules.dialogueTolerance });
      findings.push(...d.findings);
      meta.dialogue = { parts: measured.length, median: d.median, spread: d.spread, tolerance: rules.dialogueTolerance };
    } else meta.mix = null;
    if (!bed && !mix) return { skipped: "no music bed and no mix to measure" };
    return { findings, meta };
  },
};
