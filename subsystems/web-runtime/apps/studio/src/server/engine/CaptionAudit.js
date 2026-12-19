// Caption audit (review 2026-12-10): checks a compiled plan's captions against what is heard, so a
// duplicated, early, half or unheard caption fails the build instead of reaching a human review.
// The compiler records where each caption line came from (plan.captionAudit); this turns that into one row per
// line with its checks, plus a row for every heard take line no caption shows.
import { CAPTIONED_MARKS, spokenText } from "../render/AudioTrim.js";
import { LAST_WORD_VISIBLE, CAPTION_FADE_OUT } from "./CaptionStyles.js";

export const CAPTION_AUDIT = Object.freeze({
  timing: 0.2, // a take line's caption starts within this of the heard speech (s)
  wakeWords: 2, // a cue of this many words or fewer that is a wake phrase stands alone: not joined to its request
  oneLineChars: 40, // over a full-frame drawing a caption keeps to one line (the narrow style allows 32 + slack)
  repeatWindow: 12, // the same words captioned twice within this (s) is a duplicate
});

const norm = t => String(t ?? "").toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, "").replace(/\s+/g, " ").trim();
const r2 = v => Math.round(v * 100) / 100;
const isWake = t => /^(hey|hi|ok|okay)\s+appmage$/.test(norm(t));

/**
 * Rows: { cue, clip, kind, start, heard, delta, checks: {once, heard, wake, lastWords, timing, oneLine}, pass, why }.
 * `state` gives the takes' measured lines, to find heard lines that no caption shows.
 */
