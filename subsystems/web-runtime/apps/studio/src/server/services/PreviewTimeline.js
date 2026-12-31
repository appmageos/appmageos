// What the read-only timeline needs beyond the compiled plan (Studio UI spec §8 Phase 3 v0, §10.1): each track's kind
// and role (lanes are derived from them, never stored), each clip's label, anchors and take marks, the document's
// markers, and the cheap pictures: a filmstrip sprite per take and waveform peaks per sound source. Clip times are
// NOT here: the timeline places every clip at its compiled time from plan.layers / plan.audio, so it shows what a
// render encodes.
//
// Sprites and peaks are server-made once per source (content-addressed by the asset's sha) and served on the live
// preview route like proxies: `timeline/sprite-<sha>.jpg`, `timeline/peaks-<sha>.json`, made when first asked for.
// The timeline never decodes video in the page.
import path from "node:path";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { ensureDir } from "@appmage/app-sdk/server";
import { runProcess } from "../render/MediaProbe.js";

export const SPRITE = { w: 160, h: 90, cols: 10, maxFrames: 240, minInterval: 1 };
export const PEAKS_RATE = 50;          // peak bins per second
const PEAKS_SAMPLE_RATE = 4000;        // decoded mono rate; 80 samples per bin
const MAX_MARKS_PER_CLIP = 200;
const round3 = v => Math.round(v * 1000) / 1000;

/** The sprite grid for a source of `duration` seconds: one frame every `interval` s (at least 1 s, at most 240 frames). */
export function spriteLayout(duration) {
  const d = Math.max(0.001, Number(duration) || 0);
  const interval = round3(Math.max(SPRITE.minInterval, d / SPRITE.maxFrames));
  const count = Math.max(1, Math.ceil(d / interval));
  const cols = Math.min(SPRITE.cols, count);
  return { interval, count, cols, rows: Math.ceil(count / cols), w: SPRITE.w, h: SPRITE.h };
}

const shortSha = sha => String(sha).replace(/[^A-Za-z0-9]/g, "").slice(0, 24);

function clipLabel(clip, asset) {
  const p = clip.params ?? {};
  const text = [p.title, p.text, p.label, p.heading].find(v => typeof v === "string" && v.trim());
  if (clip.template) return text ? `${clip.template}: ${text}` : clip.template;
  // an asset added without a name of its own is known by its file's name
  return text ?? (/^a-[0-9a-f]{12}$/.test(asset?.id ?? "") ? asset.facts?.sourceName : null) ?? asset?.id ?? clip.id;
}

function anchorOf(clip) {
  const a = {};
  if (clip.after) a.after = clip.after.clip;
  if (clip.with) a.with = clip.with.clip;
  if (clip.until) a.until = clip.until.clip;
  if (clip.in && typeof clip.in === "object") a.in = clip.in.mark;
  if (clip.out && typeof clip.out === "object") a.out = clip.out.mark;
  if (clip.beat) a.beat = clip.beat;
  return Object.keys(a).length ? a : null;
}

/**
 * The timeline facts of a compiled plan. `state` is the document as written (anchors unresolved); `plan` the compiled
 * plan, whose layers/audio carry each clip's resolved `at`, `in` and `duration`.
 */
export function timelineInfo(state, plan) {
  const assets = new Map((state.assets?.assets ?? []).map(a => [a.id, a]));
  const assetOf = clip => (clip.asset?.startsWith("asset:") ? assets.get(clip.asset.slice(6)) ?? null : null);
  const tracks = (state.presentation?.tracks ?? []).map(t => ({ id: t.id, kind: t.kind, role: t.role ?? null, muted: Boolean(t.muted) }));
  const placed = new Map([...(plan.layers ?? []), ...(plan.audio ?? [])].map(l => [l.clipId, l]));
  const clips = {};
  for (const track of state.presentation?.tracks ?? []) {
    for (const clip of track.clips ?? []) {
      const asset = assetOf(clip);
      const info = { label: clipLabel(clip, asset), ...(asset ? { asset: asset.id } : {}) };
      const anchor = anchorOf(clip);
      if (anchor) info.anchor = anchor;
      if (asset?.stale) info.stale = true;
      const marks = asset?.facts?.take?.markList;
      const l = placed.get(clip.id);
      if (Array.isArray(marks) && l) {
        const from = l.in ?? 0, to = from + l.duration;
        info.marks = marks.filter(m => typeof m.v === "number" && m.v >= from && m.v <= to).slice(0, MAX_MARKS_PER_CLIP)
          .map(m => ({ t: round3(l.at + m.v - from), kind: m.kind, label: m.label ?? "" }));
      }
      clips[clip.id] = info;
    }
  }
  const markers = (state.presentation?.markers ?? []).map(m => ({ id: m.id, at: m.at, label: m.label ?? "", ...(m.color ? { color: m.color } : {}) }));
  return { tracks, clips, markers };
}

