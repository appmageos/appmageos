// Caption styles (presentation.captions.style): word-timed cues re-cut for one look and one frame shape.
//
// The compiler first makes plain cues from the narration (or the takes' spoken lines): text plus word
// timings when the voice has them. A style then re-cuts those words into cues that read well on a phone:
//   - a cue holds at most the style's characters for this frame shape (a vertical frame is narrower) and,
//     for the bold social style, at most three words;
//   - cues break at sentence ends, at long pauses in the speech, and at commas once a cue is mostly full,
//     and never leave a single word dangling on its own;
//   - each cue appears a moment before its first word (the eye needs it there before the ear), stays at
//     least the style's minimum time, and a short gap to the next cue is closed so captions do not flicker;
//   - words without timings (a transcript, a typed line) are spread over the cue by their length, with a
//     little extra time after commas and sentence ends.
// Pure and deterministic: the same cues and frame give the same result.

const r3 = v => Math.round(v * 1000) / 1000;

/** Per style: the template, cue length per frame shape, word limit and timing. */
export const CAPTION_STYLES = Object.freeze({
  clean: { template: "caption-clean", description: "Clean lower third: two balanced lines of white text on a soft dark band, sentence by sentence.",
    chars: { wide: 84, vertical: 52 }, maxWords: 16, minDuration: 1.0, lead: 0.12, hold: 0.3, closeGap: 0.4 },
  karaoke: { template: "caption-karaoke", description: "Karaoke: the spoken word lights up in the brand colour as it is said, two lines at a time.",
    chars: { wide: 64, vertical: 40 }, maxWords: 12, minDuration: 0.9, lead: 0.1, hold: 0.25, closeGap: 0.4 },
  bold: { template: "caption-bold", description: "Bold social: one to three big words at a time, each popping in as it is spoken; for vertical social cuts.",
    chars: { wide: 22, vertical: 16 }, maxWords: 3, minDuration: 0.45, lead: 0.04, hold: 0.12, closeGap: 0.3 },
  minimal: { template: "caption-minimal", description: "Minimal: one quiet line, no band; for calm explainers where the picture carries the story.",
    chars: { wide: 54, vertical: 34 }, maxWords: 10, minDuration: 0.9, lead: 0.1, hold: 0.25, closeGap: 0.4 },
});

export const CAPTION_STYLE_IDS = Object.freeze(Object.keys(CAPTION_STYLES));

/**
 * A cue's last word stays on screen at least this long after it is heard to end, before the cue starts to fade
 * (CAPTION_FADE_OUT, the templates' fade). Cues once ended right at the last word's end when the next cue's lead
 * cut the hold, and the fade began while the word was still being said: the last word was lost (preview
 * 2026-12-10). The next cue then starts a little later instead (its first word lights at once).
 */
export const LAST_WORD_VISIBLE = 0.3;
export const CAPTION_FADE_OUT = 0.16;

/** A pause longer than this between two words always starts a new cue. */
export const PAUSE_BREAK = 0.55;
/** An overflowing cue breaks at its last clause end (comma, semicolon…) when that is at least this full. */
export const CLAUSE_BACKTRACK = 0.35;
/** Reading speed past which a cue is flagged as too fast to read (characters per second). */
export const MAX_READING_CPS = 20;

