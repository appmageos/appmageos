// 2026-12-10 default, showcase s04b take 4: "open my Downloads folder" launched Files and the reply said
// "I've opened your downloads folder" at once, while the window still read "Opening application…" (it
// took 7 s on a busy machine). An app the Assistant opens is "opened" once its window is up: its page
// registered with the UI controller and ready. Until then the launch is not confirmed.

/** How long an Assistant launch waits for the app's window to be up and ready. */
export const SHOWN_WAIT_MS = 12_000;

/** The ready UI target for a launched window (by its window instance id, or else its app id), or null. */
export function shownTarget(targets, { windowInstanceId = null, appId = null } = {}) {
  const list = Array.isArray(targets) ? targets : [];
  const mine = windowInstanceId ? list.filter((t) => t?.windowInstanceId === windowInstanceId) : list.filter((t) => appId && t?.appId === appId);
  return mine.find((t) => t.readinessPhase === "ready") || null;
}

/**
 * Waits until the launched window is up. `targets()` lists the UI controller's live targets. Returns
 * { shown, ms }. Never throws: a controller that cannot be read is "not known", not "shown".
 */
export async function waitShown(targets, ids, { timeoutMs = SHOWN_WAIT_MS, pollMs = 150, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const started = now();
  for (;;) {
    let found = null;
    try { found = shownTarget(await targets(), ids); } catch { found = null; }
    if (found) return { shown: true, ms: now() - started };
    if (now() - started >= timeoutMs) return { shown: false, ms: now() - started };
    await sleep(pollMs);
  }
}

/** A launch's result with what was seen: confirmed when the window is up, not confirmed (and said so) when not. */
export function withShown(launched, { shown, ms }, name = "The app") {
  if (shown) return { ...launched, shown: true, verified: true, shownMs: ms };
  return { ...launched, shown: false, verified: false,
    error: `${name} did not show within ${Math.round(ms / 1000)} s: its window is still loading or closed. Do not say it opened; say it is still opening, or check again.` };
}

/** A launch whose window is one of our in-shell pages (they register with the UI controller). */
export function waitsForShown(launched) {
  return Boolean(launched && typeof launched === "object" && launched.success !== false
    && launched.windowInstanceId && launched.mode === "component");
}

// s09 on the default VM 2026-12-11: "Install and open the top-rated habit tracker" installed and launched the app (its own
// window, launch mode external) and the reply said "I can't see its window yet" both takes: only in-shell pages were
// waited for. An app in its own window is shown once the compositor lists its window.

/** A launch whose window is the app's own (an installed app or a web app), not an in-shell page. */
export function waitsForOwnWindow(launched) {
  return Boolean(launched && typeof launched === "object" && launched.success !== false
    && launched.windowInstanceId && (launched.mode === "external" || launched.mode === "web"));
}

/** The compositor window of a launched app, by window instance id, app id or its name as the title, or null. */
export function ownWindow(windows, { windowInstanceId = null, appId = null, name = null } = {}) {
  const list = Array.isArray(windows) ? windows : [];
  return list.find((w) => w && ((windowInstanceId && (w.windowInstanceId === windowInstanceId || String(w.title || "").includes(windowInstanceId)))
    || (appId && (w.appId === appId || w.nativeAppId === appId || w.app === appId))
    || (name && String(w.title || "").trim() === name))) || null;
}

/** Waits until the app's own window is listed; { shown, ms }. Not seen is "not known": the launch result is left as it was. */
export async function waitOwnWindow(windows, ids, { timeoutMs = SHOWN_WAIT_MS, pollMs = 250, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const started = now();
  for (;;) {
    let found = null;
    try { found = ownWindow(await windows(), ids); } catch { found = null; }
    if (found) return { shown: true, ms: now() - started };
    if (now() - started >= timeoutMs) return { shown: false, ms: now() - started };
    await sleep(pollMs);
  }
}

// How long the Assistant waits for an app to open before it tells the person it is starting. The first start of a
// Windows app in a new Box took over a minute, and the call was silent all that time (a test VM, 2026-12-18).
export const ASSISTANT_LAUNCH_WAIT_MS = 6000;

/** The launch's result, or "still starting" once the wait is over; the launch itself always runs on. */
export async function launchWithin(launch, name, waitMs = ASSISTANT_LAUNCH_WAIT_MS, onLateFailure = () => {}) {
  let timer = null;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve(null), waitMs); });
  try {
    const result = await Promise.race([launch, late]);
    if (result !== null) return result;
    launch.catch(onLateFailure);
    return { success: true, starting: true, app: name,
      note: "Still starting: it opens by itself when it is ready, and a message on screen says so if it fails. Say it is starting, not that it is open. Do not launch it again." };
  } finally { clearTimeout(timer); }
}
