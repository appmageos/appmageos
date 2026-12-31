/** Where the words of a PDF page are: the text a person drags over, or asks for, as four-cornered places in page points. */

const DESCENT = 0.22;   // the part of a line below its base line

/**
 * The text items of a page as lines of their own: origin, direction, length and height, and where their text begins in `text`.
 * `measure(text, fonts)` gives the width of a text in parts of the font size; without it, all letters count as equally wide.
 */
export function pageText({ items, styles = {} }, measure = text => text.length) {
  const pieces = [];
  let text = "";
  for (const { str, transform, width, height, hasEOL, fontName } of items) {
    if (str) {
      const [a, b, c, d, x, y] = transform, along = Math.hypot(a, b) || 1, up = Math.hypot(c, d) || 1, tall = height || up;
      let stops = null;   // where each letter begins, worked out when it is asked for
      const stopAt = index => {
        stops ||= stopsOf(str, width, along, part => measure(part, [fontName, styles[fontName]?.fontFamily].filter(Boolean)));
        return stops[index];
      };
      if (str.trim() && width) pieces.push({ start: text.length, length: str.length, x, y, width, height: tall, stopAt, along: [a / along, b / along], up: [c / up, d / up] });
      text += str;
    }
    if (hasEOL && !/\s$/u.test(text)) text += "\n";
  }
  return { text, pieces };
}

/**
 * How far from its start each letter of a text begins; the last number is its width. A file often holds no space in its own
 * font, and a space of another font moves every word: so the words are measured, and what is left is shared by the spaces.
 */
function stopsOf(str, width, size, measure) {
  const spaces = str.split(" ").length - 1, wordsOf = text => text.split(" ").reduce((sum, word) => sum + (word ? measure(word) : 0), 0);
  const gap = spaces ? (width / size - wordsOf(str)) / spaces : 0;
  const upTo = gap > 0.05 && gap < 2 ? text => wordsOf(text) + gap * (text.split(" ").length - 1) : measure;   // else the font is another one
  const whole = upTo(str) || 1;
  return Array.from({ length: str.length + 1 }, (_, count) => width * upTo(str.slice(0, count)) / whole);
}

/** The gap between letters that is nearest to this distance from the start. */
function letterAt({ length, stopAt }, along) {
  let index = 0;
  while (index < length && (stopAt(index) + stopAt(index + 1)) / 2 < along) index += 1;
  return index;
}

/** The place in the text next to a point, with the distance to it. */
function nearest({ pieces }, [x, y]) {
  let best = null;
  for (const piece of pieces) {
    const [dx, dy] = [x - piece.x, y - piece.y], along = dx * piece.along[0] + dy * piece.along[1], across = dx * piece.up[0] + dy * piece.up[1] + DESCENT * piece.height;
    const outside = Math.max(0, -along, along - piece.width), above = Math.max(0, -across, across - piece.height * (1 + DESCENT)), distance = outside + above * 3;   // the same line before a nearer one above
    if (!best || distance < best.distance) best = { distance, off: Math.max(outside, above), height: piece.height, offset: piece.start + letterAt(piece, along) };
  }
  return best;
}

/** The text between two points as [start, end], or null when the drag did not begin at text. */
export function textBetween(page, from, to) {
  const first = nearest(page, from), last = nearest(page, to);
  if (!first || first.off > first.height * 1.5) return null;
  const range = [first.offset, last.offset].sort((a, b) => a - b);
  return range[0] === range[1] ? null : range;
}

/** One place for each line of the text from `start` to `end`: [left top, right top, left bottom, right bottom] as eight numbers. */
export function quadsOf({ pieces }, start, end) {
  const lines = [];
  for (const piece of pieces) {
    const from = Math.max(start, piece.start) - piece.start, to = Math.min(end, piece.start + piece.length) - piece.start;
    if (from >= to) continue;
    const { x, y, height, along, up } = piece, left = piece.stopAt(from), right = piece.stopAt(to), last = lines.at(-1);
    const at = (across, tall) => [x + along[0] * across + up[0] * tall, y + along[1] * across + up[1] * tall];
    const isSameLine = last && Math.abs(last.along[0] - along[0]) + Math.abs(last.along[1] - along[1]) < 0.01 && Math.abs((x - last.x) * up[0] + (y - last.y) * up[1]) < height / 3;
    if (!isSameLine) { lines.push({ x, y, along, up, height, left, right, at }); continue; }
    const offset = (x - last.x) * along[0] + (y - last.y) * along[1];
    last.left = Math.min(last.left, offset + left);
    last.right = Math.max(last.right, offset + right);
    last.height = Math.max(last.height, height);
  }
  return lines.map(({ at, left, right, height }) => [...at(left, height), ...at(right, height), ...at(left, -height * DESCENT), ...at(right, -height * DESCENT)]);
}

/** Every place where these words are in the text, whatever the case and the spaces between them. */
export function findText({ text }, words) {
  const parts = String(words || "").trim().split(/\s+/u).filter(Boolean);
  if (!parts.length) return [];
  const pattern = new RegExp(parts.map(part => part.replace(/[\\^$.*+?()[\]{}|/-]/gu, "\\$&")).join("\\s*"), "giu");
  return [...text.matchAll(pattern)].map(({ index, 0: found }) => [index, index + found.length]);
}

/** The text under these places. */
export function textIn({ text, pieces }, quads) {
  const areas = quads.map(rectOf);
  let found = "", end = null;
  for (const { start, length, x, y, height, along, up, stopAt } of pieces) for (let index = 0; index < length; index += 1) {
    const across = (stopAt(index) + stopAt(index + 1)) / 2, px = x + along[0] * across + up[0] * height / 3, py = y + along[1] * across + up[1] * height / 3;
    if (!areas.some(([left, low, right, high]) => px >= left && px <= right && py >= low && py <= high)) continue;
    const at = start + index;
    if (end !== null && at > end) found += /\s/u.test(text.slice(end, at)) ? " " : "";
    found += text[at];
    end = at + 1;
  }
  return found.trim();
}

export function rectOf(points) {
  const xs = points.filter((_, index) => index % 2 === 0), ys = points.filter((_, index) => index % 2);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

export const boxQuad = ([ax, ay], [bx, by]) => { const [left, low, right, high] = rectOf([ax, ay, bx, by]); return [left, high, right, high, left, low, right, low]; };
