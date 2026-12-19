// Check 3, reply containment: when the timeline shows the person asking, the Assistant's whole reply to it is shown
// too, and a clip that shows part of a reply shows all of it. A reply is the take's recorded reply event, else the
// Assistant's speech between the ask and the next ask (qa/speech.js). The shown part of a take is the union of the
// source ranges of every clip that plays it, so an ask clip followed by a result clip counts as one view.
import { coverage, finding, r2, sceneAt, takeLayers, toTimeline, union } from "../common.js";
import { asksAndReplies } from "../speech.js";
import { heardTakeSources } from "./duplicates.js";

// minHeard: a reply found only by sound (no recorded reply event) shorter than this is not taken for speech: a
// 0.6 s chime 5 s after "Play some focus music." failed the s04b take (coordinator review 2026-12-10). It is a warning.
export const REPLY_RULES = Object.freeze({ tolerance: 0.25, askShown: 0.6, minHeard: 0.9 });

export const replies = {
  id: "replies",
  title: "Replies are shown whole",
  // trims: [{clip, kind: "repeat", reason}] -- a declared, intentional trim of a repeated answer (the Assistant said
  // its answer twice in the take). The cut reply then passes, logged as a warning with the reason, if what is heard
  // of it ends at a sentence end (outside the take's speech); undeclared, or ending mid-sentence, it fails.
  run({ plan, state, speech, trims }) {
    if (!speech || !speech.size) return { skipped: "no speech map for the takes (measure the takes' sound first)" };
    const findings = [];
    const byAsset = new Map();
    for (const tl of takeLayers(plan, state)) if (tl.asset && tl.take) (byAsset.get(tl.asset.id) ?? byAsset.set(tl.asset.id, []).get(tl.asset.id)).push(tl);
    let checked = 0, missing = 0;
    for (const [assetId, tls] of byAsset) {
      const map = speech.get(assetId);
      if (!map) { missing++; continue; }
      const shown = union(tls.map(t => ({ from: t.from, to: t.to })), 0.05);
      const at = v => { const tl = tls.find(t => v >= t.from - 0.05 && v <= t.to + 0.05) ?? tls.reduce((b, t) => (Math.abs(t.from - v) < Math.abs(b.from - v) ? t : b)); return { at: toTimeline(tl, Math.min(Math.max(v, tl.from), tl.to)), clip: tl.layer.clipId }; };
      for (const { ask, reply } of asksAndReplies(map, { takeEnd: tls[0].asset.facts?.duration ?? Infinity })) {
        const askCov = coverage(ask, shown).covered / Math.max(0.01, ask.to - ask.from);
        if (!reply) continue;
        const rc = coverage(reply, shown);
        const replyCov = rc.covered / Math.max(0.01, reply.to - reply.from);
        if (askCov < REPLY_RULES.askShown && rc.covered <= 0) continue; // neither shown: not part of this cut
        checked++;
        const where = at(reply.from);
        const label = `"${String(ask.text ?? "").slice(0, 60)}"`;
        const short = !reply.recorded && reply.to - reply.from < REPLY_RULES.minHeard;
        if (askCov >= REPLY_RULES.askShown && rc.covered <= 0 && short) {
          findings.push(finding("warn", `after ${label} only a ${r2(reply.to - reply.from)} s sound is heard (take ${r2(reply.from)}-${r2(reply.to)} s), not shown: a chime rather than a reply? Record reply events to be sure`, { ...at(ask.to), scene: sceneAt(plan, at(ask.to).at), data: { asset: assetId, ask, reply } }));
          continue;
        }
        if (askCov >= REPLY_RULES.askShown && rc.covered <= 0) {
          findings.push(finding("fail", `the reply to ${label} is never shown (take ${r2(reply.from)}-${r2(reply.to)} s)`, { ...at(ask.to), scene: sceneAt(plan, at(ask.to).at), data: { asset: assetId, ask, reply } }));
          continue;
        }
        const lost = rc.gaps.filter(g => g.to - g.from > REPLY_RULES.tolerance);
        if (!lost.length) continue;
        const end = lost.find(g => g.to >= reply.to - 1e-6), start = lost.find(g => g.from <= reply.from + 1e-6);
        const parts = [
          ...(start ? [`its first ${r2(start.to - start.from)} s are cut`] : []),
          ...(end ? [`its last ${r2(end.to - end.from)} s are cut (the clip ends at take ${r2(end.from)} s, the reply at ${r2(reply.to)} s)`] : []),
          ...lost.filter(g => g !== start && g !== end).map(g => `${r2(g.to - g.from)} s are cut out at take ${r2(g.from)} s`),
        ];
        const endClip = end ? at(end.from).clip : null;
        const trim = end && !start && lost.length === 1 ? (trims ?? []).find(x => x.clip === endClip && x.kind === "repeat") : null;
        if (trim) {
          // what is heard of the reply: its take's sound sources (a voice twin, a clip with its sound), else the picture
          const heard = heardTakeSources(plan, state).filter(h => h.asset === assetId).map(h => ({ from: h.from, to: h.to }));
          const kept = union(heard.length ? heard : shown, 0.05).find(iv => iv.from <= reply.from + REPLY_RULES.tolerance && iv.to > reply.from);
          const heardEnd = kept ? Math.min(kept.to, reply.to) : end.from;
          const talk = [...(map.assistant ?? []), ...(map.person ?? [])];
          const midSentence = talk.some(v => heardEnd > v.from + 0.05 && heardEnd < v.to - 0.05);
          if (!midSentence) {
            findings.push(finding("warn", `the reply to ${label} is cut on purpose at take ${r2(heardEnd)} s, at a sentence end (declared trim, ${trim.kind}): ${String(trim.reason ?? "no reason given").slice(0, 240)}`,
              { at: at(heardEnd).at, clip: endClip, scene: sceneAt(plan, where.at), data: { asset: assetId, ask, reply, trim, heardEnd } }));
            continue;
          }
          parts.push(`the declared trim cuts mid-sentence at take ${r2(heardEnd)} s`);
        }
        findings.push(finding("fail", `the reply to ${label}: ${parts.join("; ")} (${Math.round(replyCov * 100)}% shown)`,
          { at: where.at, clip: (end ? at(end.from) : where).clip, scene: sceneAt(plan, where.at), data: { asset: assetId, ask, reply, lost, recorded: reply.recorded } }));
      }
    }
    return { findings, meta: { replies: checked, takesWithoutSpeech: missing } };
  },
};
