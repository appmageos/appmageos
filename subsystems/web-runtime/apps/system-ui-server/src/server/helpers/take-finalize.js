// Finalizing a recorded take (Studio spec §6): the recorder writes a crash-safe MP4 (its index is rewritten every
// second into space reserved up front, ~5 MB per second of its maximum length), and a screen source delivers frames
// only when something changed. A finished take is therefore rewritten once:
//   - remux: stream copy with the index at the front (faststart), dropping the reserved `free` padding. Kept only
//     when every stream has the same packet count afterwards.
//   - retime: when the video is not at the requested constant frame rate (variable timing, or another rate), the
//     picture is re-encoded at exactly that rate (frames repeated or dropped on the same timeline), audio copied.
//     Kept only when the audio packets are unchanged and the video has the frame count and rate asked for.
// The original file stays whenever a rewrite fails or does not verify; the report says why.
import { open, rename, rm, stat } from "node:fs/promises";

/** Packet times (seconds, ascending) -> frame-timing facts against the requested rate. */
export function frameTiming(times, fps) {
  const pts = [...times].filter(Number.isFinite).sort((a, b) => a - b);
  const frames = pts.length;
  if (frames < 2 || !(fps > 0)) return { frames, fps, avgFps: null, cfr: false, worstDeltaMs: null };
  const step = 1 / fps;
  let worst = 0;
  for (let i = 1; i < frames; i++) worst = Math.max(worst, Math.abs(pts[i] - pts[i - 1] - step));
  const span = pts[frames - 1] - pts[0];
  const avgFps = span > 0 ? (frames - 1) / span : null;
  // Constant: every gap is the frame period within a quarter of a frame (container time bases round).
  return { frames, fps, avgFps: avgFps === null ? null : Math.round(avgFps * 100) / 100, cfr: worst <= step / 4, worstDeltaMs: Math.round(worst * 10000) / 10 };
}

/** What a finished take needs: remux when its video is already constant at `fps`, otherwise retime. */
export function finalizeAction({ hasVideo, timing }) {
  if (!hasVideo) return "remux";
  return timing?.cfr ? "remux" : "retime";
}

export function remuxArgs(src, dst) {
  return ["-hide_banner", "-loglevel", "error", "-y", "-i", src, "-map", "0", "-c", "copy", "-movflags", "+faststart", "-f", "mp4", dst];
}

/** Re-encode the picture at exactly `fps` (constant), audio copied, colour tags kept from the source. */
export function retimeArgs(src, dst, { fps, color = {} }) {
  const tags = [];
  if (color.range) tags.push("-color_range", color.range);
  if (color.space) tags.push("-colorspace", color.space);
  if (color.primaries) tags.push("-color_primaries", color.primaries);
  if (color.transfer) tags.push("-color_trc", color.transfer);
  return ["-hide_banner", "-loglevel", "error", "-y", "-i", src, "-map", "0",
    // start_time=0: frames on the take's own clock from 0 (the first picture repeated until it arrives), so a mark
    // at t seconds still shows what was on screen at t; the muxer then has nothing to shift.
    "-vf", `fps=${fps}:start_time=0`, "-fps_mode", "cfr", "-r", String(fps),
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-pix_fmt", "yuv420p", "-g", String(Math.max(1, Math.round(fps * 2))), ...tags,
    "-c:a", "copy", "-movflags", "+faststart", "-f", "mp4", dst];
}

/** Top-level MP4 boxes (type, size, offset), read from their headers only. */
export async function topLevelBoxes(file, { limit = 64 } = {}) {
  const handle = await open(file, "r");
  try {
    const { size } = await handle.stat();
    const boxes = [];
    const head = Buffer.alloc(16);
    for (let offset = 0; offset + 8 <= size && boxes.length < limit;) {
      const { bytesRead } = await handle.read(head, 0, 16, offset);
      if (bytesRead < 8) break;
      let boxSize = head.readUInt32BE(0);
      const type = head.toString("latin1", 4, 8);
      if (boxSize === 1 && bytesRead >= 16) boxSize = Number(head.readBigUInt64BE(8));
      else if (boxSize === 0) boxSize = size - offset;
      if (boxSize < 8) break;
      boxes.push({ type, size: boxSize, offset });
      offset += boxSize;
    }
    return boxes;
  } finally {
    await handle.close();
  }
}

/** Facts about one file: per-stream packet counts and rates, video packet times, padding and index position. */
export async function probeTake(file, run) {
  const r = await run("ffprobe", ["-v", "error", "-count_packets", "-show_entries",
    "stream=index,codec_type,codec_name,nb_read_packets,r_frame_rate,avg_frame_rate,duration,start_time,color_range,color_space,color_primaries,color_transfer:format=duration",
    "-of", "json", file], { timeout: 120000 });
  if (r.code !== 0) throw new Error(`ffprobe: ${r.stderr.trim().slice(-200)}`);
  const parsed = JSON.parse(r.stdout);
  const streams = (parsed.streams ?? []).map(s => ({ index: s.index, type: s.codec_type, codec: s.codec_name, packets: Number(s.nb_read_packets),
    rate: s.r_frame_rate, avgRate: s.avg_frame_rate, duration: Number(s.duration), start: Number(s.start_time),
    color: { range: s.color_range, space: s.color_space, primaries: s.color_primaries, transfer: s.color_transfer } }));
  const video = streams.find(s => s.type === "video");
  let times = [];
  if (video) {
    const p = await run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts_time", "-of", "csv=p=0", file], { timeout: 120000 });
    if (p.code !== 0) throw new Error(`ffprobe packets: ${p.stderr.trim().slice(-200)}`);
    times = p.stdout.split("\n").map(line => line.split(",")[0].trim()).filter(v => v && v !== "N/A").map(Number).filter(Number.isFinite);
  }
  const boxes = await topLevelBoxes(file).catch(() => []);
  const bytes = (await stat(file)).size;
  const moov = boxes.findIndex(b => b.type === "moov"), mdat = boxes.findIndex(b => b.type === "mdat");
  return { bytes, streams, video, times, duration: Number(parsed.format?.duration),
    paddingBytes: boxes.filter(b => b.type === "free" || b.type === "skip").reduce((n, b) => n + b.size, 0),
    faststart: moov >= 0 && mdat >= 0 && moov < mdat };
}

