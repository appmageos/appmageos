// Act on an app's window by naming the app, and confirm the result.
//
// DesktopWindowRpc.performAction needs a compositor window id, which a person (or the Assistant)
// never has: they say "minimize Files". windowAction finds the window from the app, runs the
// action, then reads the windows again until the state matches (or 2 s pass) and returns
// { ok, verified, observed }, so a caller can say what actually happened.

export const WINDOW_ACTIONS = Object.freeze(["minimize", "restore", "maximize", "unmaximize", "close", "focus", "fullscreen", "unfullscreen"]);

const norm = (value) => String(value || "").toLowerCase().replace(/[^a-z0-9]/gu, "");

/** The window of `app` (an app id like org.appmage.Files, or a name like "files" / "Text Editor").
 * Prefers the active window, then a visible one. */
export function findAppWindow(windows, app, { byTitle = false } = {}) {
  const want = norm(app);
  if (!want) return null;
  const score = (w) => {
    const id = String(w.appId || "");
    if (id === app) return 3;
    const last = norm(id.split(".").pop());
    if (last === want || norm(w.title) === want) return 2;
    if (norm(id).includes(want) || (want.length >= 4 && last.includes(want))) return 1;
    // A window named by what it shows: "report.md", "march report" (2026-12-07 test laptop g.win.find2:
    // "bring up the window where the march report is open" found no way to name that window).
    // Never for close: a title naming another app's window is not that app.
    if (byTitle && titled(w.title, app)) return 1;
    return 0;
  };
  const candidates = windows.map((w) => ({ w, s: score(w) })).filter((c) => c.s > 0);
  if (!candidates.length) return byTitle ? partlyTitled(windows, app) : null;
  candidates.sort((a, b) => b.s - a.s || Number(Boolean(b.w.active)) - Number(Boolean(a.w.active)) || Number(!b.w.minimized) - Number(!a.w.minimized));
  return candidates[0].w;
}

/** Whether a window title holds the words: the name as given ("report.md"), or each word of
 * three letters or more ("march report" in "March report — Editor"). */
function titled(title, words) {
  const have = String(title || "").toLowerCase();
  const said = String(words || "").toLowerCase().trim();
  if (!have || said.length < 4) return false;
  if (have.includes(said)) return true;
  const parts = said.split(/[^\p{L}\p{N}]+/u).filter((p) => p.length >= 3);
  return parts.length > 0 && parts.every((p) => have.includes(p));
}

// Words that say how a window is named, not which one ("the window with the march report").
const NOT_A_NAME = new Set(["window", "windows", "with", "where", "that", "this", "open", "opened", "shows", "showing", "file", "document", "app", "the", "one"]);
/**
 * The one window whose title holds the most of the words, when none holds them all: "the march
 * report" is the editor showing "report.md -- Text Editor" (2026-12-08 run 041554,
 * g.today.win.front: the title names the file, the person names what is in it). Null when no
 * word of four letters or more is in any title, or two windows hold as many.
 */
function partlyTitled(windows, words) {
  const parts = String(words || "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((p) => p.length >= 4 && !NOT_A_NAME.has(p));
  if (!parts.length) return null;
  const scored = windows.map((w) => ({ w, n: parts.filter((p) => String(w.title || "").toLowerCase().includes(p)).length })).filter((c) => c.n > 0).sort((a, b) => b.n - a.n);
  if (!scored.length || (scored[1] && scored[1].n === scored[0].n)) return null;
  return scored[0].w;
}

/** The compositor action to send, and the state that proves it worked. */
export function actionPlan(action) {
  switch (action) {
    case "minimize": return { send: "minimize", done: (w) => Boolean(w?.minimized) };
    case "restore": return { send: "unminimize", then: "unmaximize", done: (w) => w && !w.minimized && !w.maximized };
    case "maximize": return { send: "maximize", done: (w) => Boolean(w?.maximized) };
    case "unmaximize": return { send: "unmaximize", done: (w) => w && !w.maximized };
    case "fullscreen": return { send: "fullscreen", done: (w) => Boolean(w?.fullscreen) };
    case "unfullscreen": return { send: "unfullscreen", done: (w) => w && !w.fullscreen };
    case "focus": return { send: "activate", done: (w) => w && w.active && !w.minimized };
    case "close": return { send: "close", done: (w) => !w };
    default: return null;
  }
}

const observed = (w) => (w ? { appId: w.appId, title: w.title, open: true, minimized: Boolean(w.minimized), maximized: Boolean(w.maximized), fullscreen: Boolean(w.fullscreen), active: Boolean(w.active) } : { open: false });

/**
 * @param {{ listWindows(): Promise<object[]>, performWindowAction(p: object): Promise<object> }} windows
 * @param {{ app: string, action: string }} request
 */
export async function windowAction(windows, { app, action }, { settleMs = 2000, pollMs = 150, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const plan = actionPlan(action);
  if (!plan) return { ok: false, code: "UNKNOWN_ACTION", error: `Unknown window action "${action}". Use one of: ${WINDOW_ACTIONS.join(", ")}.` };
  const target = findAppWindow(await windows.listWindows(), app, { byTitle: action !== "close" });
  if (!target) return { ok: false, verified: false, code: "NO_WINDOW", error: `${app} has no open window.`, observed: { open: false } };
  if (plan.done(target) && action !== "close") return { ok: true, verified: true, changed: false, observed: observed(target) };
  // Lock the action to the native window that was found. If that window closed and its id
  // now names another one, the shell refuses with STALE_TARGET instead of acting on the wrong window.
  const lock = target.nativeIncarnation ? { expectedIncarnation: target.nativeIncarnation } : {};
  try {
    await windows.performWindowAction({ id: target.id, action: plan.send, ...lock });
  } catch (error) {
    if (error?.code !== "STALE_TARGET") throw error;
    return { ok: false, verified: false, code: "STALE_TARGET", error: `${app}'s window changed before the ${action} was done; nothing was changed. Look again and retry.` };
  }
  if (plan.then) await windows.performWindowAction({ id: target.id, action: plan.then, ...lock }).catch(() => {});
  let now = null;
  for (let waited = 0; waited <= settleMs; waited += pollMs) {
    now = (await windows.listWindows()).find((w) => w.id === target.id) || null;
    if (plan.done(now)) return { ok: true, verified: true, changed: true, observed: observed(now) };
    await sleep(pollMs);
  }
  return { ok: false, verified: false, code: "NOT_CONFIRMED", error: `The window didn't ${action} (checked for ${settleMs / 1000} s).`, observed: observed(now) };
}

/**
 * The workspace a switch goes to: a number (from 1), or next/previous from the current one.
 * Run 27: "go to the next workspace" switched to workspace 1 twice.
 */
export function workspaceTarget(targets, { index, direction } = {}) {
  const count = targets?.length || 0;
  if (direction) {
    const here = Math.max(0, targets.findIndex((t) => t.current));
    const to = here + 1 + (direction === "next" ? 1 : -1);
    if (to < 1 || to > count) return { ok: false, code: "NO_SUCH_WORKSPACE", error: `There is no ${direction} workspace; this is workspace ${here + 1} of ${count}.` };
    return { ok: true, index: to };
  }
  if (!Number.isInteger(index) || index < 1 || index > count) return { ok: false, code: "NO_SUCH_WORKSPACE", error: `There is no workspace ${index}; there are ${count}.` };
  return { ok: true, index };
}
