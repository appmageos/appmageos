// Spoken replies are captioned (review 2026-12-10: the Assistant's replies never were, while the person's lines,
// narration and Spark were). Every reply the cut lets you hear -- the take's sound plays over it -- must have captions
// drawn over most of it. A reply is a `reply` mark the take recorded (its text and heard times), else the Assistant's
// speech after an ask (qa/speech.js). A reply that is heard and not captioned is a failure; the fix is to record the
// reply's text (a `reply` mark: os-cfg studio capture mark --kind reply) and index the take again. In a take recorded
// before reply marks (none at all), an uncaptioned reply is a warning: there is no text to caption it from.
import { coverage, finding, r2, sceneAt, union } from "../common.js";
import { asksAndReplies } from "../speech.js";
import { heardTakeSources } from "./duplicates.js";
import { drawnCaptions } from "./lastword.js";
import { REPLY_RULES } from "./replies.js";

export const REPLY_CAPTION_RULES = Object.freeze({ minHeard: 0.9, captioned: 0.6 });

/** The take's replies in take seconds: recorded reply marks with heard times first, else those found by sound. */
export function takeReplies(map, take, duration = Infinity) {
  const marked = (take?.markList ?? []).filter(m => m.kind === "reply" && m.data?.text && Number.isFinite(m.data.heardAt))
    .map(m => ({ from: m.data.heardAt, to: m.data.heardUntil ?? m.data.heardAt + 1, text: m.data.text, recorded: true }));
  const found = map ? asksAndReplies(map, { takeEnd: duration }).filter(x => x.reply).map(x => ({ ...x.reply, ask: x.ask.text ?? null })) : [];
  // a sound-found reply that a marked one overlaps is the same reply
  return [...marked, ...found.filter(f => !marked.some(m => m.from < f.to && f.from < m.to))];
}

export const replycaptions = {
  id: "replycaptions",
  title: "Spoken replies are captioned",
  run({ plan, state, speech, options }) {
    const rules = { ...REPLY_CAPTION_RULES, ...(options?.replycaptions ?? {}) };
    if (state?.presentation?.captions?.from === "none") return { skipped: "the document has no captions" };
    const takes = new Map((state?.assets?.assets ?? []).filter(a => a.facts?.take).map(a => [a.id, a]));
    const sources = heardTakeSources(plan, state).filter(s => takes.has(s.asset));
    if (!sources.length) return { skipped: "no take's sound is heard" };
    const drawn = union(drawnCaptions(plan).map(c => ({ from: c.at, to: c.end })), 0.3);
    const findings = [];
    let checked = 0;
    const seen = new Set();
    for (const src of sources) {
      const asset = takes.get(src.asset);
      // a take recorded before reply marks existed has no text to caption from: a warning until it is retaken
      const marksReplies = (asset.facts.take.markList ?? []).some(m => m.kind === "reply");
      for (const reply of takeReplies(speech?.get(src.asset), asset.facts.take, asset.facts.duration ?? Infinity)) {
        const s = Math.max(reply.from, src.from), e = Math.min(reply.to, src.to);
        if (e - s < (reply.recorded ? 0.3 : Math.max(rules.minHeard, REPLY_RULES.minHeard))) continue; // not heard here, or a chime
        const span = { from: src.at + s - src.from, to: src.at + e - src.from };
        const key = `${src.asset}@${r2(reply.from)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        checked++;
        const shown = coverage(span, drawn).covered / Math.max(0.01, span.to - span.from);
        if (shown >= rules.captioned) continue;
        const what = reply.text ? `"${String(reply.text).slice(0, 60)}"` : reply.ask ? `the reply to "${String(reply.ask).slice(0, 60)}"` : "a reply";
        findings.push(finding(reply.recorded || marksReplies ? "fail" : "warn", `the Assistant's spoken reply ${what} is heard for ${r2(span.to - span.from)} s but ${shown > 0 ? `only ${Math.round(shown * 100)}% of it is` : "not"} captioned${reply.recorded ? "" : " (record its text: a reply mark, os-cfg studio capture mark --kind reply, then os-cfg studio capture index)"}`,
          { at: span.from, until: span.to, clip: src.clip, scene: sceneAt(plan, span.from), data: { asset: src.asset, reply: { from: r2(reply.from), to: r2(reply.to) }, recorded: Boolean(reply.recorded), captioned: r2(shown) } }));
      }
    }
    return { findings, meta: { replies: checked } };
  },
};
