// Where the QA gate's picture and sound checks read pixels and samples from: a finished render (the whole timeline,
// one file), or a preview bundle's take proxies (the parts of each take the timeline shows, on the take's clock) and
// its master mix. Both are named by the caller; this module only measures. `run(cmd, args)` -> {code, stdout, stderr}.
import { parseIntervals } from "../render/Review.js";
import { r2, takeLayers } from "./common.js";

/** Picture segments to measure: [{file, from, to, at, clip}] -- `from`/`to` in the file's time, `at` its timeline place. */
export function pictureSegments(plan, state, media) {
  if (media?.render) return [{ file: media.render, from: 0, to: plan.duration, at: 0, clip: null, whole: true }];
  const proxies = media?.proxies;
  if (!proxies) return [];
  return takeLayers(plan, state).map(tl => {
    const file = proxies.get?.(tl.layer.media) ?? proxies[tl.layer.media];
    return file ? { file, from: tl.from, to: tl.to, at: tl.at, clip: tl.layer.clipId } : null;
  }).filter(Boolean);
}

/** One decode pass over a segment: black and frozen picture, as timeline intervals {s, e, clip}. */
export async function measurePicture(seg, { run, signal }) {
  const args = ["-hide_banner", "-nostats", "-nostdin", ...(seg.whole ? [] : ["-ss", String(Math.max(0, seg.from)), "-t", String(Math.max(0.1, seg.to - seg.from))]), "-i", seg.file,
    "-an", "-vf", "fps=10,scale=320:-2,blackdetect=d=0.3:pix_th=0.06:pic_th=0.97,freezedetect=n=0.003:d=1.5", "-f", "null", "-"];
  const r = await run("ffmpeg", args, { signal });
  if (r.code !== 0) return { error: String(r.stderr).trim().slice(-200) };
  const len = seg.to - seg.from;
  const place = iv => ({ s: r2(seg.at + iv.s), e: r2(seg.at + (iv.e ?? len)), clip: seg.clip });
  return { black: parseIntervals(r.stderr, "black").map(place), freeze: parseIntervals(r.stderr, "freeze").map(place) };
}

/** PNG of one frame of a file at time t (scaled to `width` when given), written to `out`. */
export async function frameAt(file, t, out, { run, width, signal } = {}) {
  const r = await run("ffmpeg", ["-hide_banner", "-nostdin", "-v", "error", "-y", "-ss", String(Math.max(0, t)), "-i", file, "-frames:v", "1",
    ...(width ? ["-vf", `scale=${width}:-2`] : []), out], { signal });
  return r.code === 0 ? out : null;
}

/** Integrated loudness, true peak, sample peak and (where this ffmpeg reports it) the clipped-sample count of a mix. */
export async function measureSound(file, { run, signal }) {
  const r = await run("ffmpeg", ["-hide_banner", "-nostats", "-nostdin", "-i", file, "-vn", "-af", "ebur128=peak=true,astats=measure_perchannel=none", "-f", "null", "-"], { signal });
  if (r.code !== 0) return null;
  const text = String(r.stderr);
  const summary = text.slice(text.lastIndexOf("Summary:"));
  const num = (re, s = summary) => { const m = re.exec(s); return m ? Number(m[1]) : null; };
  const clipped = [...text.matchAll(/Number of clipped samples:\s*(\d+)/g)].map(m => Number(m[1]));
  return {
    integrated: num(/I:\s+(-?[\d.]+)\s+LUFS/), range: num(/LRA:\s+(-?[\d.]+)\s+LU/), truePeak: num(/Peak:\s+(-?[\d.]+)\s+dBFS/),
    peak: num(/Peak level dB:\s*(-?[\d.]+|-inf)/, text), clipped: clipped.length ? clipped.at(-1) : null,
  };
}

