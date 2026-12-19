// Dialogue levelling: every voice on the timeline (narration lines, and the person and the Assistant heard in a take)
// is brought to one loudness before the mix, so they sit at the same perceived level. The master's loudness
// normalisation works on the whole mix and keeps each source's own level, and a take's Assistant reply came in about
// 4.6 LU under the narration and the person's line (s05 review, 2026-12-11: the narrator was louder).
//
// A static gain per voice part, not a compressor: each part's integrated loudness (EBU R128) is measured on its own
// source span, once per content (cached by the media's hash, the span and the clip's own effects), and a gain to the
// dialogue target is applied there, capped and held back so the part's true peak stays under the ceiling. A clip
// with `speech` spans (a take: where the person and the Assistant speak) is levelled per voice part, spans closer
// than `join` s being one part, with short ramps in the silence around each part; a clip without (a narration line)
// is levelled as a whole. The gain terms have the bed envelope's form (AudioDesign.termExpression), so the render's
// volume filter and the preview's live mix (client/preview/curves.js envelopeDb) apply the very same numbers.
import { createHash } from "node:crypto";
import { termExpression, SPEECH_ROLES } from "./AudioDesign.js";
import { joinBalanced } from "./ExpressionTree.js";

export const DIALOGUE = Object.freeze({
  lufs: -18,          // the dialogue loudness before the master (the bed sits about 6 LU under it, StudioSound.BED_LUFS)
  maxGainDb: 12,      // never raise a part more than this (a near-silent span is not speech worth +30 dB)
  maxCutDb: 12,       // nor lower it more than this
  truePeakDb: -1,     // a part's true peak after its gain stays at or under this
  join: 1.0,          // voice spans closer than this are one part (one speaker's sentences); turns are further apart
  ramp: 0.08,         // seconds of raised-cosine ramp, in the silence before and after a part
  minSeconds: 0.3,    // a part shorter than this is not measured (no 400 ms block to gate)
});

const r3 = v => Math.round(v * 1000) / 1000;
const num = v => Number(Number(v).toFixed(4)).toString();

/** Options from the exporter (`dialogueLufs` null turns levelling off). */
export function dialogueOptions(exporter = {}) {
  return {
    ...DIALOGUE,
    lufs: exporter.dialogueLufs === undefined ? DIALOGUE.lufs : exporter.dialogueLufs,
    ...(Number.isFinite(exporter.dialogueMaxGainDb) ? { maxGainDb: exporter.dialogueMaxGainDb } : {}),
  };
}

/** Merge [start, end] spans closer than `join` s. */
function joinSpans(spans, join) {
  const out = [];
  for (const s of [...spans].sort((a, b) => a.s - b.s)) {
    const last = out[out.length - 1];
    if (last && s.s - last.e < join) last.e = Math.max(last.e, s.e);
    else out.push({ ...s });
  }
  return out;
}

/**
 * The voices on the timeline: [{entry, kind: "audio"|"layer", whole, parts: [{s, e}]}], parts in clip seconds.
 * Speech-role audio clips (narration, dialogue; a take's voice twin on the vo track) and take layers whose own sound is
 * heard and whose voices are known (`speech`). Music (`music: true`), loops and muted clips are left alone.
 */
export function dialogueSources(plan, { join = DIALOGUE.join } = {}) {
  const out = [];
  const add = (entry, kind) => {
    const d = entry.duration;
    if (!(d > 0)) return;
    if (!entry.speech) { out.push({ entry, kind, whole: true, parts: [{ s: 0, e: r3(d) }] }); return; }
    const spans = entry.speech.map(x => ({ s: Math.max(0, x.start - entry.at), e: Math.min(d, x.end - entry.at) })).filter(x => x.e > x.s);
    if (spans.length) out.push({ entry, kind, whole: false, parts: joinSpans(spans, join).map(p => ({ s: r3(p.s), e: r3(p.e) })) });
  };
  for (const a of plan.audio ?? []) {
    if (!SPEECH_ROLES.includes(a.role) || a.music || a.loop || !((a.volume ?? 1) > 0)) continue;
    add(a, "audio");
  }
  for (const l of plan.layers ?? []) {
    if (l.type !== "media" || !l.take || !l.hasAudio || l.music || !(l.volume > 0) || !l.speech) continue;
    add(l, "layer");
  }
  return out;
}

/** Voice parts on the timeline (seconds): [{start, end, clip}], for checks that listen to the mix. */
export function dialogueSpans(plan, options = {}) {
  return dialogueSources(plan, options).flatMap(src => src.parts.map(p => ({ start: r3(src.entry.at + p.s), end: r3(src.entry.at + p.e), clip: src.entry.clipId, whole: src.whole })))
    .sort((a, b) => a.start - b.start);
}

/** The filters a part is measured through: the clip's own effects (not the sound design's or regions' gain). */
function ownFilters(src) {
  return src.kind === "audio" ? (src.entry.filters ?? []).slice(0, src.entry.levelAt ?? (src.entry.filters ?? []).length) : [];
}

/**
 * ffmpeg arguments measuring one part's loudness, the source decoded the way the mix decodes it (48 kHz stereo, the
 * clip's own effects). Without effects the input seeks straight to the part.
 */