const ratio = rate => { const [n, d] = String(rate ?? "").split("/").map(Number); return d > 0 ? n / d : NaN; };

/** Problems with a rewritten file against its source; empty when it can replace the source. */
export function verifyFinal({ action, fps, before, after }) {
  const problems = [];
  const counts = info => info.streams.map(s => `${s.type}:${s.codec}`).join(",");
  if (counts(before) !== counts(after)) problems.push(`streams changed: ${counts(before)} -> ${counts(after)}`);
  for (const s of before.streams) {
    const t = after.streams.find(x => x.index === s.index && x.type === s.type);
    if (!t) continue;
    if ((action === "remux" || s.type !== "video") && t.packets !== s.packets) problems.push(`${s.type} stream ${s.index}: ${s.packets} packets became ${t.packets}`);
  }
  if (action === "retime" && after.video) {
    const timing = frameTiming(after.times, fps);
    if (!timing.cfr) problems.push(`the retimed video is still not constant (worst gap off by ${timing.worstDeltaMs} ms)`);
    if (Math.abs(ratio(after.video.rate) - fps) > 0.01 || Math.abs(ratio(after.video.avgRate) - fps) > 0.05) problems.push(`the retimed video is tagged ${after.video.rate} (average ${after.video.avgRate}), not ${fps}`);
    // The picture ends when the take's did, on the same clock (it now starts at 0, filled from the first frame).
    const end = v => (Number(v?.start) || 0) + Number(v?.duration);
    const was = end(before.video), now = end(after.video);
    if (Number.isFinite(was) && Number.isFinite(now) && Math.abs(now - was) > 3 / fps + 0.05) problems.push(`the retimed video ends at ${Math.round(now * 1000) / 1000} s, the take at ${Math.round(was * 1000) / 1000} s`);
    if (Math.abs(Number(after.video.start) || 0) > 0.5 / fps) problems.push(`the retimed video starts at ${after.video.start} s, not 0`);
    const expected = Math.round((Number.isFinite(was) ? was : 0) * fps);
    if (Number.isFinite(was) && Math.abs(after.times.length - expected) > Math.max(4, expected * 0.03)) problems.push(`the retimed video has ${after.times.length} frames, expected about ${expected}`);
  }
  if (!after.faststart) problems.push("the index is not at the front of the file");
  return problems;
}

/**
 * Rewrites a finished take in place (see the file comment). `run(program, args, {timeout})` resolves
 * {code, stdout, stderr}. Returns a report for the take manifest; never throws.
 */
export async function finalizeTake(file, { fps, run, log = null, now = () => Date.now() } = {}) {
  const started = now();
  const temp = `${file}.final.mp4`;
  let before;
  try {
    before = await probeTake(file, run);
  } catch (err) {
    return { action: "kept", error: `could not probe the take: ${err.message}` };
  }
  const timing = before.video ? frameTiming(before.times, fps) : null;
  const action = finalizeAction({ hasVideo: Boolean(before.video), timing });
  const summary = info => ({ bytes: info.bytes, paddingBytes: info.paddingBytes, faststart: info.faststart,
    packets: Object.fromEntries(info.streams.map(s => [`${s.index}:${s.type}`, s.packets])),
    ...(info.video ? { video: { rate: info.video.rate, avgRate: info.video.avgRate, frames: info.times.length } } : {}) });
  try {
    const args = action === "remux" ? remuxArgs(file, temp) : retimeArgs(file, temp, { fps, color: before.video?.color });
    const budget = 60000 + Math.round((Number.isFinite(before.duration) ? before.duration : 60) * (action === "retime" ? 4000 : 500));
    const r = await run("ffmpeg", args, { timeout: budget });
    if (r.code !== 0) throw new Error(`ffmpeg ${action}: ${r.stderr.trim().slice(-300)}`);
    const after = await probeTake(temp, run);
    const problems = verifyFinal({ action, fps, before, after });
    if (problems.length) throw new Error(problems.join("; "));
    await rename(temp, file);
    const report = { action, fps, ...(timing ? { recorded: { avgFps: timing.avgFps, cfr: timing.cfr, worstDeltaMs: timing.worstDeltaMs } } : {}),
      before: summary(before), after: summary(after), verified: true, ms: now() - started };
    log?.info?.("take finalized", { action, fps, bytesBefore: before.bytes, bytesAfter: after.bytes, ms: report.ms });
    return report;
  } catch (err) {
    await rm(temp, { force: true }).catch(() => {});
    log?.warn?.("take kept as recorded", { action, error: err.message });
    return { action: "kept", attempted: action, error: err.message, before: summary(before), ms: now() - started };
  }
}
