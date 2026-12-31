// Check 2, narration completeness: every line marked as narration plays a voiced audio asset of plausible length.
// A narration clip whose asset has no sound, no measured length, a length that cannot hold its words, or a failed
// speech verification fails; so does a line the caller expects (the script's narration lines) that is not voiced or
// not on the timeline (an unvoiced draft silently drops them).
import { assetIndex, finding, sceneAt } from "../common.js";

export const NARRATION_RULES = Object.freeze({ minWordsPerSecond: 1.2, maxWordsPerSecond: 4.6, minSeconds: 0.35 });

const words = text => String(text ?? "").trim().split(/\s+/).filter(Boolean).length;

export const narration = {
  id: "narration",
  title: "Narration is voiced",
  run({ plan, state, expected }) {
    const { byId, byMedia } = assetIndex(state);
    const findings = [];
    const placed = new Set();
    const voClips = (plan.audio ?? []).filter(a => a.role === "narration");
    for (const a of voClips) {
      const asset = byMedia.get(a.media);
      if (!asset) { findings.push(finding("fail", `narration clip plays a file no asset owns (${a.media})`, { at: a.at, clip: a.clipId, scene: sceneAt(plan, a.at) })); continue; }
      placed.add(asset.id);
      if (asset.kind === "video") continue; // a take's own sound used as a voice line: the caption audit checks it
      const f = asset.facts ?? {};
      const where = { at: a.at, until: a.at + a.duration, clip: a.clipId, scene: sceneAt(plan, a.at) };
      if (f.hasAudio === false || !(f.duration > NARRATION_RULES.minSeconds)) { findings.push(finding("fail", `narration "${asset.id}" has no voiced audio (duration ${f.duration ?? "unknown"} s)`, { ...where, code: "voice-silent" })); continue; }
      const n = words(f.text);
      if (!n) { findings.push(finding("warn", `narration "${asset.id}" records no text, so its length cannot be checked`, where)); continue; }
      const rate = n / f.duration;
      if (rate > NARRATION_RULES.maxWordsPerSecond) findings.push(finding("fail", `narration "${asset.id}" is too short for its ${n} words (${f.duration} s, ${rate.toFixed(1)} words/s): voice cut or missing`, where));
      else if (rate < NARRATION_RULES.minWordsPerSecond) findings.push(finding("fail", `narration "${asset.id}" is too long for its ${n} words (${f.duration} s, ${rate.toFixed(1)} words/s): silence or a wrong file`, where));
      if (f.verified && f.verified.ok === false) findings.push(finding("fail", `narration "${asset.id}" did not verify against its script (missing: ${(f.verified.missing ?? []).join(" ") || "?"})`, where));
      // the voice ends before the clip is cut: a clip shorter than its speech loses the last words
      const spoken = Array.isArray(f.words) && f.words.length ? f.words.at(-1).e : f.duration;
      if (a.duration + (a.in ?? 0) < spoken - 0.1) findings.push(finding("fail", `narration "${asset.id}" is cut ${(spoken - a.duration - (a.in ?? 0)).toFixed(2)} s before its last word`, { ...where, code: "voice-cut" }));
    }
    for (const line of expected?.narration ?? []) {
      const asset = byId.get(line.asset ?? line.id);
      if (!asset) findings.push(finding("fail", `narration line "${line.id}" is not voiced${line.text ? `: "${String(line.text).slice(0, 70)}"` : ""}`, { scene: line.scene ?? null }));
      else if (!placed.has(asset.id) && line.placed !== false) findings.push(finding("fail", `narration line "${line.id}" is voiced but not on the timeline`, { scene: line.scene ?? null }));
    }
    return { findings, meta: { clips: voClips.length, expected: expected?.narration?.length ?? null } };
  },
};
