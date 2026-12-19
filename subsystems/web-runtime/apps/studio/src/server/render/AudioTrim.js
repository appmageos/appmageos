import { runProcess } from "./MediaProbe.js";
import { joinBalanced } from "./ExpressionTree.js";

/**
 * ffmpeg filter that trims leading and trailing silence and optionally caps the length
 * with a short fade-out. Generated sound effects arrive as fixed 30 s clips (Lyria clip
 * model): the sound itself, then silence.
 */
export function trimFilter({ thresholdDb = -50, maxSeconds = null, fadeSeconds = 0.06 } = {}) {
  const strip = `silenceremove=start_periods=1:start_threshold=${thresholdDb}dB:start_silence=0.02`;
  const chain = [strip, "areverse", strip, "areverse"];
  if (maxSeconds) {
    chain.push(`atrim=0:${maxSeconds}`);
    chain.push(`afade=t=out:st=${Math.max(0, maxSeconds - fadeSeconds)}:d=${fadeSeconds}`);
  }
  return chain.join(",");
}

/** Writes a trimmed 48 kHz WAV copy of `input` to `output`. */
export async function trimSilence(input, output, options = {}) {
  const { code, stderr } = await runProcess("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", input, "-af", trimFilter(options), "-ar", "48000", output], { signal: options.signal });
  if (code !== 0) throw new Error(`trimming failed: ${stderr.slice(-300)}`);
  return output;
}

const r3 = v => Math.round(v * 1000) / 1000;

/** Speech segments of a clip from ffmpeg silencedetect: [{s, e}] in seconds, plus its duration. */
export async function speechSegments(file, { thresholdDb = -42, minPause = 0.18, signal } = {}) {
  const { code, stderr } = await runProcess("ffmpeg", ["-hide_banner", "-nostats", "-i", file, "-af", `silencedetect=n=${thresholdDb}dB:d=${minPause}`, "-f", "null", "-"], { signal });
  if (code !== 0) throw new Error(`silence detection failed: ${stderr.slice(-300)}`);
  const duration = Number(/Duration: (\d+):(\d+):([\d.]+)/.exec(stderr)?.slice(1).reduce((t, x, i) => t + Number(x) * [3600, 60, 1][i], 0));
  const silences = [];
  for (const m of stderr.matchAll(/silence_start: (-?[\d.]+)[\s\S]*?silence_end: ([\d.]+)/g)) silences.push({ s: Math.max(0, Number(m[1])), e: Number(m[2]) });
  const segments = [];
  let t = 0;
  for (const sil of silences) { if (sil.s - t > 0.02) segments.push({ s: r3(t), e: r3(sil.s) }); t = sil.e; }
  if (duration - t > 0.02) segments.push({ s: r3(t), e: r3(duration) });
  return { duration, segments };
}

/**
 * Which ranges of a narration clip to keep: every speech segment, `lead` seconds before the first, `tail` after
 * the last, and pauses between phrases shortened to at most `maxPause` (shorter ones are left as they are).
 * Returns the ranges and each phrase's time in the tightened clip.
 */
export function tightenPlan(segments, { duration, lead = 0.05, tail = 0.15, maxPause = 0.32 } = {}) {
  if (!segments.length) return { keep: [], phrases: [], length: 0 };
  const keep = [];
  segments.forEach((seg, i) => {
    const before = i === 0 ? Math.min(lead, seg.s) : Math.min(maxPause, seg.s - segments[i - 1].e) / 2;
    const after = i === segments.length - 1 ? Math.min(tail, (duration ?? seg.e + tail) - seg.e) : Math.min(maxPause, segments[i + 1].s - seg.e) / 2;
    keep.push({ s: r3(seg.s - before), e: r3(seg.e + after), speech: seg });
  });
  const phrases = [];
  let out = 0;
  for (const k of keep) {
    phrases.push({ s: r3(out + (k.speech.s - k.s)), e: r3(out + (k.speech.e - k.s)) });
    out += k.e - k.s;
  }
  return { keep: keep.map(({ s, e }) => ({ s, e })), phrases, length: r3(out) };
}