const shapeOf = ({ width, height }) => (height > width * 1.1 ? "vertical" : "wide");
const sentenceEnd = w => /[.!?…]["')\]]*$/.test(w);
const clauseEnd = w => /[,;:—–]["')\]]*$/.test(w);

/**
 * Words of a cue on the timeline (absolute seconds). Cue words are relative to the cue start; a cue without
 * words gets estimated timings spread over its span by word length, with pauses after punctuation.
 */
export function cueWords(cue) {
  if (Array.isArray(cue.words) && cue.words.length) return cue.words.map(w => ({ w: w.w, s: r3(cue.start + w.s), e: r3(cue.start + w.e), ...(w.joined ? { joined: true } : {}) }));
  const words = String(cue.text ?? "").trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const weight = w => w.length + 1 + (sentenceEnd(w) ? 3 : clauseEnd(w) ? 1.5 : 0);
  const total = words.reduce((n, w) => n + weight(w), 0);
  const span = Math.max(0.01, cue.end - cue.start);
  const out = [];
  let acc = 0;
  for (const w of words) {
    const s = cue.start + span * acc / total;
    const pause = sentenceEnd(w) ? 3 : clauseEnd(w) ? 1.5 : 0;
    acc += weight(w);
    out.push({ w, s: r3(s), e: r3(cue.start + span * (acc - pause) / total) });
  }
  return out;
}

/**
 * Re-cut cues for a style and frame. Returns new cues `{start, end, text, words}` (words relative to the cue
 * start, inside [0, end-start]) in time order, never overlapping.
 */
export function styleCues(cues, styleId, frame, { oneLine = [] } = {}) {
  const style = CAPTION_STYLES[styleId];
  if (!style) throw new Error(`unknown caption style '${styleId}' (styles: ${CAPTION_STYLE_IDS.join(", ")})`);
  const full = style.chars[shapeOf(frame)];
  // While a drawing fills the frame (`oneLine`: [from, to] windows), a two-line style keeps to one line, so the
  // caption never wraps up into the drawing (review 2026-12-10).
  const narrow = s => oneLine.some(([a, b]) => s >= a - 0.5 && s < b);
  let limit = full;
  // Groups of words: one per source cue run; a new source cue whose words start after a pause also breaks.
  const all = [];
  for (const cue of [...cues].sort((a, b) => a.start - b.start)) all.push(...cueWords(cue));
  all.sort((a, b) => a.s - b.s);

  const groups = [];
  let cur = [];
  const len = ws => ws.reduce((n, w) => n + w.w.length, 0) + Math.max(0, ws.length - 1);
  const flush = () => { if (cur.length) groups.push(cur); cur = []; };
  for (let i = 0; i < all.length; i++) {
    const w = all[i];
    limit = narrow(cur[0]?.s ?? w.s) || narrow(w.s) ? Math.floor(full / (style.maxWords > 3 ? 2 : 1)) : full;
    if (cur.length) {
      const prev = cur[cur.length - 1];
      const tooLong = len([...cur, w]) > limit || cur.length >= style.maxWords;
      const pause = w.s - prev.e > PAUSE_BREAK;
      const clause = clauseEnd(prev.w) && len(cur) >= limit * 0.6;
      // a wake phrase joined to its request ("Hey AppMage. Switch to dark mode.") stays on one cue across its pause
      if (!prev.joined && (sentenceEnd(prev.w) || pause || clause)) flush();
      else if (tooLong) {
        // Break at the cue's last clause end when it has one past a third of the line: "…keystroke, | so the
        // viewer sees where the action is," reads, "…where the action | is, without…" does not. Otherwise
        // break before the word that would overflow, moving a lone trailing short word (a, the, to…) with it.
        const clauseAt = cur.findLastIndex((x, k) => k < cur.length - 1 && clauseEnd(x.w) && len(cur.slice(0, k + 1)) >= limit * CLAUSE_BACKTRACK);
        const last = cur[cur.length - 1];
        if (clauseAt >= 0) {
          const rest = cur.slice(clauseAt + 1);
          cur = cur.slice(0, clauseAt + 1); flush(); cur = rest;
          if (len([...cur, w]) > limit || cur.length >= style.maxWords) flush();
        }
        else if (cur.length > 2 && last.w.length <= 3 && !clauseEnd(cur[cur.length - 2].w)) { cur.pop(); flush(); cur.push(last); }
        else flush();
      }
    }
    cur.push(w);
    // No orphan: when the sentence would end with one word on its own, keep it in this cue if it almost fits.
    const next = all[i + 1];
    if (next && sentenceEnd(next.w) && !sentenceEnd(w.w) && next.s - w.e <= PAUSE_BREAK
      && len([...cur, next]) > limit && len([...cur, next]) <= limit + 8 && cur.length < style.maxWords) {
      cur.push(next); i++;
    }
  }
  flush();
  rebalanceOrphans(groups, style, len);

  // Timing: lead in, hold after the last word, minimum time, close short gaps, never overlap.
  const keep = w => w.e + Math.max(style.hold, LAST_WORD_VISIBLE) + CAPTION_FADE_OUT; // the last word read before the fade
  const out = groups.map(ws => ({ start: Math.max(0, ws[0].s - style.lead), end: keep(ws[ws.length - 1]), ws }));
  for (let i = 0; i < out.length; i++) {
    const c = out[i], next = out[i + 1];
    if (i > 0) c.start = Math.max(c.start, out[i - 1].end);
    if (c.end - c.start < style.minDuration) c.end = c.start + style.minDuration;
    if (next) {
      const nextStart = Math.max(0, next.ws[0].s - style.lead);
      // the next cue's lead never cuts the last word's hold: the next cue waits (its start is clamped above)
      if (c.end > nextStart) c.end = Math.max(nextStart, keep(c.ws[c.ws.length - 1]));
      if (nextStart - c.end < style.closeGap) c.end = Math.max(c.end, nextStart);
    }
  }
  return out.map(c => {
    const start = r3(c.start), end = r3(Math.max(c.end, c.start + 0.1));
    return {
      start, end, text: c.ws.map(w => w.w).join(" "),
      words: c.ws.map(w => ({ w: w.w, s: r3(Math.max(0, w.s - start)), e: r3(Math.min(end - start, Math.max(w.e, w.s + 0.05) - start)) })),
    };
  });
}

/**
 * A sentence's last word left alone in its own cue ("…on a real AppMageOS" then "laptop.", seen live in
 * a reel when the word limit stopped the no-orphan rule) is re-split with the cue before it into two cues
 * of similar length. Not for the bold style, whose one-to-three word cues are meant to be short.
 */
function rebalanceOrphans(groups, style, len) {
  if (style.maxWords <= 3) return;
  for (let i = 1; i < groups.length; i++) {
    const prev = groups[i - 1], cur = groups[i];
    if (cur.length !== 1 || prev.length < 3) continue;
    const last = prev[prev.length - 1];
    if (sentenceEnd(last.w) || cur[0].s - last.e > PAUSE_BREAK) continue;
    const all = [...prev, ...cur];
    let best = -1, bestScore = Infinity;
    for (let k = 2; k <= all.length - 2; k++) {
      const left = all.slice(0, k), right = all.slice(k);
      // even halves, a little preference for breaking after a comma
      const score = Math.abs(len(left) - len(right)) - (clauseEnd(left[left.length - 1].w) ? 8 : 0);
      if (right.length <= style.maxWords && left.length <= style.maxWords && score < bestScore) { best = k; bestScore = score; }
    }
    if (best > 0) { groups[i - 1] = all.slice(0, best); groups[i] = all.slice(best); }
  }
}

/** Facts an agent checks before rendering: cue count, the shortest cue and cues read too fast. */
export function cueReport(cues) {
  const fast = cues.filter(c => c.text.length / Math.max(0.01, c.end - c.start) > MAX_READING_CPS)
    .map(c => ({ at: c.start, text: c.text, cps: Math.round(c.text.length / (c.end - c.start)) }));
  const gaps = cues.slice(1).map((c, i) => r3(c.start - cues[i].end)).filter(g => g > 0);
  return {
    cues: cues.length,
    shortest: cues.length ? r3(Math.min(...cues.map(c => c.end - c.start))) : 0,
    longestText: cues.length ? Math.max(...cues.map(c => c.text.length)) : 0,
    flickerGaps: gaps.filter(g => g < 0.3).length,
    tooFast: fast,
  };
}
