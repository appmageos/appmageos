// The overlay pass, made fast without changing a pixel (render speed, 2026-12-11).
//
// overlay-render.py draws overlay pages in WebKit. Three things make it cheaper than drawing every full frame:
//
// - held frames: a frame whose picture cannot have changed (the composition runtime's still test) is not drawn; the
//   pieces hold only the frames that were drawn, each with its frame index, and the assembled overlay is a
//   variable-frame-rate stream whose frames sit exactly on their frame times (the compositor shows the latest frame
//   at or before each output frame, so a held frame shows until the next drawn one). Held frames are checked by pixels
//   in the renderer;
// - the drawn area: the overlay is cropped to the bounding box of everything any frame drew (any non-zero byte), with
//   a margin, on even pixels, and placed at that offset. Outside the box every byte is zero (fully transparent), so
//   the blend there was a no-op: the composite is the same, bit for bit (tests/overlay-pass.test.js);
// - workers: several renderer processes at once on the one private display, each drawing a share of the frames
//   (long overlays split into frame ranges), as many as memory and CPUs hold (EncodeGate.encodeSlots).
//
// Pure helpers plus `assembleOverlay`, which writes the cropped, frame-timed overlay (FFV1 in NUT) and its sidecar
// ({x, y, w, h, frames, written}) that FfmpegGraph places it with.
import { rename, rm, writeFile } from "node:fs/promises";
import { joinBalanced } from "./ExpressionTree.js";
import { encodeSlots } from "./EncodeGate.js";
import { runProcess } from "./MediaProbe.js";

export const OVERLAY_PASS = Object.freeze({
  /** Transparent pixels kept around the drawn box: wider than any chroma filter, so the edge converts the same. */
  margin: 16,
  /** A piece is never shorter than this (each piece loads its page once). */
  minPieceFrames: 90,
  /** Measured resident size of one renderer (WebKit web and GPU processes, the Python host, its encoder) at 1080p. */
  workerBytes: 700 * 2 ** 20,
  workerPixels: 1920 * 1080,
});

/** The file and sidecar of an overlay with content key `key` in `cacheDir`. */
export function overlayFile(cacheDir, key) {
  return `${cacheDir}/ov-${key}.nut`;
}

/**
 * Cut items ({id, frames, ...}) into pieces of at most ceil(total / workers) frames (at least minPieceFrames), and
 * deal them to `workers` lanes, longest first, each to the least loaded lane. Returns the lanes (arrays of pieces
 * {...item, from, to}); empty lanes are dropped.
 */
export function planPieces(items, workers, { minPieceFrames = OVERLAY_PASS.minPieceFrames } = {}) {
  const total = items.reduce((n, i) => n + i.frames, 0);
  const n = Math.max(1, Math.floor(workers));
  const size = Math.max(minPieceFrames, Math.ceil(total / n));
  const pieces = [];
  for (const item of items) {
    const count = Math.max(1, Math.round(item.frames / size));
    const step = Math.ceil(item.frames / count);
    for (let from = 0; from < item.frames; from += step) pieces.push({ ...item, from, to: Math.min(item.frames, from + step) });
  }
  const lanes = Array.from({ length: n }, () => ({ load: 0, pieces: [] }));
  for (const p of [...pieces].sort((a, b) => (b.to - b.from) - (a.to - a.from))) {
    const lane = lanes.reduce((best, l) => (l.load < best.load ? l : best));
    lane.pieces.push(p);
    lane.load += p.to - p.from;
  }
  // within a lane keep an item's pieces in order (one page load can serve the next range)
  return lanes.filter(l => l.pieces.length).map(l => l.pieces.sort((a, b) => (a.id === b.id ? a.from - b.from : 0)));
}

/** How many renderer processes run at once: memory (as encodes are counted), half the CPUs, never more than the work. */
export function overlayWorkers({ available, total, cpus, pixels = OVERLAY_PASS.workerPixels, frames, viewer = false }) {
  const perWorker = Math.max(256 * 2 ** 20, Math.round(OVERLAY_PASS.workerBytes * pixels / OVERLAY_PASS.workerPixels));
  const slots = encodeSlots({ available, total, cpus, perEncode: perWorker, viewer });
  return Math.max(1, Math.min(slots, Math.ceil(frames / OVERLAY_PASS.minPieceFrames)));
}

/**
 * The crop of a drawn box [x0, y0, x1, y1] (inclusive) in a width x height frame: the box plus the margin, on even
 * pixels, inside the frame. Nothing drawn: a small transparent corner.
 */
export function cropBox(box, { width, height }, margin = OVERLAY_PASS.margin) {
  if (!box) return { x: 0, y: 0, w: Math.min(16, width), h: Math.min(16, height) };
  const lo = v => Math.max(0, Math.floor((v - margin) / 2) * 2);
  const hi = (v, max) => Math.min(max, Math.ceil((v + 1 + margin) / 2) * 2);
  const x = lo(box[0]), y = lo(box[1]);
  return { x, y, w: hi(box[2], width) - x, h: hi(box[3], height) - y };
}

/**
 * The setpts expression (in N, the written frame's number) giving each written frame its frame index: written[n] is
 * n plus an offset that grows at each held run, so the expression is N plus one step per held run.
 */
export function framePtsExpression(written) {
  const steps = [];
  let offset = 0;
  written.forEach((f, n) => {
    const o = f - n;
    if (n === 0) { offset = o; return; }
    if (o !== offset) { steps.push(`gte(N,${n})*${o - offset}`); offset = o; }
  });
  const base = written.length ? written[0] : 0;
  return joinBalanced([`N`, ...(base ? [String(base)] : []), ...steps], "+");
}

/**
 * One overlay from its rendered pieces: the pieces' drawn frames joined in order, cropped to the union of their boxes,
 * each frame on its own frame time (time base 1/fps), written as FFV1 (bgra) in NUT; the sidecar beside it.
 * `pieces`: [{out, start, end, written: [frame], box}] covering 0..frames.
 */
export async function assembleOverlay({ ffmpeg = "ffmpeg", pieces, width, height, fps, frames, out, signal, run = runProcess }) {
  const ordered = [...pieces].sort((a, b) => a.start - b.start);
  const written = ordered.flatMap(p => p.written);
  const box = ordered.reduce((acc, p) => (!p.box ? acc : !acc ? p.box : [Math.min(acc[0], p.box[0]), Math.min(acc[1], p.box[1]), Math.max(acc[2], p.box[2]), Math.max(acc[3], p.box[3])]), null);
  const crop = cropBox(box, { width, height });
  const list = `${out}.pieces.txt`;
  const tmp = `${out}.partial.nut`;
  try {
    await writeFile(list, ordered.map(p => `file '${p.out.replace(/'/g, "'\\''")}'`).join("\n") + "\n");
    const filter = `crop=${crop.w}:${crop.h}:${crop.x}:${crop.y},settb=1/${fps},setpts='${framePtsExpression(written)}'`;
    const res = await run(ffmpeg, ["-hide_banner", "-nostdin", "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", list,
      "-vf", filter, "-fps_mode", "passthrough", "-c:v", "ffv1", "-level", "3", "-pix_fmt", "bgra", "-f", "nut", tmp], { signal });
    if (res.code !== 0) throw new Error(`overlay assembly failed (${res.code}): ${res.stderr.trim().slice(-600)}`);
    await rename(tmp, out);
  } finally {
    await rm(list, { force: true });
    await rm(tmp, { force: true });
  }
  const sidecar = { ...crop, frames, written: written.length };
  await writeFile(`${out}.json`, JSON.stringify(sidecar));
  return sidecar;
}
