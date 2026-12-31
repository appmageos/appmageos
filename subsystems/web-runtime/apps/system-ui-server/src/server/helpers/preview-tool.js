// What makes a small preview of a picture or video: ffmpeg in a world of its own (confined-tool.js), at the lowest priority
// and with limits. Rules: project/docs/architecture/specs/picture-previews.md. The files are untrusted, so the formats and
// decoders are a short list, and what can't be confined is not started.
import { spawn } from "node:child_process";
import { childEnvironment } from "../../../../user-session-server/src/runtime-kit/index.js";
import { secludedTool } from "./confined-tool.js";

export { previewKind } from "../../client/core/FileTypes.js";

export const PREVIEW_EDGE = 320;
// The work is limited by processor time. The clock only ends a decoder that is stuck: at the lowest priority, a good picture
// can wait long for its turn on a slow or busy computer.
export const LIMITS = Object.freeze({ timeMs: 60_000, cpuSeconds: 8, memoryBytes: 1024 ** 3, pixels: 100_000_000, resultBytes: 512 * 1024, pictureBytes: 200 * 1024 * 1024 });

const PICTURE_FORMATS = "png_pipe,jpeg_pipe,webp_pipe,gif,bmp_pipe,tiff_pipe";
const PICTURE_DECODERS = "png,mjpeg,webp,gif,bmp,tiff";
const VIDEO_FORMATS = "mov,matroska,avi,ogg,asf,flv,mpeg,mpegts,mpegvideo";
const VIDEO_DECODERS = "h264,hevc,vp8,vp9,av1,libdav1d,mpeg4,msmpeg4,msmpeg4v2,h263,flv,mpeg1video,mpeg2video,theora,wmv1,wmv2,wmv3,vc1,mjpeg";

/**
 * What the first bytes of a JPEG say: how the camera was held (EXIF orientation 1-8), and how far it can be decoded
 * smaller (ffmpeg's lowres: 1/2, 1/4, 1/8) and still be twice the preview's size. The second saves most of the work.
 */
export function jpegLook(head, edge = PREVIEW_EDGE) {
  const look = { orientation: 1, lowres: 0 };
  if (head.length < 4 || head.readUInt16BE(0) !== 0xffd8) return look;
  for (let at = 2; at + 10 < head.length && head[at] === 0xff;) {
    const marker = head[at + 1], length = head.readUInt16BE(at + 2);
    if (marker === 0xda || length < 2) break;
    if (marker === 0xe1 && head.toString("latin1", at + 4, at + 10) === "Exif\0\0") look.orientation = exifOrientation(head.subarray(at + 10, at + 2 + length));
    if (marker >= 0xc0 && marker <= 0xc2) { // the frame: its height and width
      const longer = Math.max(head.readUInt16BE(at + 5), head.readUInt16BE(at + 7));
      while (look.lowres < 3 && longer >> (look.lowres + 1) >= edge * 2) look.lowres += 1;
      break;
    }
    at += 2 + length;
  }
  return look;
}

function exifOrientation(tiff) {
  if (tiff.length < 8) return 1;
  const little = tiff.toString("latin1", 0, 2) === "II";
  const short = (o) => (o + 2 > tiff.length ? 0 : little ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o));
  const ifd = little ? tiff.readUInt32LE(4) : tiff.readUInt32BE(4);
  for (let n = 0, count = Math.min(short(ifd), 256); n < count; n += 1) {
    const entry = ifd + 2 + n * 12;
    if (short(entry) === 0x0112) { const value = short(entry + 8); return value >= 1 && value <= 8 ? value : 1; }
  }
  return 1;
}
const TURNS = { 2: "hflip", 3: "hflip,vflip", 4: "vflip", 5: "transpose=0", 6: "transpose=1", 7: "transpose=3", 8: "transpose=2" };

/** The command inside the confined world for the open file `at`. */
export function previewCommand(at, kind, { orientation = null, lowres = 0, seek = 0, edge = PREVIEW_EDGE } = {}) {
  const picture = kind === "picture";
  const size = `scale='min(${edge},iw)':'min(${edge},ih)':force_original_aspect_ratio=decrease:flags=bicubic`;
  return ["ionice", ["-c", "3", "nice", "-n", "19",
    "prlimit", `--cpu=${LIMITS.cpuSeconds}`, `--as=${LIMITS.memoryBytes}`, "--fsize=0", "--core=0", "--nofile=64", "--",
    "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error",
    "-protocol_whitelist", "file,pipe", "-format_whitelist", picture ? PICTURE_FORMATS : VIDEO_FORMATS, "-codec_whitelist", picture ? PICTURE_DECODERS : VIDEO_DECODERS,
    "-max_pixels", String(LIMITS.pixels), "-threads", "1", ...(orientation === null ? [] : ["-noautorotate"]), ...(lowres ? ["-lowres", String(lowres)] : []), ...(seek ? ["-ss", String(seek)] : []),
    "-i", at, "-map", "0:v:0", "-frames:v", "1", "-filter_threads", "1", "-vf", [size, TURNS[orientation]].filter(Boolean).join(","),
    "-map_metadata", "-1", "-c:v", "libwebp", "-quality", "75", "-compression_level", "2", "-threads", "1", "-f", "webp", "pipe:1"]];
}

/**
 * Makes one preview: { bytes }, or { reason: "unreadable" | "time" | "unavailable", detail, code, signal } with how the program ended. `at` is an open file (open-places.js).
 * `start` replaces the program for tests.
 */
export async function makePreview(at, kind, { signal, start = spawn, confine = secludedTool, limits = LIMITS, ...how } = {}) {
  const [command, args] = previewCommand(at, kind, how);
  const tool = confine(command, args, { files: [at] }, true);
  return new Promise((resolve) => {
    let child, reason = null, detail, size = 0, said = "";
    const parts = [];
    try { child = start(tool.command, tool.args, { stdio: ["ignore", "pipe", "pipe", ...tool.stdio], env: childEnvironment() }); }
    catch (error) { resolve({ reason: "unavailable", detail: error.message }); return; }
    const stop = (why, words) => { if (!reason) { reason = why; detail = words; } child.kill("SIGKILL"); };
    const timer = setTimeout(stop, limits.timeMs, "time"), ended = () => stop("ended");
    signal?.addEventListener("abort", ended, { once: true });
    child.stdout.on("data", (part) => { size += part.length; if (size > limits.resultBytes) stop("unreadable", "the result is too large"); else parts.push(part); });
    child.stderr.on("data", (part) => { if (said.length < 500) said += part; });
    const done = (result) => { clearTimeout(timer); signal?.removeEventListener("abort", ended); resolve(result); };
    child.on("error", (error) => done({ reason: "unavailable", detail: error.message }));
    child.on("close", (code, killedBy) => {
      const bytes = Buffer.concat(parts);
      const words = said.trim().slice(0, 300), end = { code, signal: killedBy };
      if (reason) return done({ reason, detail: detail || words, ...end });
      if (code === 0 && bytes.toString("latin1", 8, 12) === "WEBP") return done({ bytes });
      // The world itself could not be made, or the program does not start in it: that is no fault of the file.
      if (code === 126 || code === 127 || /^bwrap:/mu.test(said)) return done({ reason: "unavailable", detail: words, ...end });
      return done({ reason: "unreadable", detail: words, ...end });
    });
  });
}
