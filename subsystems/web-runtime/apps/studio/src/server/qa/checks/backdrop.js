// Blank backdrop (preview 2026-12-10): a beat told only by overlays (a diagram, a card) with no picture under
// it sits on plain black unless the overlay draws its own backdrop. Warns for each such stretch whose top overlay
// draws none: a transparent theme, or a flat near-black page (the brand ink). `overlayPages` (clipId -> page HTML,
// from a preview bundle) lets the check read the page itself; without it the overlay's params decide.
import { finding, r2, sceneAt } from "../common.js";

export const BACKDROP_RULES = Object.freeze({ minSeconds: 1, darkLuma: 0.06, step: 0.25 });
const SKIP = new Set(["captions", "cursor"]);

function luma(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex).trim());
  if (!m) return null;
  const n = parseInt(m[1], 16), c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(v => v / 255);
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}

/** What an overlay draws behind itself: "own" (a backdrop), "black" (transparent or flat near-black), or null (unknown). */
export function backdropOf(layer, page, rules = BACKDROP_RULES) {
  const theme = layer.params?.theme ?? layer.params?.surface ?? null;
  if (theme === "transparent") return "black";
  if (page) {
    // a themed page (body.<theme> { background: ... }) draws the theme it is given
    if (theme && new RegExp(`body\\.${theme}\\s*\\{[^}]*background`).test(page)) return "own";
    const m = /(?:html\s*,\s*body|body)\s*\{[^}]*background(?:-color)?\s*:\s*([^;}]+)/.exec(page);
    if (!m) return "black";
    let v = m[1].trim();
    const ref = /^var\((--[\w-]+)\)$/.exec(v);
    if (ref) v = (new RegExp(`${ref[1]}\\s*:\\s*([^;]+)`).exec(page)?.[1] ?? "").trim();
    if (/^transparent$/i.test(v)) return "black";
    const l = luma(v);
    if (l !== null) return l < rules.darkLuma ? "black" : "own";
    return "own"; // a gradient or an image
  }
  return theme ? "own" : null;
}

export const backdrop = {
  id: "backdrop",
  title: "Overlay-only beats have a backdrop",
  run({ plan, overlayPages, options }) {
    const rules = { ...BACKDROP_RULES, ...(options?.backdrop ?? {}) };
    const media = (plan.layers ?? []).filter(l => l.type === "media");
    const overlays = (plan.layers ?? []).filter(l => l.type === "overlay" && !SKIP.has(l.trackId) && !/^caption-\d+$/.test(l.clipId ?? "") && l.template !== "highlight-mark");
    const pageOf = l => overlayPages?.get?.(l.clipId) ?? overlayPages?.[l.clipId] ?? null;
    const spans = [];
    for (let t = 0; t < plan.duration; t += rules.step) {
      if (media.some(m => t >= m.at && t < m.at + m.duration)) continue;
      const on = overlays.filter(o => t >= o.at && t < o.at + o.duration).sort((a, b) => (b.trackIndex ?? 0) - (a.trackIndex ?? 0));
      if (!on.length) continue;
      const kinds = on.map(o => backdropOf(o, pageOf(o), rules));
      if (kinds.includes("own")) continue;
      const kind = kinds.includes("black") ? "black" : "unknown";
      const last = spans.at(-1);
      const clip = on[0].clipId;
      if (last && last.clip === clip && last.kind === kind && t - last.to < rules.step * 1.5) last.to = t + rules.step;
      else spans.push({ from: t, to: t + rules.step, clip, kind, template: on[0].template });
    }
    const findings = spans.filter(s => s.kind === "black" && s.to - s.from >= rules.minSeconds).map(s =>
      finding("warn", `${s.clip} (${s.template}) is shown alone over plain black for ${r2(s.to - s.from)} s: give it a backdrop (a theme, a still, a take) or a picture under it`, { at: s.from, until: s.to, clip: s.clip, scene: sceneAt(plan, s.from) }));
    const unknown = spans.filter(s => s.kind === "unknown").length;
    return { findings, meta: { overlayOnly: spans.length, unknownBackdrop: unknown, pages: overlayPages ? "read" : "params only" } };
  },
};
