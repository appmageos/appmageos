// Last word on screen (preview 2026-12-10): a caption's last word must stay readable for at least
// `minHold` s after it is heard, judged from what is drawn (each caption layer's own timing and its karaoke word
// times), not from the text. A caption ends at its layer's end, or earlier where the next caption replaces it.
import { finding, r2, sceneAt } from "../common.js";

export const LASTWORD_RULES = Object.freeze({ minHold: 0.3 });

/** The drawn caption layers in order: [{clipId, at, end, words (timeline), text}]. */
export function drawnCaptions(plan) {
  return (plan.layers ?? []).filter(l => l.type === "overlay" && (l.trackId === "captions" || /^caption-\d+$/.test(l.clipId ?? "")) && l.params?.text)
    .sort((a, b) => a.at - b.at)
    .map(l => ({ clipId: l.clipId, at: l.at, end: l.at + l.duration, text: l.params.text, words: (l.params.words ?? []).map(w => ({ w: w.w, s: l.at + w.s, e: l.at + w.e })) }));
}

export const lastword = {
  id: "lastword",
  title: "Each caption's last word stays on screen",
  run({ plan, options }) {
    const rules = { ...LASTWORD_RULES, ...(options?.lastword ?? {}) };
    const caps = drawnCaptions(plan);
    if (!caps.length) return { skipped: "no captions are drawn" };
    const findings = [];
    let checked = 0;
    caps.forEach((c, i) => {
      const last = c.words.at(-1);
      if (!last) return; // no word timing: nothing heard to hold for
      checked++;
      const next = caps.slice(i + 1).find(n => n.at < c.end);
      const shownUntil = Math.min(c.end, next ? next.at : Infinity);
      const hold = shownUntil - last.e;
      if (hold < rules.minHold - 1e-6) {
        const word = String(last.w).replace(/[^\p{L}\p{N}'-]+$/u, "");
        findings.push(finding("fail", `"${word}" (last word of "${String(c.text).slice(0, 50)}") is on screen ${r2(Math.max(0, hold))} s after it is heard${next && next.at < c.end ? " (the next caption replaces it)" : ""}; it needs ${rules.minHold} s`,
          { at: last.e, until: shownUntil, clip: c.clipId, scene: sceneAt(plan, c.at) }));
      }
    });
    return { findings, meta: { captions: checked, minHold: rules.minHold } };
  },
};
