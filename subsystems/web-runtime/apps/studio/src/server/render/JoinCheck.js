// Checks for renders joined from cached parts. Parts are joined without re-encoding, which is only valid
// when every part was encoded the same way; and the joined file is measured, not assumed: frame count, a decode
// across every join, and the audio's place on the picture's clock.
import { runProcess } from "./MediaProbe.js";

const SIGNATURE = ["codec_name", "profile", "pix_fmt", "width", "height", "r_frame_rate", "time_base", "level"];

/** The encoder facts that must be identical across parts, plus the part's packet (frame) count. */
export async function probePart(file, run = runProcess) {
  const { code, stdout, stderr } = await run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-count_packets",
    "-show_entries", `stream=${[...SIGNATURE, "nb_read_packets"].join(",")}`, "-of", "json", file]);
  if (code !== 0) throw new Error(`cannot probe part ${file}: ${stderr.trim().slice(-300)}`);
  const s = JSON.parse(stdout || "{}").streams?.[0];
  if (!s) throw new Error(`part ${file} has no video stream`);
  return { signature: SIGNATURE.map(k => `${k}=${s[k]}`).join(" "), frames: Number(s.nb_read_packets) };
}

/**
 * Refuses a set of parts that differ in encoder settings or length: joined with a stream copy they would play
 * wrongly (a resolution or profile change mid-file, a timeline that drifts). Returns [{file, message}] (empty when fine).
 * @param {Array<{file: string, frames: number}>} parts expected frame count of each part
 */
export async function checkParts(parts, run = runProcess) {
  const problems = [];
  let first = null;
  for (const part of parts) {
    const p = await probePart(part.file, run);
    first ??= p.signature;
    if (p.signature !== first) problems.push({ file: part.file, message: `part ${part.file} was encoded differently (${p.signature}; first part: ${first})` });
    else if (p.frames !== part.frames) problems.push({ file: part.file, message: `part ${part.file} has ${p.frames} frames, expected ${part.frames}` });
  }
  return problems;
}

/**
 * The joined file: exact frame count, audio starting with the picture and lasting as long, and a clean decode of
 * one second either side of each join.
 * @returns {Promise<{ok: boolean, frames: number|null, audioOffset: number|null, audioDuration: number|null, joinsDecoded: number, problems: string[]}>}
 */
export async function checkJoined({ file, fps, frames, joins = [], run = runProcess }) {
  const problems = [];
  const probe = await run("ffprobe", ["-v", "error", "-count_packets", "-show_entries", "stream=codec_type,start_time,duration,nb_read_packets", "-of", "json", file]);
  const streams = JSON.parse(probe.stdout || "{}").streams ?? [];
  const v = streams.find(s => s.codec_type === "video");
  const a = streams.find(s => s.codec_type === "audio");
  const got = v ? Number(v.nb_read_packets) : null;
  if (!v) problems.push("the joined file has no video");
  else if (got !== frames) problems.push(`the joined file has ${got} frames, the timeline ${frames}`);
  let audioOffset = null, audioDuration = null;
  if (!a) problems.push("the joined file has no audio");
  else {
    audioOffset = Math.round(((Number(a.start_time) || 0) - (Number(v?.start_time) || 0)) * 1000) / 1000;
    audioDuration = Number(a.duration);
    if (Math.abs(audioOffset) > 1 / fps + 1e-6) problems.push(`audio starts ${audioOffset} s off the picture`);
    if (Number.isFinite(audioDuration) && audioDuration < frames / fps - 0.25) problems.push(`audio lasts ${audioDuration} s of ${frames / fps} s`);
  }
  // Decode across the joins in batches: one ffmpeg reads several short stretches.
  const points = joins.filter(t => t > 0);
  for (let i = 0; i < points.length; i += 12) {
    const batch = points.slice(i, i + 12);
    const args = ["-hide_banner", "-nostdin", "-v", "error"];
    batch.forEach(t => args.push("-ss", String(Math.max(0, t - 1)), "-t", "2", "-i", file));
    batch.forEach((_, k) => args.push("-map", `${k}:v:0`, "-f", "null", "-"));
    const res = await run("ffmpeg", args);
    if (res.code !== 0 || res.stderr.trim()) problems.push(`decoding across the joins at ${batch.map(t => t.toFixed(2)).join(", ")} s failed: ${res.stderr.trim().slice(-400)}`);
  }
  return { ok: problems.length === 0, frames: got, audioOffset, audioDuration, joinsDecoded: points.length, problems };
}