/** Writes the tightened narration (48 kHz WAV) and returns its phrases and lengths before and after. */
export async function tightenSpeech(input, output, { signal, ...options } = {}) {
  const { duration, segments } = await speechSegments(input, { signal });
  const plan = tightenPlan(segments, { duration, ...options });
  if (!plan.keep.length) throw new Error("no speech found in the narration");
  const select = joinBalanced(plan.keep.map(k => `between(t,${k.s},${k.e})`));
  const { code, stderr } = await runProcess("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", input, "-af", `aselect='${select}',asetpts=N/SR/TB`, "-ar", "48000", output], { signal });
  if (code !== 0) throw new Error(`tightening failed: ${stderr.slice(-300)}`);
  return { phrases: plan.phrases, before: r3(duration), after: plan.length };
}

/**
 * Estimated word timings: words are spread over the measured phrases in proportion to their length, so caption
 * cues break where the speaker pauses instead of at even intervals. Marked as estimates by the caller.
 */
export function estimateWords(text, phrases) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const speech = phrases.reduce((n, p) => n + (p.e - p.s), 0);
  if (!words.length || speech <= 0) return [];
  const chars = words.reduce((n, w) => n + w.length + 1, 0);
  // Speech time (seconds of talking, pauses excluded) -> clip time and phrase index.
  const locate = t => {
    let acc = 0;
    for (const [i, p] of phrases.entries()) {
      const len = p.e - p.s;
      if (t <= acc + len || i === phrases.length - 1) return { i, at: p.s + Math.min(len, Math.max(0, t - acc)) };
      acc += len;
    }
    return { i: phrases.length - 1, at: phrases.at(-1).e };
  };
  const out = [];
  let c = 0;
  for (const w of words) {
    const t0 = speech * c / chars, t1 = speech * (c + w.length + 1) / chars;
    c += w.length + 1;
    const { i } = locate((t0 + t1) / 2); // the phrase holding the word's middle
    const p = phrases[i];
    out.push({ w, s: r3(Math.max(p.s, locate(t0).i === i ? locate(t0).at : p.s)), e: r3(Math.min(p.e, locate(t1).i === i ? locate(t1).at : p.e)) });
  }
  return out;
}

const norm = w => w.toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}]/gu, "");
// Spoken numbers either way ("fourteen hundred" / "1,400", "twenty-five" / "25") compare as digits.
const SMALL = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen",
  "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const SCALE = { hundred: 100, thousand: 1000, million: 1e6 };
const numberWord = w => (SMALL.includes(w) ? SMALL.indexOf(w) : TENS[w] ?? null);
const numbersAsDigits = words => {
  const out = [];
  for (let i = 0; i < words.length;) {
    if (numberWord(words[i]) === null && !/^\d+$/.test(words[i])) { out.push(words[i++]); continue; }
    let total = 0, cur = 0, j = i, any = false;
    for (; j < words.length; j++) {
      const w = words[j], n = /^\d+$/.test(w) ? Number(w) : numberWord(w);
      if (n !== null) { if (any && /^\d+$/.test(w)) break; cur += n; any = true; }
      else if (any && SCALE[w]) { if (SCALE[w] === 100) cur = (cur || 1) * 100; else { total += (cur || 1) * SCALE[w]; cur = 0; } }
      else if (any && w === "and" && j + 1 < words.length && numberWord(words[j + 1]) !== null) continue;
      else break;
    }
    out.push(String(total + cur)); i = j;
  }
  return out;
};
// British and American spellings are the same word ("organisation"/"organization", "catalogue"/"catalog", "colour"/"color").
const spelling = w => w.replace(/is(e|es|ed|ing|ation|ations)$/, "iz$1").replace(/ogue$/, "og").replace(/our(s?)$/, "or$1"); // "colours"/"colors" too (b4 2026-12-11)
const tokens = text => numbersAsDigits(String(text).replace(/(\d),(\d{3})/g, "$1$2").replace(/-/g, " ").split(/\s+/).map(norm).filter(Boolean)).map(spelling);

