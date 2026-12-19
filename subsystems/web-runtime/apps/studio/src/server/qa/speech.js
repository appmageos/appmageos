// Speech in a take, for the QA gate's reply and own-music checks: where sound is (ffmpeg silencedetect on the take's
// audio), which of it is the person's lines (the take's `say` marks, from where they were heard), what is left (the
// Assistant talking) and what is music (sound that runs on without a breath). Times are take seconds, the clock of
// the document's take marks. The same rules as the showcase's speech.mjs, so both agree on what a reply is.
import { r2, spokenMarks } from "./common.js";
import { sayLength } from "../render/AudioTrim.js";

export const SPEECH_RULES = Object.freeze({ noise: -38, minSilence: 0.45, margin: 0.3, background: 20, minPiece: 0.25 });

/** Sound intervals from ffmpeg silencedetect output (stderr) and the file's duration. */
export function parseSound(stderr, duration) {
  const silences = [];
  let open = null;
  for (const line of String(stderr).split("\n")) {
    const s = /silence_start: (-?[\d.]+)/.exec(line);
    const e = /silence_end: (-?[\d.]+)/.exec(line);
    if (s) open = Math.max(0, Number(s[1]));
    if (e) { silences.push({ from: open ?? 0, to: Number(e[1]) }); open = null; }
  }
  if (open !== null) silences.push({ from: open, to: duration });
  const sound = [];
  let t = 0;
  for (const s of silences) { if (s.from > t + 0.05) sound.push({ from: r2(t), to: r2(s.from) }); t = s.to; }
  if (duration > t + 0.05) sound.push({ from: r2(t), to: r2(duration) });
  return sound;
}

/** Measures a media file's sound intervals. `run(cmd, args)` -> {code, stdout, stderr}. */
export async function soundIntervals(file, { run, duration, noise = SPEECH_RULES.noise, minSilence = SPEECH_RULES.minSilence, signal } = {}) {
  const r = await run("ffmpeg", ["-hide_banner", "-nostdin", "-nostats", "-i", file, "-map", "0:a:0", "-af", `silencedetect=n=${noise}dB:d=${minSilence}`, "-f", "null", "-"], { signal });
  if (r.code !== 0) return null;
  const d = duration ?? Number(/Duration: (\d+):(\d+):([\d.]+)/.exec(r.stderr)?.slice(1).reduce((n, x) => n * 60 + Number(x), 0));
  return parseSound(r.stderr, d);
}

/** Intervals of `a` with every interval of `b` (widened by `margin`) taken out; pieces under `min` s dropped. */
export function subtract(a, b, margin = 0, min = SPEECH_RULES.minPiece) {
  let out = a.map(x => ({ ...x }));
  for (const cut of b) {
    const c0 = cut.from - margin, c1 = cut.to + margin;
    out = out.flatMap(x => (c1 <= x.from || c0 >= x.to ? [x] : [...(c0 > x.from ? [{ from: x.from, to: c0 }] : []), ...(c1 < x.to ? [{ from: c1, to: x.to }] : [])]));
  }
  return out.filter(x => x.to - x.from >= min).map(x => ({ from: r2(x.from), to: r2(x.to) }));
}

/**
 * The speech map of a take from its sound and its marks: {person, assistant, music, replies}. The person's lines
 * are the `say` marks, from heardAt to heardUntil (the length of the line when the take was not measured); the
 * Assistant is the voiced sound left; music is sound running `background` s or more without a breath. Recorded
 * reply events (a `reply` mark with data.from/to, or reply-start / reply-end beats) are kept as `replies`.
 */
export function speechMap(sound, take, rules = {}) {
  const p = { ...SPEECH_RULES, ...rules };
  const person = spokenMarks(take).map(m => {
    const from = Number.isFinite(m.data?.heardAt) ? m.data.heardAt : m.v;
    const to = Number.isFinite(m.data?.heardUntil) && m.data.heardUntil > from + 0.2 ? m.data.heardUntil : from + sayLength(m.data?.text ?? m.label ?? "");
    return { from: r2(from), to: r2(to), text: m.data?.text ?? m.label };
  });
  const voiced = sound.filter(s => s.to - s.from < p.background);
  const music = sound.filter(s => s.to - s.from >= p.background).map(s => ({ ...s }));
  return { sound, person, assistant: subtract(voiced, person, p.margin), music, replies: recordedReplies(take) };
}

/** Reply spans the take recorded itself (event log), when it has any: [{from, to}] on the take's clock. */
export function recordedReplies(take) {
  const marks = [...(take?.markList ?? [])].sort((a, b) => a.v - b.v);
  const out = [];
  for (const m of marks) {
    if (m.kind === "reply" && Number.isFinite(m.data?.from) && Number.isFinite(m.data?.to)) out.push({ from: m.data.from, to: m.data.to });
    else if (m.kind === "reply" && Number.isFinite(m.data?.duration)) out.push({ from: m.v, to: m.v + m.data.duration });
  }
  const starts = marks.filter(m => /^reply-start/.test(m.label ?? ""));
  for (const s of starts) {
    const e = marks.find(m => m.v > s.v && /^reply-end/.test(m.label ?? ""));
    if (e) out.push({ from: s.v, to: e.v });
  }
  return out.map(x => ({ from: r2(x.from), to: r2(x.to) }));
}

/**
 * Each of the person's asks with the Assistant's reply to it: the Assistant's speech after the line ends and before
 * the next line starts (a recorded reply event wins). [{ask: {from, to, text}, reply: {from, to} | null}].
 */
export function asksAndReplies(map, { takeEnd = Infinity, settle = 0.2 } = {}) {
  const person = map?.person ?? [];
  return person.map((ask, i) => {
    const next = person[i + 1]?.from ?? takeEnd;
    const recorded = (map.replies ?? []).filter(r => r.from >= ask.to - 0.5 && r.from < next);
    const pieces = recorded.length ? recorded : (map.assistant ?? []).filter(s => s.from >= ask.to + settle - 0.3 && s.from < next - 0.1);
    if (!pieces.length) return { ask, reply: null };
    return { ask, reply: { from: Math.min(...pieces.map(s => s.from)), to: Math.min(next, Math.max(...pieces.map(s => s.to))), recorded: recorded.length > 0 } };
  });
}
