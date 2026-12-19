// Seekable composition runtime (spec §8.1). Inlined into
// every composition page. Time is a pure input: all Web Animations are paused
// and driven by __seek(t); WebGL/canvas code registers onSeek hooks. The
// renderer awaits __seek(t), then snapshots the frame.
export const COMPOSITION_RUNTIME = String.raw`
(() => {
  const hooks = [];
  const pending = [];
  let primed = false;
  const assets = window.__STUDIO_ASSETS__ || {};
  const studio = {
    // Called with (t, info) for every frame; draw the frame for time t (seconds from clip start).
    onSeek(fn) { hooks.push(fn); },
    params: window.__STUDIO_PARAMS__ || {},
    // { width, height, fps, duration, locale, safe? {top, bottom, left, right}: frame fractions covered by the
    // recorded desktop's panel under this overlay; keep labels inside it }
    frame: window.__STUDIO_FRAME__ || {},
    time: 0,
    // URL of a document asset (image, font, SVG, data, model) by asset id.
    asset(id) {
      if (!(id in assets)) throw new Error("studio.asset: unknown asset '" + id + "'");
      return assets[id];
    },
    // Hold frames until this promise settles (textures, models, data the page loads itself).
    waitFor(promise) { pending.push(Promise.resolve(promise).catch(() => {})); return promise; },
    // Deterministic random numbers (Math.random would differ on every render).
    random(seed = 1) {
      let a = (Number(seed) >>> 0) || 1;
      return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    },
  };
  window.__studio = studio;
  // Sets the page to time t: fonts, images and registered loads first, every animation paused at t, the hooks run.
  const apply = async (t) => {
    // Nothing is drawn until fonts, images and registered loads are ready.
    if (!primed) {
      primed = true;
      await Promise.all([document.fonts ? document.fonts.ready : null,
        ...[...document.images].map(img => (img.decode ? img.decode() : Promise.resolve()).catch(() => {}))]);
    }
    while (pending.length) await Promise.all(pending.splice(0));
    for (const a of document.getAnimations()) { a.pause(); a.currentTime = t * 1000; }
    studio.time = t;
    const duration = studio.frame.duration || 0;
    const info = { duration, progress: duration ? Math.min(1, Math.max(0, t / duration)) : 0, frame: Math.round(t * (studio.frame.fps || 30)) };
    for (const fn of hooks) await fn(t, info);
  };
  const painted = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  window.__seek = async (t) => {
    await apply(t);
    await painted();
    return t;
  };

  // ── change detection for the offline renderer (render/overlay-render.py) ──
  // A frame is "still" when nothing that draws it changed since the previous frame: every animation at the same
  // progress and iteration, and no net change to the DOM (attributes, text, nodes). Content that draws outside the
  // DOM or runs on its own clock (canvas, video, frames, SVG SMIL, an image still loading, fonts still loading) is
  // never still. The renderer holds the previous picture for a still frame and checks a sample of them by pixels.
  let observer = null;
  const volatile = () => Boolean(document.querySelector("canvas, video, iframe, object, embed, animate, animateTransform, animateMotion, set"))
    || [...document.images].some(img => !img.complete) || (document.fonts && document.fonts.status !== "loaded");
  const animationKey = () => document.getAnimations().map(a => {
    const c = a.effect && a.effect.getComputedTiming ? a.effect.getComputedTiming() : {};
    return (c.progress === null || c.progress === undefined ? "-" : c.progress) + ":" + (c.currentIteration === null || c.currentIteration === undefined ? "-" : c.currentIteration);
  }).join("|");
  const domChanged = records => {
    for (const r of records) {
      if (r.type === "childList") { if (r.addedNodes.length || r.removedNodes.length) return true; }
      else if (r.type === "attributes") { if (r.target.getAttribute(r.attributeName) !== r.oldValue) return true; }
      else if (r.type === "characterData") { if (r.target.data !== r.oldValue) return true; }
    }
    return false;
  };
  /**
   * Set the page to t and say whether it would draw the same picture as at the previous call (lastKey is that
   * call's key). Not still: it waits for the frame to be painted before answering, as __seek does.
   */
  window.__studioFrame = async (t, lastKey) => {
    if (!observer) {
      observer = new MutationObserver(() => {});
      observer.observe(document, { subtree: true, childList: true, attributes: true, attributeOldValue: true, characterData: true, characterDataOldValue: true });
    }
    observer.takeRecords();
    await apply(t);
    const changed = domChanged(observer.takeRecords());
    const key = animationKey();
    const still = lastKey !== null && lastKey !== undefined && !changed && key === lastKey && !volatile();
    if (!still) await painted();
    return JSON.stringify({ key, still });
  };
  window.__studioPaint = async () => { await painted(); return true; };
  document.addEventListener("DOMContentLoaded", () => {
    for (const a of document.getAnimations()) a.pause();
    window.__ready = true;
  });
})();
`;