/** Integrated loudness (LUFS, EBU R128) of `duration` s of a file's sound from `from`; null when silent or unreadable. */
export async function spanLoudness(file, from, duration, { run, signal }) {
  const r = await run("ffmpeg", ["-hide_banner", "-nostats", "-nostdin", "-ss", String(Math.max(0, from)), "-t", String(Math.max(0.1, duration)), "-i", file, "-vn", "-af", "ebur128", "-f", "null", "-"], { signal });
  if (r.code !== 0) return null;
  const text = String(r.stderr);
  const m = /I:\s+(-?[\d.]+)\s+LUFS/.exec(text.slice(text.lastIndexOf("Summary:")));
  return m ? Number(m[1]) : null;
}

/**
 * How continuous a stretch of sound is: the share of short windows more than 10 dB under the stretch's median.
 * Speech breathes between words (about 0.2 of the windows dip); music runs on (under 0.06). Measured on the
 * 2026-12-10 takes: s05 replies 0.20-0.23, the s05 music take 0.03, the s04b focus music 0.01.
 */
export const CONTINUITY = Object.freeze({ music: 0.06, speech: 0.12, silent: -50 });
export async function continuity(file, from, duration, { run, signal }) {
  const r = await run("ffmpeg", ["-hide_banner", "-nostats", "-nostdin", "-v", "error", "-ss", String(Math.max(0, from)), "-t", String(Math.max(0.5, duration)), "-i", file, "-vn", "-ac", "1", "-ar", "16000",
    "-af", "asetnsamples=n=1600:p=0,astats=metadata=1:reset=1:measure_overall=RMS_level:measure_perchannel=none,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-", "-f", "null", "-"], { signal });
  if (r.code !== 0) return null;
  const levels = [...String(r.stdout).matchAll(/RMS_level=(-?[\d.]+|-inf)/g)].map(m => (m[1] === "-inf" ? -120 : Number(m[1])));
  if (levels.length < 5) return null;
  const sorted = [...levels].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const dips = levels.filter(v => v < median - 10).length / levels.length;
  const kind = median < CONTINUITY.silent ? "silence" : dips < CONTINUITY.music ? "music" : dips >= CONTINUITY.speech ? "speech" : "mixed";
  return { windows: levels.length, median: r2(median), dips: r2(dips), kind };
}

/** A binary PPM (P6) -> {width, height, data (RGB bytes)}. */
export function parsePpm(buf) {
  let i = 0;
  const token = () => {
    while (i < buf.length) {
      if (buf[i] === 0x23) { while (i < buf.length && buf[i] !== 0x0a) i++; } // comment
      else if (buf[i] <= 0x20) i++;
      else break;
    }
    const start = i;
    while (i < buf.length && buf[i] > 0x20) i++;
    return buf.toString("latin1", start, i);
  };
  if (token() !== "P6") return null;
  const width = Number(token()), height = Number(token()), max = Number(token());
  i++; // one whitespace byte before the pixels
  if (!(width > 0 && height > 0 && max === 255)) return null;
  return { width, height, data: buf.subarray(i, i + width * height * 3) };
}

/** Frames of a stretch of a file, `fps` a second at `width` px: [{t (file seconds), width, height, data}]. */
export async function sampleFrames(file, from, duration, { run, signal, fps = 1, width = 480, dir }) {
  const { readdir, readFile } = await import("node:fs/promises");
  const pathMod = await import("node:path");
  const r = await run("ffmpeg", ["-hide_banner", "-nostdin", "-v", "error", "-ss", String(Math.max(0, from)), "-t", String(Math.max(0.2, duration)), "-i", file,
    "-an", "-vf", `fps=${fps},scale=${width}:-2`, "-f", "image2", "-c:v", "ppm", pathMod.join(dir, "f-%05d.ppm")], { signal });
  if (r.code !== 0) return { error: String(r.stderr).trim().slice(-200), frames: [] };
  const names = (await readdir(dir)).filter(n => /^f-\d+\.ppm$/.test(n)).sort();
  const frames = [];
  for (const [k, n] of names.entries()) {
    const img = parsePpm(await readFile(pathMod.join(dir, n)));
    if (img) frames.push({ t: from + (k + 0.5) / fps, ...img });
  }
  return { frames };
}
