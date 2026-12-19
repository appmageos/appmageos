// Where the words are inside a field, read off a take's own frames: the `underline` highlight draws a highlighter
// band behind the typed words (the old rule under the field struck through the chat above it), so
// it needs each line of text and how far it reaches at every moment of the mark, growing while the words are typed.
//
// Measured, never guessed: inside the field's region (and a little above and below it, for a field that grows as the
// text wraps), the text is the pixels that stand out from the field's own background; in a typed field only those
// that differ from the frame just before the typing began, so a placeholder, an icon or the field's border never
// counts, and nothing is read before the first key. Long straight runs (the field's border, a focus ring) are not
// text; a lone thin column far from the words (a border's edge, a caret on its own) is dropped. When the picture does
// not give clean lines (low contrast, the left edge of the words wandering, nothing found most of the time), the
// result is null with the reason, and the highlight falls back to a ring on the field.
//
// Pure functions over grey frames (readGrayFrames, FrameActivity.js), plus the one read `measureTypedText`.
import { readGrayFrames } from "./FrameActivity.js";

const r4 = v => Math.round(v * 10000) / 10000;

export const TYPED_TEXT = Object.freeze({
  /** grey levels a pixel must differ from the field's background to be ink */
  contrast: 48,
  /** grey levels a pixel must differ from the frame before typing (typed fields) */
  changed: 36,
  /** the strongest ink in the field must reach this far from the background, else the contrast is too low to read */
  minPeak: 56,
  /** a patch of ink this share of the search width (or wider) is a border, not a word; a straight run of it is a barrier between lines */
  ruleH: 0.45,
  /** a line of text is at most this share of the region's height */
  maxLine: 0.65,
  /** and at least this many pixels tall */
  minLinePx: 5,
  /** rows at most this many pixels apart belong to the same line (an i's dot) */
  joinRows: 2,
  /** a neighbouring line joins the field's when the gap is at most this share of a line's height */
  lineGap: 0.9,
  /** a line narrower than this share of its height is a caret on its own, not words */
  minWidth: 0.6,
  /** a field shows at most this many lines */
  maxLines: 6,
  /** static text: mean grey difference from the target's own moment above which the field shows something else */
  sameDiff: 14,
  /** sampling (frames per second) */
  fps: 10,
  /** how far above and below the region to look for a field that grows (shares of the region's height) */
  grow: 1.5,
});

/** The most common grey level of rows [y0, y1) of a w-wide frame: the field's background. */
export function backgroundLevel(frame, w, y0, y1) {
  const hist = new Uint32Array(256);
  for (let y = Math.max(0, y0); y < y1; y++) for (let x = 0; x < w; x++) hist[frame[y * w + x]]++;
  // smoothed over 5 levels, so a gradient fill still has one mode
  let best = 0, at = 0;
  for (let v = 0; v < 256; v++) {
    let s = 0;
    for (let d = -2; d <= 2; d++) s += hist[v + d] ?? 0;
    if (s > best) { best = s; at = v; }
  }
  // the most common level inside the best window
  let peak = at;
  for (let v = Math.max(0, at - 2); v <= Math.min(255, at + 2); v++) if (hist[v] > hist[peak]) peak = v;
  return peak;
}

/**
 * The lines of text in one grey frame (w x h) of the search area, as pixel boxes [{x0, x1, y0, y1}] (x1/y1
 * exclusive), top to bottom. `seed` is the field's own rows {y0, y1} (the measured region inside the search area);
 * lines that overlap it are the field's, and, with `grow`, neighbouring lines close above or below join them (a field
 * that grew as the text wrapped). `ref` is the frame just before typing: only pixels that changed from it count.
 * Returns {lines, peak, bg} (peak: the strongest ink's distance from the background, for the contrast check).
 */
