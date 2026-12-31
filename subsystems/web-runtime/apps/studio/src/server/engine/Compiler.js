// Compiler (spec §8.1): validated Studio Document state -> render plan for
// one output format. Pure and deterministic: no I/O, so it is unit-tested
// directly and the renderer only executes what the plan says.

export class CompileError extends Error {
  constructor(problems) {
    super(`cannot compile: ${problems.join("; ")}`);
    this.name = "CompileError";
    this.problems = problems;
  }
}

import { applyRegions } from "./Regions.js";
import { applySafeAreas } from "./SafeArea.js";
import { clipDuration, resolveTimeline, resolveAssetRef, LIBRARY_REF } from "./Timeline.js";
import { estimateWords, lineLength, sayLength, spokenText, CAPTIONED_MARKS } from "../render/AudioTrim.js";
import { styleCues, CAPTION_STYLES } from "./CaptionStyles.js";
import { expandTransitions } from "./Transitions.js";
import { resolveBrand } from "./BrandKit.js";
import { compileStage } from "./StageSchema.js";
import { applySoundDesign } from "../render/AudioDesign.js";
import { expandHighlights } from "./Highlights.js";

const MAX_CUE_CHARS = 42;
const round = v => Math.round(v * 1000) / 1000;

const assetFor = resolveAssetRef; // asset:<id> or library:<sound> (Timeline.resolveAssetRef)

const norm = w => String(w).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/**
 * Sets `at` on each template list item that has a `cue` phrase, from where the narration says that phrase inside the
 * layer (first match, 0.15 s before its first word); an item whose phrase is not spoken there keeps its own timing.
 * Returns the cues that matched nothing, for a draft's report.
 */
export function resolveSpokenCues(layers, words, registry) {
  const missed = [];
  const tokens = words.map(w => ({ n: norm(w.w), at: w.at })).filter(w => w.n);
  for (const layer of layers) {
    // templates and agent-written compositions alike: a composition's list items with a `cue` get their `at` too
    if (!(layer.template || layer.composition) || !layer.params) continue;
    let changed = false;
    for (const [key, list] of Object.entries(layer.params)) {
      if (!Array.isArray(list)) continue;
      layer.params[key] = list.map(item => {
        if (!item || typeof item !== "object" || typeof item.cue !== "string" || !item.cue.trim()) return item;
        const want = item.cue.split(/\s+/).map(norm).filter(Boolean);
        const from = layer.at - 0.5, to = layer.at + layer.duration;
        for (let i = 0; i + want.length <= tokens.length; i++) {
          if (tokens[i].at < from || tokens[i].at >= to) continue;
          if (want.every((n, k) => tokens[i + k].n === n)) {
            changed = true;
            return { ...item, at: round(Math.max(0.1, tokens[i].at - layer.at - 0.15)) };
          }
        }
        missed.push({ clip: layer.clipId, cue: item.cue });
        return item;
      });
    }
    if (changed) {
      const cueFn = layer.template ? registry.get(layer.template)?.impl?.cues : null;
      const cues = cueFn ? cueFn({ params: layer.params, duration: layer.duration }) : null;
      if (cues?.length) layer.cues = cues; else delete layer.cues;
    }
  }
  return missed;
}

/** Split text (with optional word timings relative to the cue's start) into caption cues. */
export function makeCues(text, start, duration, words) {
  const cues = [];
  if (words?.length) {
    let cur = [];
    const flush = () => {
      if (!cur.length) return;
      const s = cur[0].s, e = cur[cur.length - 1].e;
      cues.push({ start: round(start + s), end: round(start + e), text: cur.map(w => w.w).join(" "),
        words: cur.map(w => ({ w: w.w, s: round(w.s - s), e: round(w.e - s), ...(w.joined ? { joined: true } : {}) })) });
      cur = [];
    };
    for (const w of words) {
      const next = [...cur, w].map(x => x.w).join(" ");
      if (cur.length && (next.length > MAX_CUE_CHARS || (/[.!?]$/.test(cur[cur.length - 1].w) && !cur[cur.length - 1].joined))) flush();
      cur.push(w);
    }
    flush();
    return cues;
  }
  const clean = String(text ?? "").trim().replace(/\s+/g, " ");
  if (!clean) return cues;
  const chunks = [];
  let cur = "";
  for (const word of clean.split(" ")) {
    const next = cur ? `${cur} ${word}` : word;
    if (cur && (next.length > MAX_CUE_CHARS || /[.!?]$/.test(cur))) { chunks.push(cur); cur = word; } else cur = next;
  }
  if (cur) chunks.push(cur);
  const total = chunks.reduce((n, c) => n + c.length, 0);
  let t = start;
  for (const c of chunks) {
    const d = duration * (c.length / total);
    cues.push({ start: round(t), end: round(t + d), text: c });
    t += d;
  }
  return cues;
}

