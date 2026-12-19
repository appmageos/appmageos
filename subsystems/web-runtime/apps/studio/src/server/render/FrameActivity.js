// Where and when the picture changes, measured on small grey frames of one region of a video (a take's window, a
// render's frame). Two uses:
//   - the close-up follow (engine/CameraFollow.js): where typed text appears, so a close-up keeps the caret in frame;
//   - review's freeze check: the whole-frame detector (Review.measureRender, 320 px) cannot see a few characters
//     being typed, so a "frozen" stretch inside a clip is checked again here, at a finer scale in the window's region.
//
// Pure functions over frames, plus one ffmpeg read (`readGrayFrames`) that the services call.
import os from "node:os";
import path from "node:path";
import { mkdtemp, readFile, rm } from "node:fs/promises";

const r3 = v => Math.round(v * 1000) / 1000;
const r4 = v => Math.round(v * 10000) / 10000;
const even = v => Math.max(2, Math.round(v / 2) * 2);

/**
 * A region of the video (fractions {x, y, w, h} of its frame) as grey frames: `fps` per second for `duration`
 * seconds from `from`, scaled so the region is `width` pixels wide. Frames are written to a temporary file (they
 * are binary) and read back. Returns { w, h, fps, from, frames: Uint8Array[] }.
 */
export async function readGrayFrames({ file, from = 0, duration, region = { x: 0, y: 0, w: 1, h: 1 }, source, width = 640, fps = 6, run, threads = 2 }) {
  if (!(duration > 0)) return { w: 0, h: 0, fps, from, frames: [] };
  const rx = Math.max(0, Math.min(1, region.x)), ry = Math.max(0, Math.min(1, region.y));
  const rw = Math.max(0.01, Math.min(1 - rx, region.w)), rh = Math.max(0.01, Math.min(1 - ry, region.h));
  // The region's pixel aspect follows the source frame (width/height of the video, any unit).
  const aspect = source?.width > 0 && source?.height > 0 ? (rw * source.width) / (rh * source.height) : rw / rh;
  const w = even(Math.min(width, (source?.width ?? width / rw) * rw)), h = even(w / aspect);
  const tmp = await mkdtemp(path.join(os.tmpdir(), "studio-activity-"));
  try {
    const out = path.join(tmp, "frames.gray");
    const res = await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-threads", String(threads), "-ss", from.toFixed(3), "-t", duration.toFixed(3), "-i", file,
      "-vf", `fps=${fps},crop=iw*${r4(rw)}:ih*${r4(rh)}:iw*${r4(rx)}:ih*${r4(ry)},scale=${w}:${h}:flags=area,format=gray`, "-f", "rawvideo", out]);
    if (res.code !== 0) throw new Error(`reading frames: ${String(res.stderr).trim().slice(-300)}`);
    const buf = await readFile(out);
    const size = w * h, frames = [];
    for (let o = 0; o + size <= buf.length; o += size) frames.push(new Uint8Array(buf.buffer, buf.byteOffset + o, size));
    return { w, h, fps, from, frames };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

/** Blocks of `block` pixels where frames a and b differ: a pixel counts when it moved more than `level` grey levels. */
export function changedBlocks(a, b, w, h, { block = 8, level = 28, pixels = 2 } = {}) {
  const bw = Math.ceil(w / block), bh = Math.ceil(h / block);
  const counts = new Uint16Array(bw * bh);
  for (let y = 0; y < h; y++) {
    const row = y * w, brow = Math.floor(y / block) * bw;
    for (let x = 0; x < w; x++) {
      const d = a[row + x] - b[row + x];
      if (d > level || d < -level) counts[brow + Math.floor(x / block)]++;
    }
  }
  const out = [];
  for (let i = 0; i < counts.length; i++) if (counts[i] >= pixels) out.push({ bx: i % bw, by: Math.floor(i / bw) });
  return { blocks: out, bw, bh };
}

/**
 * Where the picture changed between consecutive frames: [{t, box: {x0, y0, x1, y1}, blocks}] with t in seconds from
 * the first frame (+ `t0`) and the box in fractions of the region (or, with `region`, of the whole video frame).
 * Frames that change in more than `maxShare` of the region (a scene change, a window opening) are not activity
 * to follow and are left out.
 */
export function changeBoxes({ w, h, fps, frames }, { t0 = 0, region = null, block = 8, level = 28, maxShare = 0.35 } = {}) {
  const out = [];
  for (let i = 1; i < frames.length; i++) {
    const { blocks, bw, bh } = changedBlocks(frames[i - 1], frames[i], w, h, { block, level });
    if (!blocks.length || blocks.length > maxShare * bw * bh) continue;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const b of blocks) { x0 = Math.min(x0, b.bx); y0 = Math.min(y0, b.by); x1 = Math.max(x1, b.bx + 1); y1 = Math.max(y1, b.by + 1); }
    let box = { x0: x0 * block / w, y0: y0 * block / h, x1: Math.min(1, x1 * block / w), y1: Math.min(1, y1 * block / h) };
    if (region) box = { x0: region.x + box.x0 * region.w, y0: region.y + box.y0 * region.h, x1: region.x + box.x1 * region.w, y1: region.y + box.y1 * region.h };
    out.push({ t: r3(t0 + i / fps), box: { x0: r4(box.x0), y0: r4(box.y0), x1: r4(box.x1), y1: r4(box.y1) }, blocks: blocks.length });
  }
  return out;
}

/**
 * Moments the picture shows something new, for the freeze check: each frame is compared with the last frame that
 * counted as new, and counts itself when at least `minBlocks` blocks differ from it. Text being typed adds blocks
 * one character at a time and soon passes the bar; a blinking caret only ever toggles the same one or two blocks
 * back and forth, and a frozen picture none, so neither reads as change.
 */
export function novelChanges({ w, h, fps, frames }, { t0 = 0, block = 16, level = 28, pixels = 3, minBlocks = 5 } = {}) {
  const times = [];
  if (!frames.length) return times;
  let ref = frames[0];
  for (let i = 1; i < frames.length; i++) {
    const { blocks } = changedBlocks(ref, frames[i], w, h, { block, level, pixels });
    if (blocks.length >= minBlocks) { times.push(r3(t0 + i / fps)); ref = frames[i]; }
  }
  return times;
}

/**
 * The parts of [from, to] with no change for at least `minFreeze` seconds, given the moments of change in it.
 * Returns [{s, e}]: the stretches that are still frozen.
 */
export function stillStretches(from, to, changes, { minFreeze = 1.5 } = {}) {
  const out = [];
  let start = from;
  for (const c of [...changes].filter(c => c > from && c < to).sort((a, b) => a - b)) {
    if (c - start >= minFreeze) out.push({ s: r3(start), e: r3(c) });
    start = c;
  }
  if (to - start >= minFreeze) out.push({ s: r3(start), e: r3(to) });
  return out;
}