export function auditCaptions(plan, state, { from = -Infinity, to = Infinity } = {}) {
  const a = plan.captionAudit ?? { lines: [], playedTakes: [], oneLine: [] };
  const inRange = t => t >= from - 1e-6 && t < to;
  const rows = [];
  const seenText = [];
  const keys = new Map();
  const captionLayers = (plan.layers ?? []).filter(l => l.trackId === "captions");
  for (const l of a.lines.filter(x => inRange(x.start))) {
    const why = [];
    const checks = {};
    // once: no other line with the same key, nor the same words a few seconds apart
    const dupKey = l.key && keys.has(l.key);
    const dupText = seenText.find(s => s.n === norm(l.text) && Math.abs(s.t - l.start) < CAPTION_AUDIT.repeatWindow);
    checks.once = !dupKey && !dupText;
    if (!checks.once) why.push(`captioned twice (also ${dupKey ? keys.get(l.key) : dupText.clip})`);
    if (l.key) keys.set(l.key, l.clip);
    seenText.push({ n: norm(l.text), t: l.start, clip: l.clip });
    if (l.kind === "take") {
      checks.heard = l.measured === true && l.end > l.heardFrom && l.start < l.heardUntil;
      if (!checks.heard) why.push(l.measured ? "no heard speech under it" : "take not measured (request time)");
      const delta = r2(l.start - l.heardFrom);
      checks.timing = l.measured === true && (l.estimated || Math.abs(delta) <= CAPTION_AUDIT.timing);
      if (l.estimated) why.push("timing estimated: said over the take's music");
      if (!checks.timing && l.measured) why.push(`starts ${delta > 0 ? "late" : "early"} by ${Math.abs(delta)} s`);
      checks.wake = !isWake(l.text);
      if (!checks.wake) why.push("wake phrase on its own");
      // the line's last word is on a caption: a line cut short by its clip lost it ("And back to" without "Orion.")
      const last = norm(String(l.text).split(/\s+/).filter(Boolean).at(-1));
      const shown = captionLayers.filter(c => c.at < l.end + 0.5 && c.at + c.duration > l.start - 0.3)
        .flatMap(c => norm(c.params?.text ?? "").split(" "));
      checks.lastWords = (l.end >= l.heardUntil - 0.05 || l.end - l.start > 0.3) && (!last || !captionLayers.length || shown.includes(last));
      if (!checks.lastWords) why.push(shown.includes(last) || !last ? "cut before its last words" : `last word "${last}" is on no caption`);
      rows.push({ cue: l.text, clip: l.clip, kind: "take", start: l.start, end: l.end, heard: l.heardFrom, delta, checks, why });
    } else {
      checks.heard = true;
      checks.timing = true;
      checks.wake = !isWake(l.text);
      const shown = l.shownWords ? norm(l.shownWords.join(" ")) : norm(l.text);
      checks.lastWords = !l.lastWord || shown.split(" ").includes(norm(l.lastWord));
      if (!checks.lastWords) why.push(`last word "${l.lastWord}" missing`);
      rows.push({ cue: l.text, clip: l.clip, kind: "narration", start: l.start, end: l.end, heard: null, delta: null, checks, why });
    }
  }
  // one line over drawings: a caption layer inside a one-line window is one short line; a failure goes to its line
  for (const row of rows) row.checks.oneLine = true;
  for (const c of captionLayers) {
    if (!(a.oneLine ?? []).some(([s0, e0]) => c.at >= s0 - 0.5 && c.at < e0)) continue;
    const text = String(c.params?.text ?? "");
    if (!text.includes("\n") && text.length <= CAPTION_AUDIT.oneLineChars) continue;
    const row = rows.find(r => c.at >= r.start - 0.05 && c.at <= (r.end ?? r.start) + 0.5) ?? rows.filter(r => r.start <= c.at).pop();
    if (row && row.checks.oneLine) { row.checks.oneLine = false; row.why.push(`two lines over a full-frame drawing ("${text.slice(0, 30)}")`); }
  }
  // the last word as displayed: each caption layer keeps its last word on screen LAST_WORD_VISIBLE after it is said,
  // before the fade (a cue ending at the word's end lost it, preview 2026-12-10); and the plan's end does not cut it
  const planEnd = plan.duration ?? Infinity;
  for (const c of captionLayers.filter(x => inRange(x.at))) {
    const words = c.params?.words;
    if (!words?.length) continue;
    const last = words[words.length - 1];
    const shownUntil = Math.min(c.duration, planEnd - c.at) - CAPTION_FADE_OUT;
    const left = r2(shownUntil - last.e);
    // one frame of slack: a rendered plan's layers are snapped to whole frames (ScenePlan.snapLayers), which shaves up to
    // a frame off a cue's end. The live preview audits that plan, so 0.28 s against 0.3 failed lines the host audit (the
    // unsnapped compile) passed, and the shared preview link stayed on an older plan (2026-12-11).
    if (left >= LAST_WORD_VISIBLE - Math.max(0.01, 1 / (plan.fps || 30) + 0.005)) continue;
    const row = rows.find(r => c.at >= r.start - 0.3 && c.at <= (r.end ?? r.start) + 0.5) ?? rows.filter(r => r.start <= c.at).pop();
    if (!row) continue;
    row.checks.lastShown = false;
    row.why.push(`last word "${last.w}" shown ${Math.max(0, left)} s after it is said (at least ${LAST_WORD_VISIBLE})`);
  }
  for (const row of rows) if (row.checks.lastShown === undefined) row.checks.lastShown = true;
  // heard take lines that no caption shows, in clips whose sound plays
  const assets = new Map((state?.assets?.assets ?? []).map(x => [x.id, x]));
  const captioned = new Set(a.lines.flatMap(l => [l.key, l.joins].filter(Boolean)));
  for (const p of a.playedTakes ?? []) {
    const marks = (assets.get(p.asset)?.facts?.take?.markList ?? []).filter(m => CAPTIONED_MARKS.includes(m.kind) && m.data?.text).sort((x, y) => x.v - y.v);
    marks.forEach((m, i) => {
      const key = `${p.asset}#${i}`;
      if (!Number.isFinite(m.data.heardAt)) {
        // a line the measurement did not find (masked by music, or never voiced) inside a clip whose sound plays
        const at = p.at + m.v - p.inPoint;
        if (m.v < p.inPoint || m.v >= p.inPoint + p.duration || !inRange(at) || captioned.has(key)) return;
        captioned.add(key);
        rows.push({ cue: `(unmeasured) ${m.kind === "reply" ? spokenText(m.data.text) : m.data.text}`, clip: p.clip, kind: "take", ...(m.kind === "reply" ? { reply: true } : {}), start: r2(at), heard: null, delta: null,
          checks: { once: true, heard: false, wake: true, lastWords: true, timing: false, oneLine: true },
          why: [m.kind === "reply" ? "the Assistant's spoken reply was not found in the audio (no start mark, or music over it?): no caption" : "spoken in a played clip but not found in the audio (music over it?): no caption"] });
        return;
      }
      const s = Math.max(m.data.heardAt, p.inPoint), e = Math.min(m.data.heardUntil ?? m.data.heardAt + 1, p.inPoint + p.duration);
      const at = p.at + s - p.inPoint;
      if (e - s <= 0.3 || captioned.has(key) || !inRange(at)) return;
      captioned.add(key);
      rows.push({ cue: `(missing) ${m.kind === "reply" ? spokenText(m.data.text) : m.data.text}`, clip: p.clip, kind: "take", ...(m.kind === "reply" ? { reply: true } : {}), start: r2(at), heard: r2(at), delta: null,
        checks: { once: true, heard: true, wake: true, lastWords: false, timing: false, oneLine: true, captioned: false }, why: [m.kind === "reply" ? "the Assistant's reply is heard, not captioned" : "heard, not captioned"] });
    });
  }
  rows.sort((x, y) => x.start - y.start);
  for (const row of rows) row.pass = Object.values(row.checks).every(Boolean);
  // a note is not a failure: only failed checks make a row fail
  return { rows, pass: rows.every(r => r.pass), failures: rows.filter(r => !r.pass).length };
}

/** A plain-text table of the audit, one row per caption line. */
export function captionAuditTable({ rows }) {
  const pad = (s, n) => String(s ?? "").slice(0, n).padEnd(n);
  const lines = [`${pad("time", 8)} ${pad("vs heard", 9)} ${pad("source clip", 34)} ${pad("result", 6)} caption`];
  for (const r of rows) {
    lines.push(`${pad(r.start.toFixed(2), 8)} ${pad(r.delta === null ? (r.kind === "narration" ? "narr" : "-") : `${r.delta >= 0 ? "+" : ""}${r.delta.toFixed(2)}`, 9)} ${pad(r.clip, 34)} ${pad(r.pass ? "pass" : "FAIL", 6)} ${r.cue}${r.why.length ? `  [${r.why.join("; ")}]` : ""}`);
  }
  return lines.join("\n");
}