/**
 * The lines spoken in a take (`say` marks, and `spark` marks: Spark's own lines) that a clip of it shows, in clip seconds, for its captions. What is captioned
 * follows what is heard in the cut (review 2026-12-10):
 * - an indexed take (its lines carry heardAt, measured on its audio) captions only the lines that were heard;
 * - a line ends where it was heard to end, and no later than its words take to say (AudioTrim.sayLength);
 * - a wake phrase (two words or fewer, "Hey AppMage.") said within WAKE_JOIN_S before the next one (the wake chime and the
 *   listening panel come between them: 1.7 s in s04b, 4.1 s in s07 on a busy VM, 2026-12-11) is joined to it ("Hey AppMage.
 *   Switch to dark mode."), and left out when the clip does not show that next line;
 * - each line is captioned once: `seen` holds the lines already captioned by an earlier clip of the same take.
 */
/**
 * A measured word belongs to a clip when it is said inside it. Its end is not required to be: the aligner put the last
 * word's end 0.02 s past the file's measured length ("unsure." in wb-modes-a), and that last word fell out of the
 * captions (review 2026-12-10). A word cut by the clip's end (more than half of it outside) is left out.
 */
/** How long after a wake phrase its request may start and still share its caption. */
export const WAKE_JOIN_S = 6;

export function inClip(w, inPoint, duration) {
  const end = inPoint + duration;
  return w.s >= inPoint - 1e-3 && w.s < end && (w.e <= end + 0.1 || (end - w.s) >= (w.e - w.s) / 2);
}

/** A clip's `speech` (source seconds) inside the clip, on the timeline: [{start, end}]. */
function clipSpeech(clip, duration) {
  const inn = clip.in ?? 0;
  return clip.speech.map(([a, b]) => [Math.max(a, inn), Math.min(b, inn + duration)]).filter(([a, b]) => b > a)
    .map(([a, b]) => ({ start: round(clip.at + a - inn), end: round(clip.at + b - inn) }));
}

/**
 * A take with spoken lines whose audio was never measured (no heard index): its captions would fall back to the
 * times the lines were requested, which lead the voice by 0.85-1.6 s (conformance check 2026-12-10, after a take
 * index lost its heard times). The compile refuses it instead of drifting; `os-cfg studio capture index` measures it.
 */
