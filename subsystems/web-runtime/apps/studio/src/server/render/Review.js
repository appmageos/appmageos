// Render review (spec §8.3 "measured, not assumed"): what an editor would catch by watching, measured so an agent
// can act on it. Media checks come from ffmpeg (black, frozen picture, silence) on the finished file; timeline
// checks come from the compiled plan (overlays fighting for the screen, long stretches without narration). Every
// finding names the clip on screen at that moment, so the fix is obvious. Pure parsing here; the service runs ffmpeg.

import os from "node:os";
import { readFile, writeFile } from "node:fs/promises";

const r2 = v => Math.round(v * 100) / 100;

/** Decoder threads for review passes: half the machine (2..8); two threads took ~40 s on a 4-minute render. */
export function decodeThreads(cpus = os.cpus().length) {
  return Math.max(2, Math.min(8, Math.floor(cpus / 2)));
}

/**
 * The measurement pass (black, frozen picture, silence) over a finished render, kept in `cacheFile`: a render file
 * never changes, so a second review (after editing findings away, or after an RPC deadline) does not decode it again.
 * Returns `{ code, stderr, cached }`; a failed pass is not kept.
 */
export async function measureRender({ file, cacheFile, run, threads = decodeThreads() }) {
  if (cacheFile) {
    const kept = await readFile(cacheFile, "utf8").catch(() => null);
    if (kept) return { code: 0, stderr: kept, cached: true };
  }
  const probe = await run("ffmpeg", ["-hide_banner", "-nostats", "-threads", String(threads), "-i", file,
    "-vf", "fps=10,scale=320:-2,blackdetect=d=0.3:pix_th=0.06:pic_th=0.97,freezedetect=n=0.003:d=1.5",
    "-af", "silencedetect=n=-45dB:d=1.5", "-f", "null", "-"]);
  if (probe.code === 0 && cacheFile) await writeFile(cacheFile, String(probe.stderr)).catch(() => {});
  return { code: probe.code, stderr: probe.stderr, cached: false };
}

/**
 * Work that may outlast an RPC deadline (decoding a long render): started once per `key` and kept in `inflight`,
 * waited on for at most `waitMs`. Returns `{ pending: false, value }` when done, or `{ pending: true }` while it
 * still runs -- the next call with the same key joins it instead of starting another decode. A failure is thrown
 * and forgotten, so a later call starts afresh.
 */
export async function boundedWork({ key, inflight, start, waitMs }) {
  let work = inflight.get(key);
  if (!work) {
    work = { done: false, value: undefined, error: null };
    work.promise = Promise.resolve().then(start).then(
      (value) => { work.done = true; work.value = value; },
      (error) => { work.done = true; work.error = error ?? new Error("failed"); });
    inflight.set(key, work);
  }
  let timer;
  await Promise.race([work.promise, new Promise((resolve) => { timer = setTimeout(resolve, waitMs); })]);
  clearTimeout(timer);
  if (!work.done) return { pending: true };
  inflight.delete(key);
  if (work.error) throw work.error;
  return { pending: false, value: work.value };
}

/** Intervals from ffmpeg detector logs: blackdetect, freezedetect or silencedetect. */
export function parseIntervals(stderr, kind) {
  const text = String(stderr);
  const out = [];
  if (kind === "black") {
    for (const m of text.matchAll(/black_start:\s*([\d.]+)\s+black_end:\s*([\d.]+)/g)) out.push({ s: Number(m[1]), e: Number(m[2]) });
    return out;
  }
  const [startKey, endKey] = kind === "freeze" ? ["freeze_start", "freeze_end"] : ["silence_start", "silence_end"];
  let open = null;
  for (const m of text.matchAll(new RegExp(`(${startKey}|${endKey}):\\s*(-?[\\d.]+)`, "g"))) {
    if (m[1] === startKey) open = Math.max(0, Number(m[2]));
    else if (open !== null) { out.push({ s: open, e: Number(m[2]) }); open = null; }
  }
  if (open !== null) out.push({ s: open, e: null }); // runs to the end
  return out;
}