/**
 * Does a transcript of generated speech say the script, and nothing else? Word alignment (LCS); unmatched runs
 * between aligned words are accepted when they spell the same letters ("AppMageOS" heard as "app mage os"), so
 * what remains is speech the script did not ask for (a style direction read aloud) or script that was skipped.
 * @returns {{ok: boolean, extra: string[], missing: string[], heard: string}}
 */
export function compareTranscript(script, heard, { tolerance = 0.06 } = {}) {
  const a = tokens(script), b = tokens(heard);
  const L = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const extra = [], missing = [];
  let gapA = [], gapB = [];
  const flush = () => {
    if (gapA.join("") !== gapB.join("")) { missing.push(...gapA); extra.push(...gapB); }
    gapA = []; gapB = [];
  };
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { flush(); i++; j++; }
    else if (j < b.length && (i === a.length || L[i][j + 1] >= L[i + 1][j])) gapB.push(b[j++]);
    else gapA.push(a[i++]);
  }
  flush();
  const allowed = Math.max(1, Math.floor(a.length * tolerance)); // a misheard word or two is the recognizer, not the voice
  return { ok: extra.length <= allowed && missing.length <= allowed, extra, missing, heard: String(heard) };
}

/**
 * When each spoken mark (`say`: a line requested from a speaking avatar or a TTS voice during a recording; `spark`: a
 * line Spark says as itself) was actually
 * heard: speech starts after synthesis, so the request time is not the caption time. Takes the take's measured
 * speech segments; a line is the speech heard from the mark until the next line was requested (or `maxDelay`
 * passes without any). Marks get data.heardAt / data.heardUntil; unheard lines are left as they were.
 */
/**
 * The longest a spoken line of `text` can take: 0.45 s a word, plus 0.8 s. A line's heard run stops there, so the
 * speech that follows it (the Assistant answering 1.5 s later) is not taken for the end of the line (review
 * 2026-12-10: "Now like a Mac." stayed on screen 6.4 s, through the whole reply).
 */
export function sayLength(text) {
  return 0.8 + 0.45 * String(text ?? "").split(/\s+/).filter(Boolean).length;
}

/** Mark kinds that are lines spoken during a take: captioned from where they are heard. */
export const SPOKEN_MARKS = Object.freeze(["say", "spark"]);

/**
 * Every mark kind whose words are captioned from the take: the spoken lines, and `reply`, the Assistant's spoken
 * answer (review 2026-12-10: replies were never captioned). A reply mark carries data.text (the words spoken)
 * and says where the reply starts: data.mark (the label of a mark at its start, e.g. the "reply-<n>" a take records
 * when the voice starts answering) or data.at (take seconds), else its own time. alignReplies finds it in the audio.
 */
export const CAPTIONED_MARKS = Object.freeze([...SPOKEN_MARKS, "reply"]);

/** The longest a reply of `text` can take to say: 0.55 s a word (an assistant voice, pauses between sentences), plus 1 s. */
export function replyLength(text) {
  return 1 + 0.55 * String(text ?? "").split(/\s+/).filter(Boolean).length;
}

/** The longest a captioned line of this kind can take. */
export const lineLength = (kind, text) => (kind === "reply" ? replyLength(text) : sayLength(text));

/**
 * Words a reply's text shows that are not spoken: markdown emphasis, code ticks, headings and list bullets, link
 * targets. The caption shows what was heard.
 */