const lastWordOf = text => String(text ?? "").split(/\s+/).filter(Boolean).pop()?.replace(/[^\p{L}\p{N}'-]/gu, "") ?? null;

export function unheardTake(asset) {
  const take = asset?.facts?.take;
  if (!take || take.heard === true || asset?.facts?.hasAudio === false) return false;
  const says = (take.markList ?? []).filter(m => CAPTIONED_MARKS.includes(m.kind) && m.data?.text);
  return says.length > 0 && !says.some(m => Number.isFinite(m.data.heardAt));
}

/** A line's words spread over [from, until] by their length (a heard run has no word times of its own). */
// Words spread over a heard line by their length, with the pause a voice takes after a comma or a full stop counted
// in (as CaptionStyles.cueWords does): an even spread ran the karaoke ahead of a long request with three clauses
// (s05, preview 2026-12-10). The pause follows the word: its highlight ends when it is said.
const PAUSE_WEIGHT = w => (/[.!?]["')\]]*$/.test(w) ? 3 : /[,;:]["')\]]*$/.test(w) ? 2.5 : 0);
function spread(text, from, until) {
  const ws = String(text ?? "").split(/\s+/).filter(Boolean);
  const weight = w => w.length + 1 + PAUSE_WEIGHT(w);
  const total = ws.reduce((n, w) => n + weight(w), 0) || 1;
  let t = from;
  // the last word ends where the line was heard to end (no pause after it)
  const total2 = total - PAUSE_WEIGHT(ws[ws.length - 1] ?? "");
  return ws.map((w, i) => {
    const last = i === ws.length - 1;
    const d = (until - from) * weight(w) / total2, said = (until - from) * (w.length + 1) / total2;
    const o = { w, s: t, e: last ? until : t + said }; t += d; return o;
  });
}

export function takeLines(asset, inPoint, duration, seen = new Set(), audit = null) {
  // the person's lines, Spark's and the Assistant's replies (CAPTIONED_MARKS), in mark order (the audit keys follow it)
  const says = (asset?.facts?.take?.markList ?? []).filter(m => CAPTIONED_MARKS.includes(m.kind) && m.data?.text).sort((x, y) => x.v - y.v);
  const indexed = asset?.facts?.take?.heard === true || says.some(m => Number.isFinite(m.data.heardAt));
  const spoken = says.map((m, i) => {
    if (indexed && !Number.isFinite(m.data.heardAt)) return null;
    const from = m.data.heardAt ?? m.v;
    const pace = m.v + 0.8 + String(m.data.text).split(/\s+/).filter(Boolean).length / 2.6;
    const text = m.kind === "reply" ? spokenText(m.data.caption ?? m.data.text) : m.data.caption ?? m.data.text;
    const until = Math.min(m.data.heardUntil ?? Math.min(pace, says[i + 1]?.v ?? Infinity), from + lineLength(m.kind, m.kind === "reply" ? text : m.data.text));
    return { key: `${asset.id}#${i}`, kind: m.kind, from, until, text, words: String(m.data.text).split(/\s+/).filter(Boolean).length, heard: Number.isFinite(m.data.heardAt), ...(m.data.heardEstimated ? { estimated: true } : {}) };
  });
  const lines = [];
  for (let i = 0; i < spoken.length; i++) {
    const a = spoken[i], b = spoken[i + 1];
    if (!a) continue;
    if (b && a.kind === "say" && b.kind === "say" && a.words <= 2 && b.from - a.until < WAKE_JOIN_S) {
      // the wake word leads its request: one caption, shown only with the request
      const shown = Math.min(b.until, inPoint + duration) - Math.max(b.from, inPoint);
      if (shown > 0.3) lines.push({ key: b.key, from: a.from, until: b.until, heard: a.heard && b.heard, ...(a.estimated || b.estimated ? { estimated: true } : {}), joins: a.key, text: `${a.text.replace(/[.,!]*$/, "")}. ${b.text}`,
        timed: [...spread(`${a.text.replace(/[.,!]*$/, "")}.`, a.from, a.until).map(w => ({ ...w, joined: true })), ...spread(b.text, b.from, b.until)] });
      seen.add(a.key);
      i++;
      continue;
    }
    lines.push(a);
  }
  const out = [];
  for (const l of lines) {
    const start = Math.max(l.from, inPoint), end = Math.min(l.until, inPoint + duration);
    if (end - start <= 0.3 || seen.has(l.key)) continue;
    seen.add(l.key);
    // word times from the heard runs (the wake word's, then the request's), so a karaoke style lights each word as it is
    // said; spread evenly over the whole joined line, the request's words lit 1-1.6 s early (conformance check 2026-12-10)
    const words = (l.timed ?? spread(l.text, l.from, l.until)).filter(w => w.s >= start - 0.05 && w.s < end)
      .map(w => ({ w: w.w, s: round(w.s - start), e: round(Math.min(w.e, end) - start), ...(w.joined ? { joined: true } : {}) }));
    out.push({ start: round(start - inPoint), end: round(end - inPoint), text: l.text, ...(words.length ? { words } : {}) });
    if (audit) audit.push({ key: l.key, ...(l.joins ? { joins: l.joins } : {}), ...(l.estimated ? { estimated: true } : {}), text: l.text, heardFrom: round(l.from - inPoint), heardUntil: round(l.until - inPoint), measured: Boolean(l.heard), start: round(start - inPoint), end: round(end - inPoint) });
  }
  return out;
}

export function compile(state, registry, { formatId } = {}) {
  const problems = [];
  const timeline = resolveTimeline(state, registry);
  problems.push(...timeline.problems);
  state = timeline.state;
  const doc = state.document;
  const format = formatId ? doc.formats.find(f => f.id === formatId) : doc.formats[0];
  if (!format) throw new CompileError([`unknown format ${formatId}`]);
  const fps = doc.fps;
  const assets = new Map(state.assets.assets.map(a => [a.id, a]));
  const beats = new Map(state.structure.scenes.flatMap(s => s.beats.map(b => [b.id, b])));
  const override = state.presentation.overrides?.[format.id] ?? {};
  // The document's brand kit (engine/BrandKit.js), for templates that draw with it; absent = the AppMageOS kit.
  const brand = doc.style?.brandKit || doc.style?.brand ? resolveBrand(doc.style, { assets, problems }) : null;

  const layers = []; // bottom -> top
  const audio = [];
  const narrationCues = [];
  const spokenWords = [];
  const captionedSays = new Set(); // takeLines: each spoken line is captioned once, where it is first heard
  const takeCaptionClips = []; // take clips whose sound plays: captioned after all tracks, in timeline order
  const captionAudit = []; // where each caption line came from, for the caption audit (engine/CaptionAudit.js)
  const playedTakes = [];

  state.presentation.tracks.forEach((track, trackIndex) => {
    if (track.muted) return;
    const sorted = [...track.clips].sort((a, b) => a.at - b.at);
    for (let [clipIndex, clip] of sorted.entries()) {
      const asset = assetFor(clip.asset, assets);
      if (clip.asset && !asset && clip.asset.startsWith(LIBRARY_REF)) { problems.push(`clip ${clip.id}: library sound ${clip.asset.slice(LIBRARY_REF.length)} is not in the document yet (Studio imports it before a preview, render or check; os-cfg studio sound library lists the ids)`); continue; }
      if (clip.asset && !asset && !clip.asset.startsWith("asset:")) problems.push(`clip ${clip.id}: only asset: and library: references are renderable today (${clip.asset})`);
      if (asset?.stale) problems.push(`clip ${clip.id}: asset ${asset.id} is stale; regenerate it before rendering`);
      const duration = clipDuration(clip, asset, registry, problems);
      if (duration <= 0) continue;
      const base = { clipId: clip.id, trackId: track.id, trackIndex, at: clip.at, duration: round(duration) };

      if (track.kind === "composition") {
        // Per-format params (presentation.overrides[format].clips[clip].params), e.g. a
        // callout aimed at a different point in the vertical cut.
        const formatParams = override.clips?.[clip.id]?.params ?? {};
        clip = { ...clip, params: { ...(clip.params ?? {}), ...formatParams } };
        if (clip.asset) {
          // An agent-written HTML composition (asset kind "composition").
          if (asset?.kind !== "composition") { problems.push(`clip ${clip.id}: only composition assets (HTML) go on a composition track`); continue; }
          if (clip.duration === undefined) { problems.push(`clip ${clip.id}: a composition needs a duration`); continue; }
          layers.push({ ...base, type: "overlay", composition: asset.media, assetId: asset.id, params: clip.params ?? {} });
          continue;
        }
        const params = registry.parseParams(clip.template, clip.params);
        // A template that declares its own sound cues (clicks, whooshes, swells; clip seconds) carries them, for the
        // sound pass (sfx) and the music bed (swells).
        const cueFn = registry.get(clip.template)?.impl?.cues;
        const cues = cueFn ? cueFn({ params, duration: base.duration }) : null;
        layers.push({ ...base, type: "overlay", template: clip.template, params, ...(cues?.length ? { cues } : {}) });
        continue;
      }
      if (!asset?.media) { problems.push(`clip ${clip.id}: asset has no media`); continue; }

      if (track.kind === "video") {
        if (!["video", "image"].includes(asset.kind)) { problems.push(`clip ${clip.id}: ${asset.kind} asset on a video track`); continue; }
        // Per-format overrides (presentation.overrides[format].clips[clip]) let one
        // document reframe for wide, vertical and square outputs.
        const clipOverride = override.clips?.[clip.id] ?? {};
        const fit = clipOverride.fit ?? clip.fit ?? override.fit ?? "contain";
        const focus = clipOverride.focus ?? clip.focus ?? { x: 0.5, y: 0.5 };
        const motion = resolveMotion(clip, clipOverride, { format, duration, problems });
        const stage = compileStage(clip, clipOverride, { format, duration, asset, assets, problems }); // backdrop, device, tilt
        const filters = [];
        const soundFilters = []; // what the same effects do to the clip's own sound: it fades with its picture
        const hasAudio = asset.kind === "video" && asset.facts?.hasAudio === true;
        const preFilters = []; // effects on the recording itself, before the camera (redact)
        let handlesScale = false;
        const layerOptions = {};
        // A two-clip transition (engine/Transitions.js) when a media clip comes before it on this track.
        let transitionIn = null;
        const tp = clip.transitionIn ? registry.get(clip.transitionIn.plugin) : null;
        if (tp?.impl.transition && sorted.slice(0, clipIndex).some(c => c.asset)) {
          transitionIn = { plugin: clip.transitionIn.plugin, style: tp.impl.transition, params: registry.parseParams(clip.transitionIn.plugin, clip.transitionIn.params) };
        }
        for (const e of [...(clip.transitionIn && !transitionIn ? [clip.transitionIn] : []), ...clip.effects, ...track.effects]) {
          const p = registry.get(e.plugin);
          if (p.impl.layerOption) { layerOptions[p.impl.layerOption] = registry.parseParams(e.plugin, e.params); continue; } // e.g. motion-blur: shapes the camera stage
          if (!p.impl.video) { problems.push(`clip ${clip.id}: ${e.plugin} has no video implementation`); continue; }
          const params = registry.parseParams(e.plugin, e.params);
          // Effects work on the clip's own content size (its box), not the whole frame.
          (p.impl.preCamera ? preFilters : filters).push(...p.impl.video({ params, duration, fps, width: motion?.content.w ?? format.width, height: motion?.content.h ?? format.height }));
          if (hasAudio && p.impl.audio) soundFilters.push(...p.impl.audio({ params, duration }));
          if (p.impl.handlesScale) handlesScale = true;
        }
        // Lines spoken in the recording (`say` and `spark` marks) caption the clip that plays them (below, in timeline order).
        if ((clip.volume ?? 1) > 0) takeCaptionClips.push({ clip, asset, duration, order: 0 });
        layers.push({ ...base, type: "media", mediaKind: asset.kind, media: asset.media, in: clip.in ?? 0, filters, ...(preFilters.length ? { preFilters } : {}), handlesScale, fit, focus,
          ...(motion ? { motion } : {}), ...(stage ? { stage } : {}), ...layerOptions, ...(transitionIn ? { transitionIn, sourceDuration: asset.facts?.duration ?? null } : {}),
          hasAudio, volume: clip.volume ?? 1, ...(soundFilters.length ? { soundFilters } : {}), ...(clip.music ? { music: true } : {}),
          // a take's own voices (the person, the Assistant), levelled with the narration (render/DialogueLevel.js)
          ...(asset.facts?.take ? { take: true } : {}), ...(clip.speech ? { speech: clipSpeech(clip, duration) } : {}) });
        continue;
      }

      // audio track
      if (!["audio", "video"].includes(asset.kind)) { problems.push(`clip ${clip.id}: ${asset.kind} asset on an audio track`); continue; }
      const filters = [];
      let duck = null;
      const design = [];
      for (const e of [...clip.effects, ...track.effects]) {
        const p = registry.get(e.plugin);
        const params = registry.parseParams(e.plugin, e.params);
        if (e.plugin === "duck") { duck = params; continue; }
        if (p.impl.design) { design.push({ kind: p.impl.design, plugin: e.plugin, params }); continue; } // timeline-aware (bed): resolved below
        if (!p.impl.audio) { problems.push(`clip ${clip.id}: ${e.plugin} has no audio implementation`); continue; }
        filters.push(...p.impl.audio({ params, duration }));
      }
      const role = track.role ?? "sfx";
      // levelAt: where a dialogue level gain goes in `filters` (render/DialogueLevel.js): after the clip's own effects,
      // before the sound design's and regions' gain, so a deliberate region level is never levelled away
      audio.push({ ...base, role, media: asset.media, in: clip.in ?? 0, volume: clip.volume ?? 1, loop: Boolean(clip.loop), filters, levelAt: filters.length, duck, ...(clip.music ? { music: true } : {}),
        ...(asset.facts?.take ? { take: true } : {}), ...(clip.speech ? { speech: clipSpeech(clip, duration) } : {}), ...(design.length ? { design } : {}), ...(clip.loop && (clip.until || clip.duration !== undefined) ? { untilSet: true } : {}) });

      if (role === "narration" && Array.isArray(asset.facts?.words)) {
        // the spoken words on the timeline, for graphics that appear as the narrator names their item (resolveSpokenCues)
        for (const w of asset.facts.words) if (inClip(w, clip.in ?? 0, duration)) spokenWords.push({ w: w.w, at: round(clip.at + w.s - (clip.in ?? 0)) });
      }
      // A take's own sound on an audio track (a voice-only twin of a muted take clip) captions through the same
      // once-per-line rule as the take's video clips; its own params.text would caption the line a second time
      // ("Hey AppMage. And back to Orion." twice, review 2026-12-10).
      if (asset.facts?.take) { if (clip.caption !== false && (clip.volume ?? 1) > 0) takeCaptionClips.push({ clip, asset, duration, order: 1 }); continue; }
      if (role === "narration" && clip.caption !== false && ["narration", "all"].includes(state.presentation.captions.from)) {
        const text = clip.params?.text ?? asset.facts?.captionText ?? (clip.beat ? beats.get(clip.beat)?.narration : undefined) ?? asset.facts?.text;
        // On-screen wording that differs from what was spoken (params.text) is re-timed over the measured phrases;
        // the spoken words' timings would put the spoken form back on screen.
        const override = text !== undefined && asset.facts?.text !== undefined && text !== asset.facts.text;
        const timed = override
          ? (Array.isArray(asset.facts?.phrases) ? estimateWords(text, asset.facts.phrases) : null)
          : asset.facts?.words;
        const words = Array.isArray(timed)
          ? timed.filter(w => inClip(w, clip.in ?? 0, duration)).map(w => ({ ...w, s: w.s - (clip.in ?? 0), e: Math.min(duration, w.e - (clip.in ?? 0)) }))
          : null;
        if (text || words?.length) {
          narrationCues.push(...makeCues(text, clip.at, duration, words));
          captionAudit.push({ kind: "narration", clip: clip.id, asset: asset.id, text: text ?? words.map(w => w.w).join(" "), start: round(clip.at + (words?.[0]?.s ?? 0)),
            end: round(clip.at + (words?.length ? words[words.length - 1].e : duration)), lastWord: lastWordOf(text ?? asset.facts?.text), shownWords: words?.map(w => w.w) ?? null });
        }
      }
    }
  });

  // Lines spoken in takes: each once, from the first clip (by time, then video before audio) whose sound plays it.
  if (["takes", "all"].includes(state.presentation.captions.from)) {
    const unheard = new Set();
    const sorted = takeCaptionClips.sort((a, b) => a.clip.at - b.clip.at || a.order - b.order);
    // A line said across a cut between two clips that play the take on without a break (the next clip starts where
    // this one ends in the take, and within 0.6 s of it on the timeline, where a transition overlaps) is one line: captioned whole from the first clip. "And back to
    // Orion." lost "Orion." to such a cut (preview 2026-12-10).
    const reach = (c) => {
      let end = c.duration;
      for (let moved = true; moved;) {
        moved = false;
        for (const n of sorted) {
          if (n.asset.id !== c.asset.id || n === c) continue;
          if (Math.abs(n.clip.at - (c.clip.at + end)) < 0.6 && Math.abs((n.clip.in ?? 0) - ((c.clip.in ?? 0) + end)) < 0.05) { end += n.duration; moved = true; }
        }
      }
      return end;
    };
    for (const entry of sorted) {
      const { clip, asset } = entry;
      const duration = reach(entry);
      if (unheardTake(asset)) {
        if (!unheard.has(asset.id)) problems.push(`clip ${clip.id}: take ${asset.id} has spoken lines but no heard times (its audio was not measured), so its captions would run early; run os-cfg studio capture index`);
        unheard.add(asset.id);
        continue;
      }
      const rows = [];
      for (const line of takeLines(asset, clip.in ?? 0, duration, captionedSays, rows)) narrationCues.push(...makeCues(line.text, clip.at + line.start, line.end - line.start, line.words ?? null));
      for (const r of rows) captionAudit.push({ kind: "take", clip: clip.id, asset: asset.id, key: r.key, ...(r.joins ? { joins: r.joins } : {}), ...(r.estimated ? { estimated: true } : {}), text: r.text, measured: r.measured,
        start: round(clip.at + r.start), end: round(clip.at + r.end), heardFrom: round(clip.at + r.heardFrom), heardUntil: round(clip.at + r.heardUntil) });
      playedTakes.push({ clip: clip.id, asset, inPoint: clip.in ?? 0, at: clip.at, duration: entry.duration });
    }
  }

  // The narrator-context rule: a template list item with a `cue` (a phrase of the narration) appears as the narrator
  // says it; its `at` (clip seconds) is set from the spoken word timings, and the template's sound cues follow.
  resolveSpokenCues(layers, spokenWords, registry);

  // Two-clip transitions: tail/head layers over the span; the clips themselves are unchanged.
  let transitions = [];
  if (layers.some(l => l.transitionIn)) {
    // the outgoing clip needs its handle length too
    const mediaDuration = new Map(state.assets.assets.map(a => [a.media, a.facts?.duration ?? null]));
    for (const l of layers) if (l.type === "media" && l.sourceDuration === undefined) l.sourceDuration = mediaDuration.get(l.media) ?? null;
    const t = expandTransitions(layers, { format, fps });
    problems.push(...t.problems);
    layers.splice(0, layers.length, ...t.layers);
    transitions = t.transitions;
  }

  let captionOneLine = [];
  if (state.presentation.captions.from !== "none" && state.presentation.captions.burnIn) {
    // A caption style re-cuts the cues for its look and this frame shape (engine/CaptionStyles.js).
    const style = state.presentation.captions.style;
    const template = style && (state.presentation.captions.template ?? "captions") === "captions" ? CAPTION_STYLES[style].template : state.presentation.captions.template ?? "captions";
    const position = override.captions?.position ?? "bottom";
    captionOneLine = layers.filter(l => l.type === "overlay" && l.template && registry.has(l.template) && registry.get(l.template).impl?.captions === "one-line").map(l => [l.at, l.at + l.duration]);
    const oneLine = layers.filter(l => l.type === "overlay" && l.template && registry.has(l.template) && registry.get(l.template).impl?.captions === "one-line").map(l => [l.at, l.at + l.duration]);
    (style ? styleCues(narrationCues, style, format, { oneLine }) : narrationCues).forEach((cue, i) => {
      layers.push({ clipId: `caption-${i + 1}`, trackId: "captions", trackIndex: Number.MAX_SAFE_INTEGER, at: cue.start, duration: round(cue.end - cue.start),
        type: "overlay", template, params: registry.parseParams(template, { text: cue.text, words: cue.words, position }) });
    });
  }

  // Director highlights (engine/Highlights.js): each mark of a clip's `highlight` effect becomes an overlay that follows its camera.
  const notes = [];
  expandHighlights(layers, state, registry, { format, fps, assets, problems, notes });

  // Overlays over a screen recording keep clear of its panel (engine/SafeArea.js): studio.frame.safe in the page.
  applySafeAreas(layers, assets, format);

  // a loop with its own length (until a clip, or a duration: a phone ringing for 6 s) counts; one that fills does not
  const timed = [...layers, ...audio.filter(a => !a.loop || a.untilSet)];
  const ends = (timed.length ? timed : audio).map(l => l.at + l.duration); // music alone: as long as it is
  const duration = round(state.presentation.duration ?? (ends.length ? Math.max(...ends) : 0));
  if (duration <= 0) problems.push("the timeline is empty");
  if (problems.length) throw new CompileError(problems);

  // Timeline scenes: resolved to seconds on the compiled timeline, frame-snapped by the renderer.
  const clipStarts = new Map(state.presentation.tracks.flatMap(t => t.clips.map(c => [c.id, c.at])));
  const scenes = [];
  for (const scene of state.presentation.scenes ?? []) {
    let start = scene.at;
    if (scene.start) {
      if (!clipStarts.has(scene.start.clip)) { problems.push(`scene ${scene.id}: starts at unknown clip ${scene.start.clip}`); continue; }
      start = round(Math.max(0, clipStarts.get(scene.start.clip) + (scene.start.offset ?? 0)));
    }
    if (scenes.some(s => s.id === scene.id)) problems.push(`scene ${scene.id}: id is used twice`);
    if (duration > 0 && start >= duration) problems.push(`scene ${scene.id}: starts at ${start} s, at or after the end of the timeline (${duration} s)`);
    scenes.push({ id: scene.id, start, ...(scene.title ? { title: scene.title } : {}), shared: Boolean(scene.shared), ...(scene.music ? { music: scene.music } : {}) });
  }
  scenes.sort((a, b) => a.start - b.start);
  if (problems.length) throw new CompileError(problems);

  // Loops fill to the end of the timeline, unless `until` ends them (a bed looping to a chapter's last clip) or the
  // clip sets its own duration (a ring that repeats for as long as the clip).
  for (const a of audio) if (a.loop && !a.untilSet) a.duration = round(duration - a.at);

  // Track regions (engine/Regions.js), once every place is known; then the sound design (render/AudioDesign.js): beds
  // follow the narration and chapter cards, and carry each region's gain terms.
  const plan = {
    documentId: doc.id, title: doc.title, locale: doc.style?.locale ?? "en",
    format: { id: format.id, width: format.width, height: format.height }, fps, duration,
    layers: layers.sort((a, b) => a.trackIndex - b.trackIndex || a.at - b.at),
    audio, cues: narrationCues, scenes, captionAudit: { lines: captionAudit, playedTakes: playedTakes.map(p => ({ clip: p.clip, asset: p.asset.id, at: p.at, inPoint: p.inPoint, duration: p.duration })), oneLine: captionOneLine },
    ...(transitions.length ? { transitions } : {}),
    ...(brand ? { brand } : {}),
    ...(notes.length ? { notes } : {}),
  };
  applyRegions(plan, state, registry, { assets, problems });
  plan.cues = [...plan.cues, ...typedCues(plan.layers)].sort((a, b) => a.start - b.start);
  if (problems.length) throw new CompileError(problems);
  return applySoundDesign(plan);
}

/** Captions typed by hand (a caption clip on a track) as cues, so the caption files have them. One a region hides is left out. */
function typedCues(layers) {
  return layers.filter(l => l.type === "overlay" && l.trackId !== "captions" && (l.template === "captions" || /^caption-/.test(l.template ?? "")))
    .map(l => ({ start: l.at, end: round(l.at + l.duration), text: String(l.params?.text ?? "").replace(/\s+/g, " ").trim(), typed: true, off: l.off ?? [] }))
    .filter(c => c.text && !c.off.some(([s, e]) => (c.start + c.end) / 2 >= s && (c.start + c.end) / 2 < e))
    .map(({ off, ...cue }) => cue);
}

/** SubRip text for cues. */
export function toSrt(cues) {
  const ts = s => {
    const ms = Math.round(s * 1000);
    const h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60, sec = Math.floor(ms / 1000) % 60, r = ms % 1000;
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")},${String(r).padStart(3, "0")}`;
  };
  return cues.map((c, i) => `${i + 1}\n${ts(c.start)} --> ${ts(c.end)}\n${c.text}\n`).join("\n");
}

/** WebVTT text for cues (the same cues as the SRT; players and the web take this one). */
export function toVtt(cues) {
  const ts = s => {
    const ms = Math.round(s * 1000);
    const h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60, sec = Math.floor(ms / 1000) % 60, r = ms % 1000;
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}.${String(r).padStart(3, "0")}`;
  };
  return `WEBVTT\n\n${cues.map((c, i) => `${i + 1}\n${ts(c.start)} --> ${ts(c.end)}\n${c.text}\n`).join("\n")}`;
}

const even = v => Math.max(2, Math.round(v / 2) * 2);

/**
 * Transform, keyframes and camera for one media clip, or null when the clip
 * simply fills the frame (the common case keeps its simple render path).
 * The content is rendered once at its largest keyframed box size and scaled
 * down from there, so motion never upscales; `content` is that pixel size.
 */
export function resolveMotion(clip, clipOverride, { format, duration, problems }) {
  const transform = { ...(clip.transform ?? {}), ...(clipOverride.transform ?? {}) };
  const keyframes = clipOverride.keyframes ?? clip.keyframes ?? [];
  const camera = clipOverride.camera ?? clip.camera ?? [];
  if (!Object.keys(transform).length && !keyframes.length && !camera.length) return null;

  const box = transform.box ?? { x: 0, y: 0, w: 1, h: 1 };
  const boxes = [box, ...keyframes.filter(k => k.box).map(k => k.box)];
  const maxW = Math.max(...boxes.map(b => b.w)), maxH = Math.max(...boxes.map(b => b.h));
  const aspect = b => (b.w * format.width) / (b.h * format.height);
  if (boxes.some(b => Math.abs(aspect(b) / aspect(boxes[0]) - 1) > 0.01)) {
    problems.push(`clip ${clip.id}: keyframed boxes change shape (aspect ratio), so the clip would stretch; keep w/h proportional`);
  }
  for (const k of [...keyframes, ...camera]) {
    if (k.t > duration + 1e-6) problems.push(`clip ${clip.id}: keyframe at ${k.t}s is after the clip ends (${Number(duration.toFixed(3))}s)`);
  }
  const content = { w: even(maxW * format.width), h: even(maxH * format.height) };
  const radius = transform.radius ? Math.round(transform.radius * Math.min(content.w, content.h)) : 0;
  const shadow = transform.shadow
    ? { sigma: Math.max(0.5, transform.shadow.blur * format.height), opacity: transform.shadow.opacity, dy: Math.round(transform.shadow.y * format.height) }
    : null;
  return {
    box, content, radius, shadow,
    opacity: transform.opacity ?? 1,
    keyframes: [...keyframes].sort((a, b) => a.t - b.t),
    camera: [...camera].sort((a, b) => a.t - b.t),
    maxBox: { w: maxW, h: maxH },
  };
}