/** The base (video track) clip and the overlays on screen at time t. */
export function onScreen(plan, t) {
  const live = plan.layers.filter(l => t >= l.at - 1e-6 && t < l.at + l.duration - 1e-6);
  const media = live.filter(l => l.type === "media").at(-1);
  return { clip: media?.clipId ?? null, overlays: live.filter(l => l.type === "overlay" && l.trackId !== "captions").map(l => l.clipId) };
}

// Transitions cover the cut and whatever is next to it on purpose.
// The brand kit's cards (STUDIO-present) are full-frame cards like the plain ones.
const TRANSITIONS = new Set(["wipe", "chapter", "dip", "brand-chapter", "light-sweep", "logo-wipe"]);
const FULL_FRAME = new Set(["kinetic-title", "title-card", "feature-list", "end-card", "logo-reveal", "brand-title", "brand-cards", "brand-end-card", ...TRANSITIONS]);
// Overlays that draw on the shot itself rather than labelling it: the synthetic cursor (os-cfg studio cursor) sits
// over everything by design, so it never "fights" a label for the screen.
const DRAWN_ON_SHOT = layer => layer.trackId === "cursor";

// Pacing: a viewer needs a moment to see a shot before it moves, moves they can follow, and time to read.
// Shared with planners that write camera keys (AutoZoom), so what they plan passes review.
export const PACING = { settle: 0.8, minShot: 2.5, maxZoomRate: 0.7, maxPanRate: 0.3, softZoom: 1.8, readBase: 1.2, wordsPerSecond: 3 };

/**
 * @param {object} plan compiled plan of the reviewed document
 * @param {{black: Array, freeze: Array, silence: Array, duration: number, anchors?: Array}} media detector intervals, and
 *   narration placements to hold to their scene ([{clip, target}] from `with` on narration clips)
 * @returns {{warnings: Array, info: Array}} findings: {kind, at, until, clip, message}
 */
