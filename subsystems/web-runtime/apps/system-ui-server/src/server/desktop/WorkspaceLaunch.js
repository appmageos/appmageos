// Opening an app never takes the person to another workspace while the dock shows only this
// workspace's windows (desktop-behavior.isolateWorkspaces).
//
// An ordinary launch (desktop icon, launcher, dock, Open with, the Assistant) of an app whose one reusable
// window is on another workspace:
//   - an app that can have several windows (launchPolicy "shared": Files, Terminal, Browser, Text Editor, ...)
//     brings up its window on this workspace, the one used last when there are several, never one elsewhere;
//     with none here it opens a new window here; opening a folder or a file never jumps workspace;
//   - a single-window app (launchPolicy "singleton": Settings, App Center, the Assistant, ...) has its window
//     moved here, then focused as before.
// A reusable window already here, no such window yet, an explicit "new"/"restore"/"warm"/"autostart" start, a
// background start, or the option off: unchanged.

const ORDINARY = new Set([undefined, null, "", "default"]);

/** The compositor view of the app window with this shell window instance id ("<title> | <id> - AppMageOS - <app>"). */
export function viewForInstance(views, windowInstanceId) {
  if (!Array.isArray(views) || !windowInstanceId) return null;
  const marker = `| ${windowInstanceId} - AppMageOS - `;
  return views.find(view => view && view.toplevel !== false && typeof view.title === "string" && view.title.includes(marker)) || null;
}

/** The shell window instance id in an app window's title, or null. */
export function instanceOfView(view) {
  return /\| (\S+) - AppMageOS - /u.exec(String(view?.title || ""))?.[1] || null;
}

/** The current workspace target on `output` (any output when none is given). */
function currentTarget(state, output) {
  const current = Array.isArray(state?.targets) ? state.targets.filter(target => target?.current) : [];
  return (output && current.find(target => target.output === output)) || current[0] || null;
}

/**
 * @returns {{action: "default"} | {action: "new"} | {action: "focus", viewId: number, windowInstanceId: string}
 *   | {action: "move", viewId: number, x: number, y: number}}
 */
export function workspaceLaunchPlan({ isolate, launchPolicy, startupIntent, background, appId, windowInstanceId, views, state, focusTimes }) {
  if (!isolate || background || !ORDINARY.has(startupIntent)) return { action: "default" };
  if (launchPolicy !== "shared" && launchPolicy !== "singleton") return { action: "default" };
  if (launchPolicy === "shared" && appId && Array.isArray(views)) {
    // Every in-shell window of the app, wherever it is; the one to bring up is on this workspace.
    const mine = views.filter(v => v && v.toplevel !== false && v.workspace && typeof v.title === "string"
      && v.title.endsWith(` - AppMageOS - ${appId}`) && instanceOfView(v));
    const here = mine.filter(v => {
      const target = currentTarget(state, v.output);
      return target && v.workspace.x === target.workspaceX && v.workspace.y === target.workspaceY;
    });
    if (here.length) {
      const times = focusTimes instanceof Map ? focusTimes : new Map();
      const last = [...here].sort((a, b) => (times.get(Number(b.id)) ?? -1) - (times.get(Number(a.id)) ?? -1)
        || Number(Boolean(b.activated)) - Number(Boolean(a.activated)) || Number(b.id) - Number(a.id))[0];
      return { action: "focus", viewId: Number(last.id), windowInstanceId: instanceOfView(last) };
    }
    if (mine.length && currentTarget(state, mine[0].output)) return { action: "new" };
  }
  const view = viewForInstance(views, windowInstanceId);
  const target = currentTarget(state, view?.output);
  if (!view?.workspace || !target) return { action: "default" };
  if (view.workspace.x === target.workspaceX && view.workspace.y === target.workspaceY) return { action: "default" };
  if (launchPolicy === "shared") return { action: "new" };
  return { action: "move", viewId: Number(view.id), x: target.workspaceX, y: target.workspaceY };
}
