// The `underline` highlight's highlighter band behind the typed words (the old rule was
// drawn 6 px under the field and struck through the chat beneath it). The page is run with a small DOM stand-in, so
// the shapes it really draws are checked: nothing below the field, a band behind each measured line, a ring hugging
// the field when the words are not measured. And the measurement itself (render/TypedText.js) on synthetic frames.
import { describe, test, expect } from "bun:test";
import { compile } from "../src/server/engine/Compiler.js";
import { createDefaultRegistry } from "../src/server/engine/plugins/builtins.js";
import { highlightPage } from "../src/server/engine/plugins/highlight.js";
import { wordsInRegion } from "../src/server/engine/Highlights.js";
import { compositionHazards } from "../src/server/engine/compositions/runtime.js";
import { textLines, wordsFromLines, backgroundLevel } from "../src/server/render/TypedText.js";

const registry = createDefaultRegistry();
const W = 1920, H = 1080;

/** Runs a highlight page's script against a stand-in DOM; seek(t) returns the shapes drawn at t, in page pixels. */
function runPage(html) {
  const script = html.slice(html.lastIndexOf("<script>") + 8, html.lastIndexOf("</script>"));
  const byId = new Map(), made = [];
  const node = tag => ({ tag, attrs: {}, style: {}, offsetWidth: 180, offsetHeight: 48,
    setAttribute(k, v) { this.attrs[k] = String(v); }, appendChild(c) { made.push(c); }, remove() {} });
  const document = {
    getElementById: id => byId.get(id) ?? (byId.set(id, node(id)), byId.get(id)),
    createElementNS: (_, tag) => node(tag),
    createElement: () => ({ getContext: () => ({ fillStyle: "#000000" }) }),
  };
  let onSeek = null;
  const window = { __studio: { random: seed => { let s = seed; return () => ((s = (s * 16807) % 2147483647) / 2147483647); }, onSeek: f => { onSeek = f; } } };
  // eslint-disable-next-line no-new-func -- the test runs the page's own script, as WebKit would
  new Function("document", "window", script)(document, window);
  // the points of a path as the page writes them (absolute M, L, H, V, A and Z)
  const points = d => {
    const out = [];
    let x = 0, y = 0;
    for (const [, cmd, args] of String(d).matchAll(/([MLHVAZ])([^MLHVAZ]*)/g)) {
      const n = (args.match(/-?[\d.]+(?:e-?\d+)?/g) ?? []).map(Number);
      if (cmd === "M" || cmd === "L") for (let i = 0; i + 1 < n.length; i += 2) { x = n[i]; y = n[i + 1]; out.push([x, y]); }
      else if (cmd === "H") { x = n[0]; out.push([x, y]); }
      else if (cmd === "V") { y = n[0]; out.push([x, y]); }
      else if (cmd === "A") { x = n[5]; y = n[6]; out.push([x, y]); }
    }
    return out;
  };
  const span = (e, k) => {
    if (e.tag === "rect") return k ? [Number(e.attrs.y), Number(e.attrs.y) + Number(e.attrs.height)] : [Number(e.attrs.x), Number(e.attrs.x) + Number(e.attrs.width)];
    if (e.tag === "circle") return [Number(e.attrs[k ? "cy" : "cx"]) - Number(e.attrs.r), Number(e.attrs[k ? "cy" : "cx"]) + Number(e.attrs.r)];
    const v = points(e.attrs.d).map(p => p[k]);
    return v.length ? [Math.min(...v), Math.max(...v)] : [];
  };
  const ys = e => span(e, 1), xs = e => span(e, 0);
  return {
    seek(t) {
      onSeek(t);
      return made.filter(e => e.style.display !== "none" && Number(e.attrs.opacity ?? 1) > 0.001)
        .map(e => ({ tag: e.tag, attrs: e.attrs, y: ys(e), x: xs(e) })).filter(s => s.y.length);
    },
  };
}

const field = [0.446, 0.8, 0.275, 0.063]; // the Assistant's composer in s09 (shares of the recording)
const state = marks => ({
  document: { schemaVersion: 1, id: "d", title: "D", fps: 30, formats: [{ id: "wide", width: W, height: H }], style: { locale: "en" }, outputs: [], links: {}, createdAt: "x", updatedAt: "x", kind: "video" },
  assets: { assets: [{ id: "v", kind: "video", media: "media/v.mp4", facts: { duration: 20, width: W, height: H }, license: { id: "own" }, stale: false }] },
  structure: { scenes: [] },
  presentation: { tracks: [{ id: "t", kind: "video", muted: false, effects: [], clips: [{ id: "c", asset: "asset:v", at: 0, duration: 10, params: {}, effects: [{ plugin: "highlight", params: { marks } }] }] }], scenes: [], captions: { from: "none" }, overrides: {} },
});
const layerOf = marks => compile(state(marks), registry, { formatId: "wide" }).layers.find(l => l.template === "highlight-mark");
const pageOf = l => highlightPage({ params: l.params, width: W, height: H, duration: l.duration, fps: 30 });
// s09's words as measured on its take: one line growing as it is typed (shares of the recording)
const line = w => [0.4604, 0.8194, w, 0.0157];
const words = { at: 1, source: { take: "s09-publish", how: "frames" }, frames: [
  { t: 0, lines: [line(0.116)] }, { t: 0.5, lines: [line(0.15)] }, { t: 1, lines: [line(0.18)] }, { t: 1.7, lines: [line(0.22)] },
] };