export function reviewFindings(plan, media) {
  const warnings = [], info = [];
  const D = media.duration ?? plan.duration;
  const where = t => { const o = onScreen(plan, t); return o.clip ? `during clip ${o.clip}` : o.overlays.length ? `during ${o.overlays.join(", ")}` : "with nothing on screen"; };
  const fullFrameAt = t => plan.layers.some(l => l.type === "overlay" && FULL_FRAME.has(l.template) && t >= l.at && t < l.at + l.duration);

  for (const b of media.black ?? []) {
    const len = b.e - b.s;
    if (len < 0.3) continue;
    (len >= 0.6 ? warnings : info).push({ kind: "black", at: r2(b.s), until: r2(b.e), clip: onScreen(plan, b.s).clip, message: `black picture for ${r2(len)} s ${where(b.s)}` });
  }
  for (const f of media.freeze ?? []) {
    const e = f.e ?? D, len = e - f.s;
    const mid = (f.s + e) / 2;
    if (fullFrameAt(mid)) continue; // a title or end card holding still is intended
    const clip = onScreen(plan, mid).clip;
    (len >= 2.5 && clip ? warnings : info).push({ kind: "frozen", at: r2(f.s), until: r2(e), clip,
      message: `picture does not change for ${r2(len)} s ${where(mid)}${clip ? " (a loading screen or idle app? trim the clip's in/out or cut sooner)" : ""}` });
  }
  for (const s of media.silence ?? []) {
    const e = s.e ?? D, len = e - s.s;
    if (len >= 1.5) warnings.push({ kind: "silent", at: r2(s.s), until: r2(e), clip: onScreen(plan, s.s).clip, message: `no audible sound for ${r2(len)} s ${where(s.s)}` });
  }

  // Overlays fighting for the screen: two non-caption overlays at once, unless one is a full-frame transition.
  const overlays = plan.layers.filter(l => l.type === "overlay" && l.trackId !== "captions");
  const labels = overlays.filter(l => !DRAWN_ON_SHOT(l));
  for (let i = 0; i < labels.length; i++) {
    for (let j = i + 1; j < labels.length; j++) {
      const a = labels[i], b = labels[j];
      const s = Math.max(a.at, b.at), e = Math.min(a.at + a.duration, b.at + b.duration);
      if (e - s < 0.3) continue;
      if (TRANSITIONS.has(a.template) || TRANSITIONS.has(b.template)) continue;
      warnings.push({ kind: "overlap", at: r2(s), until: r2(e), clip: null, message: `${a.clipId} (${a.template ?? "composition"}) and ${b.clipId} (${b.template ?? "composition"}) are on screen together for ${r2(e - s)} s` });
    }
  }

  // A label or callout that outlives its scene: it describes the previous shot while the next one plays.
  const mediaLayers = plan.layers.filter(l => l.type === "media").sort((x, y) => x.at - y.at);
  // A scene is a run of back-to-back clips from the same recording (one continuous take cut into shots):
  // a line or label that continues from one of those shots into the next is still on its scene.
  const sceneEnd = host => {
    let end = host.at + host.duration;
    for (const m of mediaLayers) {
      if (m.at > end + 0.05) break;
      if (m !== host && host.media && m.at >= host.at && m.media === host.media && m.at <= end + 0.05) end = Math.max(end, m.at + m.duration);
    }
    return end;
  };
  for (const o of labels.filter(l => !FULL_FRAME.has(l.template))) {
    const host = mediaLayers.filter(m => o.at >= m.at - 1e-6 && o.at < m.at + m.duration - 1e-6).at(-1);
    if (!host) continue;
    const end = sceneEnd(host), over = o.at + o.duration - end;
    if (over >= 0.3 && mediaLayers.some(m => m !== host && m.at >= end - 0.05 && m.at < o.at + o.duration))
      warnings.push({ kind: "outlives-scene", at: r2(end), until: r2(o.at + o.duration), clip: o.clipId, message: `${o.clipId} (${o.template ?? "composition"}) stays ${r2(over)} s into the next clip after ${host.clipId} ends; place it with: {clip: "${host.clipId}"} and shorten it` });
  }

  // Narration lines talking over each other, or still talking about a scene after it has gone.
  const lines = plan.audio.filter(a => a.role === "narration").sort((x, y) => x.at - y.at);
  for (let i = 1; i < lines.length; i++) {
    const prev = lines[i - 1], cur = lines[i], over = prev.at + prev.duration - cur.at;
    if (over > 0.05) warnings.push({ kind: "narration-overlap", at: r2(cur.at), until: r2(prev.at + prev.duration), clip: cur.clipId, message: `${cur.clipId} starts while ${prev.clipId} is still speaking (${r2(over)} s); add after: {clip: "previous", gap: 0.25}` });
  }
  for (const { clip: id, target: tid } of media.anchors ?? []) {
    const clip = lines.find(l => l.clipId === id), target = mediaLayers.find(m => m.clipId === tid);
    if (!clip || !target) continue;
    const end = sceneEnd(target), late = clip.at + clip.duration - end;
    if (late > 0.5) warnings.push({ kind: "narration-outlives-scene", at: r2(end), until: r2(clip.at + clip.duration), clip: clip.clipId, message: `${clip.clipId} is placed with ${target.clipId} but keeps speaking ${r2(late)} s after it ends; shorten the line or lengthen ${target.clipId}` });
  }

  // Pacing: a viewer needs a moment to see a shot before it moves, moves they can follow, and time to read.
  const P = PACING;
  // A transition's two short layers (Transitions.js: the outgoing tail and incoming head, `transitionOf`) are the
  // join itself, not shots: their length and their moves are the transition's, chosen by its own duration.
  for (const m of mediaLayers.filter(l => !l.transitionOf)) {
    if (m.duration < P.minShot && !fullFrameAt(m.at + m.duration / 2))
      warnings.push({ kind: "short-shot", at: r2(m.at), until: r2(m.at + m.duration), clip: m.clipId, message: `${m.clipId} is on screen for only ${r2(m.duration)} s; a screen needs ~${P.minShot} s to be read. Lengthen it or cut it` });
    const keys = m.motion?.camera ?? [];
    for (let k = 1; k < keys.length; k++) {
      const a = keys[k - 1], b = keys[k], dt = b.t - a.t;
      const moves = Math.abs(b.zoom - a.zoom) > 0.02 || Math.abs(b.x - a.x) > 0.01 || Math.abs(b.y - a.y) > 0.01;
      if (!moves) continue;
      if (a.t < P.settle - 1e-6 && keys.slice(0, k).every(x => x.zoom === keys[0].zoom && x.x === keys[0].x && x.y === keys[0].y))
        warnings.push({ kind: "early-move", at: r2(m.at + a.t), until: r2(m.at + b.t), clip: m.clipId, message: `the camera on ${m.clipId} starts moving ${r2(a.t)} s into the shot; hold ${P.settle} s first so the viewer can see where they are` });
      const zoomRate = Math.abs(Math.log(b.zoom / a.zoom)) / dt, panRate = Math.hypot(b.x - a.x, b.y - a.y) / dt;
      if (zoomRate > P.maxZoomRate || panRate > P.maxPanRate)
        warnings.push({ kind: "fast-move", at: r2(m.at + a.t), until: r2(m.at + b.t), clip: m.clipId, message: `the camera on ${m.clipId} moves from zoom ${a.zoom} to ${b.zoom} in ${r2(dt)} s, faster than the eye follows; take at least ${r2(Math.max(Math.abs(Math.log(b.zoom / a.zoom)) / P.maxZoomRate, Math.hypot(b.x - a.x, b.y - a.y) / P.maxPanRate))} s` });
    }
    const source = media.sources?.[m.clipId];
    const zoom = Math.max(1, ...keys.map(k => k.zoom));
    if (source?.height && plan.format?.height) {
      const scale = zoom * plan.format.height / source.height;
      if (scale > P.softZoom) warnings.push({ kind: "soft", at: r2(m.at), until: r2(m.at + m.duration), clip: m.clipId, message: `${m.clipId} is zoomed ${r2(zoom)}x on a ${source.height}p recording (${r2(scale)}x upscale) and will look soft; keep it at ${r2(P.softZoom * source.height / plan.format.height)}x or less` });
    }
  }
  // Text to read: labels, callouts and chapter cards (a chapter card is readable only while it holds, between sweeps).
  const READ = { "lower-third": 0, "brand-lower-third": 0, callout: 0, chapter: 1.0, "brand-chapter": 1.0 };
  for (const o of overlays.filter(l => l.template in READ)) {
    const words = ["eyebrow", "title", "text", "detail", "subtitle"].map(k => o.params?.[k]).filter(Boolean).join(" ").split(/\s+/).filter(Boolean).length;
    const shown = o.duration - READ[o.template], need = P.readBase + words / P.wordsPerSecond;
    if (words && shown < need - 0.05) warnings.push({ kind: "unreadable", at: r2(o.at), until: r2(o.at + o.duration), clip: o.clipId, message: `${o.clipId} is readable for ${r2(shown)} s but its ${words} words need ~${r2(need)} s` });
  }

  // Narration coverage: long stretches with picture but no voice.
  const voice = plan.audio.filter(a => a.role === "narration").map(a => ({ s: a.at, e: a.at + a.duration })).sort((x, y) => x.s - y.s);
  let t = 0;
  for (const v of [...voice, { s: D, e: D }]) {
    if (v.s - t >= 4 && !fullFrameAt((t + v.s) / 2)) info.push({ kind: "no-voice", at: r2(t), until: r2(v.s), clip: onScreen(plan, (t + v.s) / 2).clip, message: `no narration for ${r2(v.s - t)} s ${where((t + v.s) / 2)}` });
    t = Math.max(t, v.e);
  }
  const order = (x, y) => x.at - y.at;
  return { warnings: warnings.sort(order), info: info.sort(order) };
}

/** ffmpeg arguments for a contact sheet: `count` frames across the video, timestamped, in a grid. */
export function contactSheetArgs(file, out, { duration, count = 36, columns = 6, width = 480, timestamps = true, threads = 2 } = {}) {
  const n = Math.max(1, Math.min(count, Math.floor(duration * 2)));
  const rows = Math.ceil(n / columns);
  const step = duration / n;
  const stamp = timestamps ? ",drawtext=text='%{pts\\:hms}':x=8:y=8:fontsize=20:fontcolor=white:box=1:boxcolor=black@0.6" : "";
  // Sample the middle of each slot, so the first tile is not a fade-in from black.
  return ["-hide_banner", "-loglevel", "error", "-y", "-threads", String(threads), "-i", file, "-vf",
    `fps=1/${step.toFixed(4)}:start_time=${(step / 2).toFixed(4)},scale=${width}:-2${stamp},tile=${columns}x${rows}`,
    "-frames:v", "1", out];
}
