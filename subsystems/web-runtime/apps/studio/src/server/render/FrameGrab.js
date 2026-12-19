// Still frames from a finished render (`studio frames`). A time past the last real picture used to come back as a
// path ffmpeg never wrote: the clamp used the file's duration (audio can run longer than the picture) and seeking
// to the start of the last frame interval lands after the last frame. Times are clamped to the start of the last
// video frame, and a grab that writes nothing steps back a frame or fails; it never returns a missing file.
import path from "node:path";
import { stat } from "node:fs/promises";
import { runProcess } from "./MediaProbe.js";

/** The last video frame's start (s) and the frame period, read from the packets near the end of the stream. */
export async function lastVideoFrame(file, { run = runProcess } = {}) {
  const head = await run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=duration,r_frame_rate,avg_frame_rate:format=duration", "-of", "json", file]);
  if (head.code !== 0) throw new Error(`ffprobe: ${String(head.stderr).trim().slice(-200)}`);
  const info = JSON.parse(head.stdout);
  const s = info.streams?.[0];
  if (!s) throw new Error("the render has no video stream");
  const rate = String(s.avg_frame_rate && s.avg_frame_rate !== "0/0" ? s.avg_frame_rate : s.r_frame_rate).split("/").map(Number);
  const period = rate[1] > 0 && rate[0] > 0 ? rate[1] / rate[0] : 1 / 30;
  const duration = Number(s.duration) || Number(info.format?.duration) || 0;
  // Only the last few seconds are read: a long render has tens of thousands of packets.
  const from = Math.max(0, duration - 3);
  const tail = await run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-read_intervals", `${from.toFixed(3)}%`, "-show_entries", "packet=pts_time", "-of", "csv=p=0", file]);
  const times = String(tail.stdout).split("\n").map(l => l.split(",")[0].trim()).filter(v => v && v !== "N/A").map(Number).filter(Number.isFinite);
  const last = times.length ? Math.max(...times) : Math.max(0, duration - period);
  return { last, period };
}

/** Where to grab a frame asked for at `t`: within [0, the last frame's start], a little inside the frame. */
export function clampFrameTime(t, { last, period }) {
  // Seeking to exactly a frame's start can round past it; aim a quarter of a frame early so the grab is that frame.
  const latest = Math.max(0, last - period / 4);
  return Math.round(Math.min(Math.max(0, t), latest) * 1000) / 1000;
}

const exists = async file => (await stat(file).catch(() => null))?.size > 0;

/**
 * PNG frames at the given times into `outDir`. Each result names the time actually grabbed (`at`, clamped) and the
 * time asked for (`asked`) when they differ.
 */
export async function grabFrames(file, times, outDir, { run = runProcess } = {}) {
  const end = await lastVideoFrame(file, { run });
  const frames = [];
  for (const asked of times) {
    let at = clampFrameTime(asked, end);
    let written = null;
    for (let step = 0; step < 4 && !written; step++, at = Math.max(0, Math.round((at - end.period) * 1000) / 1000)) {
      const out = path.join(outDir, `t${at.toFixed(3)}.png`);
      const res = await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-ss", at.toFixed(3), "-i", file, "-frames:v", "1", out]);
      if (res.code !== 0) throw Object.assign(new Error(`frame at ${asked}s: ${String(res.stderr).trim().slice(-300)}`), { code: "FRAME_FAILED" });
      if (await exists(out)) written = out;
      if (at === 0) break;
    }
    if (!written) throw Object.assign(new Error(`no frame could be grabbed at ${asked}s (the render's last frame starts at ${end.last}s)`), { code: "FRAME_FAILED" });
    frames.push({ at: Number(path.basename(written).slice(1, -4)), path: written, ...(Math.abs(asked - Number(path.basename(written).slice(1, -4))) > 0.0005 ? { asked } : {}) });
  }
  return { frames, lastFrame: end.last };
}