export function measureArgs(src, part, file) {
  const filters = ownFilters(src);
  const inn = src.entry.in ?? 0;
  const head = ["-hide_banner", "-nostdin", "-nostats"];
  const tail = ["-f", "null", "-"];
  if (!filters.length) {
    return [...head, "-ss", num(inn + part.s), "-t", num(part.e - part.s), "-i", file, "-vn", "-af", "aformat=sample_rates=48000:channel_layouts=stereo,ebur128=peak=true", ...tail];
  }
  const chain = ["aformat=sample_rates=48000:channel_layouts=stereo", `atrim=0:${num(src.entry.duration)}`, "asetpts=PTS-STARTPTS", ...filters,
    `atrim=${num(part.s)}:${num(part.e)}`, "asetpts=PTS-STARTPTS", "ebur128=peak=true"];
  return [...head, "-ss", num(inn), "-t", num(src.entry.duration), "-i", file, "-vn", "-af", chain.join(","), ...tail];
}

/** {integrated, truePeak} from ebur128's summary (null when silent). */
export function parseLoudness(stderr) {
  const text = String(stderr);
  const summary = text.slice(text.lastIndexOf("Summary:"));
  const get = re => { const m = re.exec(summary); return m && m[1] !== "-inf" ? Number(m[1]) : null; };
  return { integrated: get(/I:\s+(-?[\d.]+|-inf)\s+LUFS/), truePeak: get(/Peak:\s+(-?[\d.]+|-inf)\s+dBFS/) };
}

/** What a part's measurement depends on: the media's content, the span, the clip's own effects. */
export function measureKey(src, part, content) {
  const inn = src.entry.in ?? 0;
  return createHash("sha256").update(JSON.stringify({ v: 1, content, from: r3(inn + part.s), to: r3(inn + part.e), filters: ownFilters(src),
    ...(ownFilters(src).length ? { clip: [r3(inn), r3(src.entry.duration)] } : {}) })).digest("hex").slice(0, 24);
}

/** The gain (dB) that brings a part to the target: capped both ways and held back so its true peak stays under the ceiling. */
export function partGain({ integrated, truePeak } = {}, o = DIALOGUE) {
  if (!Number.isFinite(integrated)) return { db: 0, reason: "silent" };
  let db = Math.max(-o.maxCutDb, Math.min(o.maxGainDb, o.lufs - integrated));
  let reason = db === o.maxGainDb || db === -o.maxCutDb ? "capped" : null;
  if (Number.isFinite(truePeak) && truePeak + db > o.truePeakDb) { db = o.truePeakDb - truePeak; reason = "peak"; }
  return { db: Math.round(db * 10) / 10, reason };
}

/** A part's gain as a gain term in clip seconds: constant for a whole clip, else ramped in the silence around the part. */
export function partTerm(src, part, gain, measured, o = DIALOGUE) {
  const info = { lufs: measured?.integrated ?? null, ...(gain.reason ? { held: gain.reason } : {}) };
  if (src.whole) return { kind: "level", dialogue: true, db: gain.db, s: -1e6, e: 1e6, a: 1, r: 1, ...info };
  return { kind: "dialogue", db: gain.db, s: r3(part.s), e: r3(part.e), a: o.ramp, r: o.ramp, ...info };
}

/** The render's form of a clip's level terms: a plain gain for a whole clip, else a volume evaluated every 64 samples. */
export function levelFilters(terms = []) {
  const live = terms.filter(t => t.db !== 0);
  if (!live.length) return [];
  if (live.every(t => t.kind === "level")) return [`volume=${num(live.reduce((n, t) => n + t.db, 0))}dB`];
  return ["asetnsamples=n=64:p=0", `volume='pow(10,(${joinBalanced(live.map(termExpression))})/20)':eval=frame`];
}

/**
 * Level the plan's dialogue, in place: each voice clip gets `level` (gain terms, clip seconds). `measure(src, part)`
 * resolves to {integrated, truePeak} for one part (cachedMeasure). Returns a summary per part.
 */
export async function levelDialogue(plan, { measure, options = DIALOGUE, concurrency = 4 } = {}) {
  const o = { ...DIALOGUE, ...options };
  const report = [];
  if (!Number.isFinite(o.lufs)) return report;
  const sources = dialogueSources(plan, o);
  const jobs = sources.flatMap(src => src.parts.filter(p => p.e - p.s >= o.minSeconds).map(part => ({ src, part, m: null })));
  let next = 0;
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, jobs.length)) }, async () => {
    while (next < jobs.length) { const job = jobs[next++]; job.m = await measure(job.src, job.part); }
  }));
  for (const src of sources) {
    const terms = [];
    for (const { part, m } of jobs.filter(j => j.src === src)) {
      const gain = partGain(m, o);
      report.push({ clip: src.entry.clipId, start: r3(src.entry.at + part.s), end: r3(src.entry.at + part.e), lufs: m?.integrated ?? null, truePeak: m?.truePeak ?? null, gainDb: gain.db, ...(gain.reason ? { held: gain.reason } : {}) });
      if (gain.db !== 0) terms.push(partTerm(src, part, gain, m, o));
    }
    if (terms.length) src.entry.level = terms;
    else delete src.entry.level;
  }
  return report;
}

/**
 * A measure() for levelDialogue with a cache: `cache` is a Map of key -> {integrated, truePeak} (persisted by the
 * caller), `content(media)` names a media file's content (its sha256), `run(args)` runs ffmpeg -> {code, stderr}.
 */
export function cachedMeasure({ cache, content, mediaPath, run }) {
  return async (src, part) => {
    const key = measureKey(src, part, content(src.entry.media));
    if (cache.has(key)) return cache.get(key);
    let res;
    try { res = await run(measureArgs(src, part, mediaPath(src.entry.media))); } catch (err) {
      if (err?.code === "CANCELLED") throw err;
      return { integrated: null, truePeak: null }; // not measured: the part keeps its own level (never cached)
    }
    const m = res.code === 0 ? parseLoudness(res.stderr) : { integrated: null, truePeak: null };
    if (res.code === 0) cache.set(key, m);
    return m;
  };
}