/**
 * Sprite and peaks entries for the plan's sources, and their serve map entries (made on first request).
 * @returns {{ sprites: object, peaks: object, serve: Array<[string, object]> }}
 */
export function timelineMedia({ plan, assetsByMedia, mediaShas, cacheDir, resolveMedia, ffmpeg }) {
  const sprites = {}, peaks = {}, serve = [];
  const dir = path.join(cacheDir, "timeline");
  for (const rel of new Set((plan.layers ?? []).filter(l => l.type === "media").map(l => l.media))) {
    const asset = assetsByMedia.get(rel);
    if (asset?.kind !== "video" || !(asset.facts?.duration > 0)) continue;
    const layout = spriteLayout(asset.facts.duration);
    const file = path.join(dir, `sprite-${shortSha(mediaShas.get(rel))}-${layout.interval}.jpg`);
    const url = `timeline/${path.basename(file)}`;
    sprites[rel] = { url, ...layout };
    serve.push([url, { file, make: () => makeSprite(ffmpeg, resolveMedia(rel), file, layout) }]);
  }
  const sounding = [...(plan.audio ?? []), ...(plan.layers ?? []).filter(l => l.type === "media" && l.hasAudio)];
  for (const rel of new Set(sounding.map(a => a.media))) {
    const asset = assetsByMedia.get(rel);
    if (!asset || !["video", "audio"].includes(asset.kind)) continue;
    const file = path.join(dir, `peaks-${shortSha(mediaShas.get(rel))}.json`);
    const url = `timeline/${path.basename(file)}`;
    peaks[rel] = { url, rate: PEAKS_RATE };
    serve.push([url, { file, make: () => makePeaks(ffmpeg, resolveMedia(rel), file) }]);
  }
  return { sprites, peaks, serve };
}

/** One JPEG grid of small frames, one every `interval` s, row by row. */
export async function makeSprite(ffmpeg, src, out, layout) {
  await ensureDir(path.dirname(out));
  const tmp = `${out}.tmp-${process.pid}.jpg`;
  const vf = `fps=1/${layout.interval},scale=${layout.w}:${layout.h}:force_original_aspect_ratio=decrease,pad=${layout.w}:${layout.h}:(ow-iw)/2:(oh-ih)/2,tile=${layout.cols}x${layout.rows}`;
  try {
    const r = await runProcess(ffmpeg, ["-hide_banner", "-nostdin", "-y", "-loglevel", "error", "-i", src, "-an", "-vf", vf, "-frames:v", "1", "-q:v", "5", tmp]);
    if (r.code !== 0) throw new Error(r.stderr.trim().slice(-300) || `ffmpeg exited ${r.code}`);
    await rename(tmp, out);
  } finally { await rm(tmp, { force: true }); }
}

/** Peak levels 0..255 per 1/PEAKS_RATE s of a source's sound (mono), as JSON {rate, duration, peaks}. */
export async function makePeaks(ffmpeg, src, out) {
  await ensureDir(path.dirname(out));
  const pcm = `${out}.tmp-${process.pid}.pcm`;
  try {
    const r = await runProcess(ffmpeg, ["-hide_banner", "-nostdin", "-y", "-loglevel", "error", "-i", src, "-vn", "-ac", "1", "-ar", String(PEAKS_SAMPLE_RATE), "-f", "s16le", pcm]);
    if (r.code !== 0) throw new Error(r.stderr.trim().slice(-300) || `ffmpeg exited ${r.code}`);
    const body = peaksFromPcm(await readFile(pcm));
    await writeFile(`${out}.tmp`, JSON.stringify(body));
    await rename(`${out}.tmp`, out);
  } finally { await rm(pcm, { force: true }); await rm(`${out}.tmp`, { force: true }); }
}

/** Little-endian signed 16-bit mono samples at PEAKS_SAMPLE_RATE -> {rate, duration, peaks: 0..255 per bin}. */
export function peaksFromPcm(buf) {
  const per = PEAKS_SAMPLE_RATE / PEAKS_RATE;
  const samples = Math.floor(buf.length / 2);
  const bins = Math.ceil(samples / per);
  const peaks = new Array(bins).fill(0);
  for (let i = 0; i < samples; i++) {
    const v = Math.abs(buf.readInt16LE(i * 2));
    const b = Math.floor(i / per);
    if (v > peaks[b]) peaks[b] = v;
  }
  // a square-root curve so quiet speech still shows; 0..255 keeps the file small
  return { rate: PEAKS_RATE, duration: round3(samples / PEAKS_SAMPLE_RATE), peaks: peaks.map(p => Math.round(255 * Math.sqrt(Math.min(1, p / 32767)))) };
}