describe("underline: a band behind the words, never a line below the field", () => {
  test("regression: nothing is drawn below the field (the old rule sat 6 px under it, across the chat)", () => {
    const l = layerOf([{ from: 1, to: 3.4, region: field, style: "underline", tag: "You asked" }]);
    const page = runPage(pageOf(l));
    const pad = l.params.padding * (H / 1080);
    const bottom = (field[1] + field[3]) * H + pad; // the field's own (padded) box
    for (const t of [0.3, 0.9, 1.5, 2.2]) {
      const shapes = page.seek(t).filter(s => s.attrs.fill !== "rgb(3,5,12)" && s.attrs.id !== "dim");
      expect(shapes.length).toBeGreaterThan(0);
      for (const s of shapes) expect(s.y[1]).toBeLessThanOrEqual(bottom + 0.5);
    }
  });

  test("without measured words (a clicked button): a thin ring hugging the element that draws itself on", () => {
    const l = layerOf([{ from: 1, to: 3.4, region: field, style: "underline" }]);
    const page = runPage(pageOf(l));
    const ring = page.seek(1.5).find(s => s.tag === "path" && s.attrs["stroke-width"] && Number(s.attrs["stroke-width"]) < 4);
    expect(ring).toBeDefined();
    // hugging: on the region itself (the element and a hair around it), not out in the padding
    const tol = 2;
    expect(Math.abs(ring.y[0] - field[1] * H)).toBeLessThanOrEqual(tol);
    expect(Math.abs(ring.y[1] - (field[1] + field[3]) * H)).toBeLessThanOrEqual(tol);
    expect(Math.abs(ring.x[0] - field[0] * W)).toBeLessThanOrEqual(tol);
    expect(Math.abs(ring.x[1] - (field[0] + field[2]) * W)).toBeLessThanOrEqual(tol);
    const early = Number(page.seek(0.3).find(s => s.attrs.pathLength).attrs["stroke-dasharray"].split(" ")[0]);
    expect(early).toBeGreaterThan(0); // drawing itself on
    expect(early).toBeLessThan(0.2);
  });

  test("with measured words: one band per line, behind it, inside the field, sweeping on and growing with the typing", () => {
    const l = layerOf([{ from: 1, to: 3.4, region: field, style: "underline", tag: "You asked", words }]);
    expect(l.params.words.length).toBe(4);
    const page = runPage(pageOf(l));
    expect(compositionHazards(pageOf(l))).toEqual([]);
    const bands = t => page.seek(t).filter(s => s.tag === "rect" && /^#/.test(s.attrs.fill ?? "") && !s.attrs.filter);
    const lineTop = line(0)[1] * H, lineBottom = (line(0)[1] + line(0)[3]) * H;
    const at = bands(1.2);
    expect(at.length).toBe(1);
    const b = at[0];
    expect(b.y[0]).toBeLessThanOrEqual(lineTop); // behind the letters, a little taller
    expect(b.y[1]).toBeGreaterThanOrEqual(lineBottom);
    expect(b.y[1] - b.y[0]).toBeLessThan(2 * (lineBottom - lineTop));
    expect(b.x[0]).toBeGreaterThanOrEqual(field[0] * W - 0.5); // never outside the field
    expect(b.x[1]).toBeLessThanOrEqual((field[0] + field[2]) * W + 0.5);
    expect(Number(b.attrs.opacity)).toBeLessThan(0.6); // a translucent highlighter, the words show through
    // the sweep: starts narrow, reaches the words' end, and then follows them as more is typed
    expect(bands(0.3)[0].x[1] - bands(0.3)[0].x[0]).toBeLessThan(b.x[1] - b.x[0]);
    const end = x => (line(0)[0] + x) * W;
    expect(Math.abs(bands(1.0).at(-1).x[1] - end(0.18))).toBeLessThan(12);
    expect(Math.abs(bands(1.8).at(-1).x[1] - end(0.22))).toBeLessThan(12);
    // and still nothing below the field
    for (const s of page.seek(1.2)) if (s.attrs.id !== "dim") expect(s.y[1]).toBeLessThanOrEqual((field[1] + field[3]) * H + l.params.padding + 0.5);
  });

  test("a field that grew upward as the text wrapped: a band per line, the tag above the first line", () => {
    const grown = { ...words, frames: [{ t: 0, lines: [[0.4604, 0.775, 0.22, 0.0157], [0.4604, 0.8194, 0.1, 0.0157]] }] };
    const l = layerOf([{ from: 1, to: 3.4, region: field, style: "underline", tag: "You asked", words: grown }]);
    const page = runPage(pageOf(l));
    const shapes = page.seek(1.5);
    expect(shapes.filter(s => s.tag === "rect" && /^#/.test(s.attrs.fill ?? "") && !s.attrs.filter).length).toBe(2);
  });

  test("words follow the mark: shares of the region, re-timed with the mark, frames outside it dropped", () => {
    const r = { x: 0.4, y: 0.8, w: 0.2, h: 0.1 };
    const out = wordsInRegion({ at: 2, frames: [{ t: 0, lines: [] }, { t: 0.5, lines: [[0.42, 0.82, 0.1, 0.02]] }, { t: 9, lines: [] }] }, r, 2.2, 2);
    expect(out).toEqual([{ t: 0, lines: [] }, { t: 0.3, lines: [[0.1, 0.2, 0.5, 0.2]] }]);
    // the schema refuses words typed without where they came from
    expect(() => registry.parseParams("highlight", { marks: [{ from: 1, region: field, style: "underline", words: { at: 1, frames: [{ t: 0, lines: [] }] } }] })).toThrow();
  });
});

describe("the words on a take's frames (render/TypedText.js)", () => {
  // a dark field 400 x 120 with a rounded border, a placeholder before typing and text after, and a caret
  const w = 400, h = 120, BG = 20;
  const blank = () => { const f = new Uint8Array(w * h).fill(BG); for (let x = 4; x < w - 4; x++) { f[10 * w + x] = 200; f[110 * w + x] = 200; } for (let y = 10; y <= 110; y++) { f[y * w + 4] = 200; f[y * w + w - 5] = 200; } return f; };
  const word = (f, x0, y0, letters, level = 235) => { for (let i = 0; i < letters; i++) for (let y = y0; y < y0 + 14; y++) for (let x = x0 + i * 9; x < x0 + i * 9 + 6; x++) f[y * w + x] = level; };
  const caret = (f, x, y0) => { for (let y = y0 - 5; y < y0 + 20; y++) f[y * w + x] = 235; };
  const seed = { y0: 30, y1: 90 };

  test("text lines in the field: border and caret left out, the placeholder never read as typed", () => {
    expect(backgroundLevel(blank(), w, 30, 90)).toBe(BG);
    const before = blank(); word(before, 30, 50, 12, 120); // a grey placeholder
    const typed = blank(); word(typed, 30, 50, 8); caret(typed, 30 + 8 * 9 + 2, 50);
    const { lines } = textLines(typed, w, h, { seed, ref: before, grow: true });
    expect(lines.length).toBe(1);
    expect(lines[0].x0).toBe(30);
    expect(lines[0].x1).toBe(30 + 7 * 9 + 6); // the caret is not a word
    expect([lines[0].y0, lines[0].y1]).toEqual([50, 64]);
    // only the placeholder: nothing typed yet
    expect(textLines(before, w, h, { seed, ref: before, grow: true }).lines).toEqual([]);
  });

  test("a field that grew: the line above joins the field's, a far one (the chat above it) does not", () => {
    const f = blank(); word(f, 30, 20, 20); word(f, 30, 40, 5); // two lines, the first above the seed rows
    const res = textLines(f, w, h, { seed: { y0: 38, y1: 90 }, ref: blank(), grow: true });
    expect(res.lines.map(l => l.y0)).toEqual([20, 40]);
  });

  test("words over time: none before the first key, held when the field clears on send, refused when the edge wanders", () => {
    const at = (t, x1) => ({ t, lines: x1 ? [{ x0px: 30, hpx: 14, box: [0.1, 0.8, x1, 0.02] }] : [] });
    const res = wordsFromLines([at(0, 0.05), at(0.1, 0), at(0.2, 0.02), at(0.3, 0.04), at(0.4, 0)], { typedFrom: 0.15 });
    expect(res.frames.map(f => [f.t, f.lines.length && f.lines[0][2]])).toEqual([[0, 0], [0.2, 0.02], [0.3, 0.04]]);
    const wander = [0, 1, 2, 3].map(i => ({ t: i / 10, lines: [{ x0px: 30 + i * 40, hpx: 14, box: [0.1, 0.8, 0.1, 0.02] }] }));
    expect(wordsFromLines(wander).frames).toBeNull();
  });
});