export function textLines(frame, w, h, { seed, ref = null, grow = false, o = TYPED_TEXT } = {}) {
  const sy0 = Math.max(0, Math.floor(seed.y0)), sy1 = Math.min(h, Math.ceil(seed.y1));
  const regionH = Math.max(1, sy1 - sy0);
  const bg = backgroundLevel(frame, w, sy0, sy1);
  const on = new Uint8Array(w * h);
  let peak = 0;
  for (let i = 0; i < w * h; i++) {
    const d = Math.abs(frame[i] - bg);
    if (i >= sy0 * w && i < sy1 * w && d > peak) peak = d;
    if (d >= o.contrast) on[i] = 1;
  }
  // borders: a connected patch of ink taller than a line or wider than a long word (a field's sides, its top or bottom
  // with the rounded corners, a rule) is not text, nor is a caret standing apart from the words. Found on the ink alone, before the change from the frame before typing
  // is applied (a focus ring still fading in would otherwise leave pieces of it). A row where such a patch runs long
  // and straight is a barrier no line joins across.
  const border = new Uint8Array(w * h), barrier = new Uint8Array(h);
  const seen = new Uint8Array(w * h), stack = new Int32Array(w * h);
  const maxLine = o.maxLine * regionH, hMax = Math.max(12, Math.round(o.ruleH * w));
  const bars = [], heights = [];
  for (let s = 0; s < w * h; s++) {
    if (!on[s] || seen[s]) continue;
    let n = 0, x0 = w, x1 = -1, y0 = h, y1 = -1, top = 0;
    const pixels = [];
    seen[s] = 1; stack[top++] = s;
    while (top) {
      const i = stack[--top], x = i % w, y = (i - x) / w;
      pixels.push(i); n++;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const X = x + dx, Y = y + dy;
        if (X < 0 || Y < 0 || X >= w || Y >= h) continue;
        const j = Y * w + X;
        if (on[j] && !seen[j]) { seen[j] = 1; stack[top++] = j; }
      }
    }
    const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
    if (bh <= maxLine && bw < hMax) {
      // a bar a pixel or three wide on its own may be the caret: taller than the letters, it would join two lines
      if (bw <= 3 && bh >= 8) bars.push({ pixels, bh }); else heights.push(bh);
      continue;
    }
    for (const i of pixels) border[i] = 1;
  }
  // the caret: a lone bar clearly taller than the letters (an l or an I is about as tall as the rest)
  if (heights.length >= 3) {
    const letter = heights.sort((a, b) => a - b)[Math.floor(heights.length / 2)];
    for (const b of bars) if (b.bh >= 1.6 * letter) for (const i of b.pixels) border[i] = 1;
  }
  for (let y = 0; y < h; y++) {
    let run = 0;
    for (let x = 0; x < w; x++) { run = border[y * w + x] ? run + 1 : 0; if (run >= hMax) { barrier[y] = 1; break; } }
  }
  for (let i = 0; i < w * h; i++) if (border[i] || (ref && Math.abs(frame[i] - ref[i]) < o.changed)) on[i] = 0;
  // rows with ink, joined into lines (a gap of a row or two stays one line); a row with only a pixel or two of ink (a
  // caret running between two lines, the tip of a letter) does not join lines
  const rows = new Uint16Array(h);
  for (let y = 0; y < h; y++) { let n = 0; for (let x = 0; x < w; x++) n += on[y * w + x]; rows[y] = n; }
  const runs = [];
  for (let y = 0; y < h; y++) {
    if (rows[y] <= 2 || barrier[y]) continue;
    const last = runs.at(-1);
    if (last && y - last.y1 <= o.joinRows && !barrier.slice(last.y1, y).some(Boolean)) last.y1 = y + 1;
    else runs.push({ y0: y, y1: y + 1 });
  }
  const lines = [];
  for (const run of runs) {
    const lh = run.y1 - run.y0;
    if (lh < o.minLinePx || lh > maxLine) continue;
    // columns with ink, in clusters; a thin cluster far from the rest at either end is a border's edge or a lone caret
    const cols = [];
    for (let x = 0; x < w; x++) { let n = 0; for (let y = run.y0; y < run.y1; y++) n += on[y * w + x]; if (n) cols.push(x); }
    if (!cols.length) continue;
    const clusters = [];
    for (const x of cols) {
      const c = clusters.at(-1);
      if (c && x - c.x1 <= lh * 0.8) c.x1 = x + 1; else clusters.push({ x0: x, x1: x + 1 });
    }
    while (clusters.length > 1 && clusters[0].x1 - clusters[0].x0 <= 3) clusters.shift();
    while (clusters.length > 1 && clusters.at(-1).x1 - clusters.at(-1).x0 <= 3) clusters.pop();
    let x0 = clusters[0].x0, x1 = clusters.at(-1).x1;
    if (x1 - x0 < o.minWidth * lh) continue; // a caret on its own
    // a caret after the words (a bar a pixel or two wide, as tall as the line or taller) is not a word: it neither
    // widens the line nor stretches its height, so the band keeps still while the caret blinks
    const inkRows = (c0, c1) => { let a = -1, b = -1; for (let y = run.y0; y < run.y1; y++) { let n = 0; for (let x = c0; x < c1; x++) n += on[y * w + x]; if (n) { if (a < 0) a = y; b = y + 1; } } return [a, b]; };
    const colInk = x => { let n = 0; for (let y = run.y0; y < run.y1; y++) n += on[y * w + x]; return n; };
    let bar = 0;
    while (bar < 4 && x1 - 1 - bar > x0 && colInk(x1 - 1 - bar) >= 0.8 * lh) bar++;
    if (bar >= 1 && bar <= 3) { x1 -= bar; while (x1 > x0 + 1 && !colInk(x1 - 1)) x1--; }
    let [y0, y1] = inkRows(x0, x1);
    // the tips of letters above and below (rows of a pixel or two, left out of the run), within the words' columns
    const rowIn = y => { let n = 0; for (let x = x0; x < x1; x++) n += on[y * w + x]; return n; };
    const reach = Math.ceil(0.4 * (y1 - y0));
    for (let k = 0; k < reach && y0 > 0 && rowIn(y0 - 1) && !barrier[y0 - 1]; k++) y0--;
    for (let k = 0; k < reach && y1 < h && rowIn(y1) && !barrier[y1]; k++) y1++;
    if (y1 - y0 < o.minLinePx || x1 - x0 < o.minWidth * (y1 - y0)) continue;
    lines.push({ x0, x1, y0, y1 });
  }
  // the field's lines: those overlapping its rows, then (a growing field) close neighbours of a like height
  const mine = new Set(lines.filter(l => l.y1 > sy0 && l.y0 < sy1));
  if (grow && mine.size) {
    let added = true;
    while (added) {
      added = false;
      for (const l of lines) {
        if (mine.has(l)) continue;
        for (const m of mine) {
          const mh = m.y1 - m.y0, lh = l.y1 - l.y0;
          const gap = l.y0 >= m.y1 ? l.y0 - m.y1 : m.y0 - l.y1;
          const lo = Math.min(l.y1, m.y1), hi = Math.max(l.y0, m.y0);
          const crossed = barrier.slice(Math.min(lo, hi), Math.max(lo, hi)).some(Boolean);
          if (gap >= 0 && gap <= o.lineGap * mh && lh >= 0.5 * mh && lh <= 2 * mh && !crossed) { mine.add(l); added = true; break; }
        }
      }
    }
  }
  return { lines: lines.filter(l => mine.has(l)), peak, bg };
}

