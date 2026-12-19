/**
 * Open timings for the speed budget (`just perf-budget`).
 *
 * Every page keeps its last open timings in `window.__osOpenTimings`, which the budget reads through
 * `os-cfg ui eval`. Times are wall-clock milliseconds (Date.now()), so they compare directly with
 * the server's own stamps (a transient surface's `openedAt`, a launch's `launchedAt`) on the same machine.
 *
 * - kind "surface": a shell surface (launcher, Quick Settings, a menu…) from the server's open request
 *   to the first frame drawn with it shown.
 * - kind "page": a page from navigation start to ready (onReady) and the first frame after that.
 * - kind "show": a page that was hidden (a resident window) becoming visible, to its next frame.
 *
 * "Drawn" is two animation frames after the change: the first runs before the change is painted, the
 * second after that paint was handed to the compositor. Nothing here waits on or delays the UI.
 */
const KEY = "__osOpenTimings";
const MAX = 64;

function now() { return Date.now(); }

export function openTimings(win = globalThis) {
  if (!win[KEY]) win[KEY] = [];
  return win[KEY];
}

export function recordTiming(entry, win = globalThis) {
  const list = openTimings(win);
  list.push(entry);
  if (list.length > MAX) list.splice(0, list.length - MAX);
  return entry;
}

/** Resolves with the time of the second animation frame from now (see above). */
export function afterNextPaint(win = globalThis) {
  const raf = typeof win.requestAnimationFrame === "function" ? win.requestAnimationFrame.bind(win) : null;
  if (!raf) return Promise.resolve(now());
  return new Promise((resolve) => raf(() => raf(() => resolve(now()))));
}

/** The element's layout box, before transforms: an opening animation (scale, slide) is not a jump. */
function box(element) {
  if (!element) return null;
  if (Number.isFinite(element.offsetWidth)) {
    let x = 0, y = 0;
    for (let node = element; node; node = node.offsetParent) { x += node.offsetLeft || 0; y += node.offsetTop || 0; }
    return { x: Math.round(x), y: Math.round(y), width: Math.round(element.offsetWidth), height: Math.round(element.offsetHeight) };
  }
  const rect = element.getBoundingClientRect?.();
  return rect ? { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) } : null;
}

/** How far the surface moved or resized after its first frame (its content arriving late). */
export function layoutShift(first, later) {
  if (!first || !later) return null;
  return Math.max(Math.abs(later.x - first.x), Math.abs(later.y - first.y), Math.abs(later.width - first.width), Math.abs(later.height - first.height));
}

/**
 * Time one shell surface opening: call painted({ element }) once it has been shown. With an element,
 * the entry also gets `shiftPx` a moment later: how far the surface moved or resized after its first
 * frame, so a surface that jumps when its data arrives shows up in the budget.
 */
export function timeSurfaceOpen(name, { requestedAt = null, requestId = null, settleMs = 700 } = {}, win = globalThis) {
  const receivedAt = now();
  return {
    async painted({ element = null, ...extra } = {}) {
      const paintedAt = await afterNextPaint(win);
      const from = Number.isFinite(requestedAt) ? requestedAt : receivedAt;
      const entry = recordTiming({ kind: "surface", name, requestId, requestedAt: from, receivedAt, paintedAt, ms: paintedAt - from, ...extra }, win);
      const first = box(element);
      if (first) {
        entry.box = first;
        (win.setTimeout || setTimeout)(() => { entry.shiftPx = layoutShift(first, box(element)); }, settleMs);
      }
      return entry;
    }
  };
}

/** Record this page's load and every later hidden-to-visible show. Installed once per page. */
export function watchPageTimings(appClient, win = globalThis) {
  if (win.__osOpenTimingsWatched) return;
  win.__osOpenTimingsWatched = true;
  const doc = win.document;
  const name = win.location?.pathname || "";
  const navStart = Math.round(Number(win.performance?.timeOrigin) || now());
  const firstPaint = () => {
    const entries = win.performance?.getEntriesByType?.("paint") || [];
    const paint = entries.find((e) => e.name === "first-contentful-paint") || entries.find((e) => e.name === "first-paint");
    return paint ? Math.round(navStart + paint.startTime) : null;
  };
  appClient?.onReady?.(async () => {
    const readyAt = now();
    const paintedAt = await afterNextPaint(win);
    recordTiming({ kind: "page", name, navStart, firstPaintAt: firstPaint(), readyAt, paintedAt, ms: paintedAt - navStart, hidden: doc?.visibilityState === "hidden" }, win);
  });
  doc?.addEventListener?.("visibilitychange", async () => {
    if (doc.visibilityState !== "visible") return;
    const shownAt = now();
    const paintedAt = await afterNextPaint(win);
    recordTiming({ kind: "show", name, shownAt, paintedAt, ms: paintedAt - shownAt }, win);
  });
}