export function spokenText(text) {
  return String(text ?? "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(#{1,6}|[-*+]|\d+[.)])\s+/gm, "")
    .replace(/[*`~]+/g, "")
    .replace(/(^|\s)_+(?=\S)/g, "$1").replace(/(?<=\S)_+(?=\s|[.,!?;:]|$)/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * When each reply was heard (after alignSays: the person's lines are measured first, and a reply never starts before
 * the line before it ends). The reply is the run of speech that starts within `maxDelay` s of its start mark, with
 * pauses under `gap` s inside it (sentence breaks), until the next spoken line is requested; at most replyLength.
 * Marks get data.heardAt / data.heardUntil; a reply not found is left as it was (the caption audit reports it).
 */
export function alignReplies(markList, segments, { maxDelay = 4, gap = 1.6, lead = 1.5 } = {}) {
  const byLabel = new Map();
  for (const m of markList) if (m.label && m.kind !== "reply") byLabel.set(m.label, (byLabel.get(m.label) ?? 0) + 1);
  const labelled = l => markList.find(m => m.kind !== "reply" && m.label === l && byLabel.get(l) === 1);
  const lines = markList.filter(m => SPOKEN_MARKS.includes(m.kind));
  return markList.map(m => {
    if (m.kind !== "reply" || !m.data?.text) return m;
    const named = m.data.mark ? labelled(m.data.mark) : null;
    const start = named ? named.v - 0.5 : Number.isFinite(m.data.at) ? m.data.at : m.v;
    // never inside the line before it (its heard end, else its length)
    const before = lines.filter(x => x.v <= start + 0.5).map(x => (Number.isFinite(x.data?.heardUntil) ? x.data.heardUntil : x.v + sayLength(x.data?.text))).filter(Number.isFinite);
    const from = Math.max(start, ...before);
    const next = lines.find(x => x.v > from + 0.5)?.v ?? Infinity;
    const heard = segments.filter(g => g.e > from + 0.1 && g.s < Math.min(next, from + maxDelay));
    if (!heard.length) return m;
    // The start mark trails the sound (the voice panel turns to speaking on a poll: 0.5-0.7 s on a test VM, 2026-12-10), so a
    // run of speech already under way at `from` is captioned from its own start, up to `lead` s before the mark and
    // never inside the line before it.
    const at = Math.max(heard[0].s, named ? Math.max(named.v - lead, ...before) : from);
    let until = heard[0].e;
    for (const g of segments.filter(g => g.s > heard[0].s)) { if (g.s - until > gap || g.s >= next) break; until = g.e; }
    return { ...m, data: { ...m.data, heardAt: r3(at), heardUntil: r3(Math.min(until, next, at + replyLength(spokenText(m.data.text)))) } };
  });
}

export function alignSays(markList, segments, { maxDelay = 6, background = 20 } = {}) {
  const says = markList.filter(m => SPOKEN_MARKS.includes(m.kind)).sort((a, b) => a.v - b.v);
  const aligned = markList.map(m => {
    if (!SPOKEN_MARKS.includes(m.kind)) return m;
    const next = says.find(x => x.v > m.v)?.v ?? Infinity;
    const heard = segments.filter(g => g.s >= m.v - 0.05 && g.s < Math.min(next, m.v + maxDelay));
    if (!heard.length) return m;
    // the line is the run of segments that starts first, with pauses under 1.2 s inside it
    let until = heard[0].e;
    for (const g of heard.slice(1)) { if (g.s - until > 1.2 || g.s >= next) break; until = g.e; }
    return { ...m, data: { ...m.data, heardAt: r3(heard[0].s), heardUntil: r3(Math.min(until, next, heard[0].s + sayLength(m.data?.text))) } };
  });
  // A line said over sound that never pauses (music the take is playing, `background` s or more without a breath)
  // cannot be found by its pauses. It is played, so it is captioned: from the mark plus this take's usual delay
  // between a request and its voice (the median of its measured lines), for as long as its words take
  // (heardEstimated; review 2026-12-10: "What's using the most memory?" had no caption under the focus music).
  const delays = aligned.filter(m => SPOKEN_MARKS.includes(m.kind) && Number.isFinite(m.data?.heardAt)).map(m => m.data.heardAt - m.v).sort((a, b) => a - b);
  if (!delays.length) return aligned;
  const delay = delays[Math.floor(delays.length / 2)];
  const masked = v => segments.some(g => g.e - g.s >= background && g.s <= v && g.e > v + 0.5);
  return aligned.map(m => {
    if (!SPOKEN_MARKS.includes(m.kind) || Number.isFinite(m.data?.heardAt) || !masked(m.v)) return m;
    const next = says.find(x => x.v > m.v)?.v ?? Infinity;
    const at = m.v + delay;
    return { ...m, data: { ...m.data, heardAt: r3(at), heardUntil: r3(Math.min(next + delay, at + sayLength(m.data?.text))), heardEstimated: true } };
  });
}