const sameLines = (a, b, eps = 0.0008) => a.length === b.length && a.every((l, i) => l.every((v, k) => Math.abs(v - b[i][k]) <= eps));

/**
 * From per-frame lines to the mark's `words`: frames [{t, lines: [[x, y, w, h] shares of the recording]}], keeping only
 * the frames where they change. `typedFrom` (seconds from the mark's start, or null for static text such as a
 * button's label): no words before it (a placeholder is never highlighted), and once the words are there a frame with
 * none (the field cleared on send) holds the last ones. Returns {frames} or {frames: null, reason}.
 */
export function wordsFromLines(perFrame, { typedFrom = null, lineHeightPx = null, minSeen = 0.6 } = {}) {
  const usable = perFrame.filter(f => typedFrom === null || f.t >= typedFrom);
  if (!usable.length) return { frames: null, reason: "no frame after the typing began" };
  const seen = usable.filter(f => f.lines.length);
  if (!seen.length) return { frames: null, reason: "no text found in the field" };
  if (seen.length < minSeen * usable.length && typedFrom === null) return { frames: null, reason: `text found in only ${seen.length} of ${usable.length} frames` };
  if (seen.some(f => f.lines.length > TYPED_TEXT.maxLines)) return { frames: null, reason: "more lines than a field shows" };
  // the words start at one left edge: a frame whose words start elsewhere (a field still changing its look as it takes
  // focus, a passing animation) is left out like a frame with none; when most frames disagree it is not text
  const left = f => Math.min(...f.lines.map(l => l.x0px));
  const lefts = seen.map(left).sort((a, b) => a - b);
  const median = lefts[Math.floor(lefts.length / 2)];
  const lh = lineHeightPx ?? [...seen.flatMap(f => f.lines.map(l => l.hpx))].sort((a, b) => a - b)[Math.floor(seen.length / 2)];
  const tol = Math.max(4, 0.6 * lh);
  const agree = seen.filter(f => Math.abs(left(f) - median) <= tol);
  if (agree.length < minSeen * seen.length) return { frames: null, reason: `the text's left edge wanders (${agree.length} of ${seen.length} frames agree)` };
  const odd = new Set(seen.filter(f => !agree.includes(f)));
  perFrame = perFrame.map(f => (odd.has(f) ? { ...f, lines: [] } : f));
  const out = [];
  let last = null, started = false;
  for (const f of perFrame) {
    let lines = typedFrom !== null && f.t < typedFrom ? [] : f.lines.map(l => l.box);
    if (lines.length) started = true;
    else if (started && last) lines = last; // cleared on send: hold the words
    if (!out.length || !sameLines(out.at(-1).lines, lines)) out.push({ t: f.t, lines });
    last = lines.length ? lines : last;
  }
  return { frames: out };
}

