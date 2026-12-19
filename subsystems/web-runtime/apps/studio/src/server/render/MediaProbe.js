// Media facts via ffprobe: duration, video size/frame rate, audio presence.
import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";

export function runProcess(program, args, { env, onStdoutLine, signal, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { env, stdio: [input ? "pipe" : "ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let pending = "";
    const abort = () => child.kill("SIGTERM");
    signal?.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", chunk => {
      const text = chunk.toString();
      stdout = (stdout + text).slice(-1_000_000);
      if (onStdoutLine) {
        pending += text;
        const lines = pending.split("\n");
        pending = lines.pop();
        for (const line of lines) if (line) onStdoutLine(line);
      }
    });
    child.stderr.on("data", chunk => { stderr = (stderr + chunk.toString()).slice(-20000); });
    child.on("error", reject);
    child.on("close", code => {
      signal?.removeEventListener("abort", abort);
      if (pending && onStdoutLine) onStdoutLine(pending);
      if (signal?.aborted) return reject(Object.assign(new Error("cancelled"), { code: "CANCELLED" }));
      resolve({ code, stdout, stderr });
    });
    if (input) child.stdin.end(input);
  });
}

// Files a composition page can use (its own HTML, plus fonts, SVG, data,
// models, scripts and styles it loads); they are not probed with ffprobe.
const COMPOSITION_EXT = new Set([".html", ".htm"]);
const DATA_EXT = new Set([".svg", ".woff", ".woff2", ".ttf", ".otf", ".json", ".glb", ".gltf", ".js", ".mjs", ".css", ".txt"]);

export async function probeMedia(file) {
  const ext = path.extname(file).toLowerCase();
  if (COMPOSITION_EXT.has(ext) || DATA_EXT.has(ext)) {
    const { size } = await stat(file);
    return { kind: COMPOSITION_EXT.has(ext) ? "composition" : "data", facts: { bytes: size, type: ext.slice(1) } };
  }
  const { code, stdout, stderr } = await runProcess("ffprobe", ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", file]);
  if (code !== 0) throw new Error(`ffprobe failed for ${file}: ${stderr.trim().slice(-300)}`);
  const info = JSON.parse(stdout);
  const video = info.streams?.find(s => s.codec_type === "video" && s.disposition?.attached_pic !== 1);
  const audio = info.streams?.find(s => s.codec_type === "audio");
  const facts = { hasAudio: Boolean(audio) };
  const duration = Number(info.format?.duration);
  if (Number.isFinite(duration) && duration > 0) facts.duration = Math.round(duration * 1000) / 1000;
  if (video) {
    facts.width = video.width;
    facts.height = video.height;
    const [n, d] = String(video.avg_frame_rate || video.r_frame_rate || "0/1").split("/").map(Number);
    if (n > 0 && d > 0) facts.fps = Math.round((n / d) * 1000) / 1000;
    facts.videoCodec = video.codec_name;
    // The picture can end before the file does (a screen take's audio runs on): frames past it render black.
    const vd = Number(video.duration);
    if (Number.isFinite(vd) && vd > 0 && facts.duration && vd < facts.duration - 0.05) facts.videoDuration = Math.round(vd * 1000) / 1000;
  }
  if (audio) facts.audioCodec = audio.codec_name;
  const imageCodecs = new Set(["png", "mjpeg", "webp", "bmp", "gif", "tiff"]);
  const kind = video && (imageCodecs.has(video.codec_name) && !(facts.duration > 0.5)) ? "image" : video ? "video" : audio ? "audio" : null;
  if (kind === "image") delete facts.duration;
  return { kind, facts };
}

/**
 * Measured loudness of a finished file (EBU R128): integrated loudness (LUFS),
 * loudness range (LU) and true peak (dBTP). Null values when there is no audio.
 */
export async function measureLoudness(file, { signal } = {}) {
  const { code, stderr } = await runProcess("ffmpeg", ["-hide_banner", "-nostats", "-i", file, "-vn", "-af", "ebur128=peak=true", "-f", "null", "-"], { signal });
  if (code !== 0) return { integrated: null, range: null, truePeak: null };
  const summary = stderr.slice(stderr.lastIndexOf("Summary:"));
  const num = re => { const m = re.exec(summary); return m ? Number(m[1]) : null; };
  return { integrated: num(/I:\s+(-?[\d.]+|-inf)\s+LUFS/), range: num(/LRA:\s+(-?[\d.]+)\s+LU/), truePeak: num(/Peak:\s+(-?[\d.]+|-inf)\s+dBFS/) };
}