export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

const RTL = new Set(["ar", "he", "fa", "ur"]);

/** Full composition page: transparent, fixed canvas, locale-aware direction. */
export function compositionPage({ width, height, locale = "en", css = "", body = "", params = {}, script = "" }) {
  const lang = String(locale || "en").split(/[-_]/)[0];
  const dir = RTL.has(lang) ? "rtl" : "ltr";
  return `<!doctype html>
<html lang="${escapeHtml(lang)}" dir="${dir}"><head><meta charset="utf-8">
<style>
html, body { margin: 0; width: ${width}px; height: ${height}px; overflow: hidden; background: transparent; }
:root { --u: ${Math.min(width, height) / 1080}px; font-family: "Inter", "Noto Sans", "Noto Sans Arabic", "Noto Sans Tamil", "Noto Sans Devanagari", system-ui, sans-serif; }
${css}
</style>
<script>window.__STUDIO_PARAMS__ = ${JSON.stringify(params).replace(/</g, "\\u003c")};</script>
<script>${COMPOSITION_RUNTIME}</script>
</head><body>${body}<script>${script}</script></body></html>`;
}

/** The injected head: params, frame description, asset map and the runtime. */
function studioHead({ params, frame, assets }) {
  const json = v => JSON.stringify(v).replace(/</g, "\\u003c");
  return `<script>window.__STUDIO_PARAMS__ = ${json(params)}; window.__STUDIO_FRAME__ = ${json(frame)}; window.__STUDIO_ASSETS__ = ${json(assets)};</script>
<script>${COMPOSITION_RUNTIME}</script>`;
}

/**
 * Wrap an agent-written composition. A full document gets the Studio head
 * injected first thing in <head> (so the runtime exists before page scripts
 * run); a fragment becomes the body of a standard transparent page.
 */
export function wrapComposition(source, { width, height, fps, duration, locale = "en", params = {}, assets = {}, safe = null }) {
  // safe: how far the recorded desktop's chrome reaches into the frame (engine/SafeArea.js), when it is in view
  const frame = { width, height, fps, duration, locale, ...(safe ? { safe } : {}) };
  if (!/<html[\s>]/i.test(source)) {
    return compositionPage({ width, height, locale, params, body: source })
      .replace("<script>window.__STUDIO_PARAMS__", `<script>window.__STUDIO_FRAME__ = ${JSON.stringify(frame)}; window.__STUDIO_ASSETS__ = ${JSON.stringify(assets).replace(/</g, "\\u003c")};</script>\n<script>window.__STUDIO_PARAMS__`);
  }
  const head = studioHead({ params, frame, assets });
  if (/<head[^>]*>/i.test(source)) return source.replace(/<head[^>]*>/i, m => `${m}\n${head}`);
  return source.replace(/<html[^>]*>/i, m => `${m}<head>${head}</head>`);
}

/** Things that make a composition render differently each time (or not at all offline). */
export function compositionHazards(source) {
  const checks = [
    [/Math\.random\s*\(/, "uses Math.random(); use studio.random(seed) so every render is identical"],
    [/Date\.now\s*\(|new Date\s*\(\s*\)|performance\.now\s*\(/, "reads the clock; animate from the t passed to studio.onSeek (or CSS/Web Animations) instead"],
    [/set(Timeout|Interval)\s*\(/, "uses timers; frames are rendered by seeking, so timers do not advance with the video"],
    [/\b(const|let)\s+(top|parent|self|name|status|origin|opener|closed|frames|length|location|history)\s*=/, "declares a variable named like a window global (top, name, status, ...); at page level that throws and nothing is drawn: rename it"],
    // the preview serves pages under a CSP without 'unsafe-eval': code built from a string throws there and the page
    // draws nothing (s05c's action-stream, 2026-12-11: blank in the preview, only its captions showed)
    [/\bnew\s+Function\s*\(|(^|[^.\w])eval\s*\(/, "evaluates code from a string (eval / new Function); the preview's pages forbid it and nothing is drawn: call the function directly"],
    [/(src|href)\s*=\s*["']https?:|fetch\s*\(\s*["']https?:|import\s+[^;]*["']https?:/, "loads from the network; import the file as an asset and use studio.asset(id)"],
  ];
  return checks.filter(([re]) => re.test(source)).map(([, message]) => message);
}