/**
 * The words in a field over a stretch of a take, read off its frames. `region` is the field (shares of the recording,
 * [x, y, w, h] or {x, y, w, h}); `from`/`to` take seconds; `typedFrom` the take second the typing began (null: static
 * text, like a button's label); `refAt` the take second of the frame before the typing (default typedFrom - 0.04);
 * `sameAs` (static text) the take second the target was measured: frames where the field shows something else count
 * as none.
 * Returns {frames, how, fps} or {frames: null, reason}. Frame times are seconds from `from`.
 */
export async function measureTypedText({ file, region, from, to, typedFrom = null, refAt = null, sameAs = null, source = { width: 1920, height: 1080 }, run, fps = TYPED_TEXT.fps, o = TYPED_TEXT }) {
  const R = Array.isArray(region) ? { x: region[0], y: region[1], w: region[2], h: region[3] } : region;
  const typed = typedFrom !== null;
  const grow = typed ? o.grow : 0;
  const top = Math.max(0, R.y - grow * R.h), bottom = Math.min(1, R.y + R.h + grow * R.h);
  const area = { x: Math.max(0, R.x), y: top, w: Math.min(1, R.x + R.w) - Math.max(0, R.x), h: bottom - top };
  const width = Math.round(area.w * source.width);
  const seq = await readGrayFrames({ file, from, duration: Math.max(0.1, to - from), region: area, source, width, fps, run });
  if (!seq.frames.length) return { frames: null, reason: "no frames read" };
  const { w, h } = seq;
  let ref = null;
  if (typed) {
    const at = refAt ?? Math.max(0, typedFrom - 0.04);
    const one = await readGrayFrames({ file, from: at, duration: 1 / 30, region: area, source, width, fps: 30, run });
    ref = one.frames[0] ?? null;
    if (!ref || one.w !== w || one.h !== h) return { frames: null, reason: "the frame before the typing could not be read" };
  }
  const sy = h / area.h;
  const seed = { y0: (R.y - area.y) * sy, y1: (R.y + R.h - area.y) * sy };
  // static text (a button's label): only while the field still shows what it showed when the target was measured
  // (s10 2026-12-11: the panel had moved on to another page, whose lines are not the button's words)
  let same = null;
  if (!typed && sameAs !== null) {
    const one = await readGrayFrames({ file, from: Math.max(0, sameAs), duration: 1 / 30, region: area, source, width, fps: 30, run });
    same = one.w === w && one.h === h ? one.frames[0] ?? null : null;
  }
  const y0 = Math.max(0, Math.floor(seed.y0)), y1 = Math.min(h, Math.ceil(seed.y1));
  const differs = frame => { let d = 0; for (let i = y0 * w; i < y1 * w; i++) d += Math.abs(frame[i] - same[i]); return d / Math.max(1, (y1 - y0) * w) > o.sameDiff; };
  const perFrame = [];
  let peak = 0, gone = 0;
  seq.frames.forEach((frame, i) => {
    const t = i / seq.fps;
    if (same && differs(frame)) { gone++; perFrame.push({ t: Math.round(t * 1000) / 1000, lines: [] }); return; }
    const res = textLines(frame, w, h, { seed, ref, grow: typed, o });
    peak = Math.max(peak, res.peak);
    perFrame.push({
      t: Math.round(t * 1000) / 1000,
      lines: res.lines.map(l => ({
        x0px: l.x0, hpx: l.y1 - l.y0,
        box: [r4(area.x + (l.x0 / w) * area.w), r4(area.y + (l.y0 / h) * area.h), r4(((l.x1 - l.x0) / w) * area.w), r4(((l.y1 - l.y0) / h) * area.h)],
      })),
    });
  });
  if (same && gone > (1 - 0.6) * seq.frames.length) return { frames: null, reason: `the target is not on screen in ${gone} of ${seq.frames.length} frames (the field shows something else)` };
  if (peak < o.minPeak) return { frames: null, reason: `low contrast in the field (${peak} grey levels)` };
  const words = wordsFromLines(perFrame, { typedFrom: typed ? Math.max(0, typedFrom - from) : null });
  return words.frames ? { frames: words.frames, how: "frames", fps } : words;
}
