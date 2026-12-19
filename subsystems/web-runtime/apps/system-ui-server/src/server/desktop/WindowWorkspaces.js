// Which workspace each window is on, so the dock can show only this workspace's windows.
//
// The window list (the shell's foreign-toplevel bridge) has no workspace; the compositor's views do
// (`appmage/list-views`: the view's main workspace, the one most of it is on, and its output). The
// two lists have different ids, so a window is paired with its view by app id and title, and among
// windows with the same app id and title by creation order: the shell's `sequence` and the view ids
// both only grow. In-shell app windows carry their instance id in the title, so they pair exactly.
// A window with no matching view gets no workspace (callers treat it as on every workspace).

const key = (appId, title) => `${appId ?? ""}\u0000${title ?? ""}`;

/**
 * @param {object[]} rawWindows  toplevel bridge records: {id, app_id, title, sequence}
 * @param {object[]} views       compositor views: {id, appId, title, toplevel, workspace: {x, y}, output}
 * @returns {Map<string, {x: number, y: number, output: string|null, viewId: number}>} raw window id -> workspace and view
 */
export function pairWindowWorkspaces(rawWindows, views) {
  const result = new Map();
  if (!Array.isArray(rawWindows) || !Array.isArray(views)) return result;
  const groups = new Map();
  for (const view of views) {
    if (!view || view.toplevel === false || !view.workspace) continue;
    if (!Number.isInteger(view.workspace.x) || !Number.isInteger(view.workspace.y)) continue;
    const k = key(view.appId, view.title);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(view);
  }
  for (const list of groups.values()) list.sort((a, b) => Number(a.id) - Number(b.id));

  const windowGroups = new Map();
  rawWindows.forEach((win, position) => {
    if (!win?.id) return;
    const k = key(win.app_id, win.title);
    if (!windowGroups.has(k)) windowGroups.set(k, []);
    windowGroups.get(k).push({ win, position });
  });
  for (const [k, list] of windowGroups) {
    const candidates = groups.get(k);
    if (!candidates?.length) continue;
    list.sort((a, b) => (Number.isSafeInteger(a.win.sequence) ? a.win.sequence : Infinity)
      - (Number.isSafeInteger(b.win.sequence) ? b.win.sequence : Infinity) || a.position - b.position);
    // Same count: n-th window is the n-th view. Otherwise only an unambiguous answer: all candidates on one workspace.
    const same = candidates.every(v => sameWorkspace(v, candidates[0]));
    list.forEach(({ win }, index) => {
      const view = candidates.length === list.length ? candidates[index] : (same ? candidates[0] : null);
      if (view) result.set(String(win.id), { x: view.workspace.x, y: view.workspace.y, output: view.output || null, viewId: Number(view.id) });
    });
  }
  return result;
}

function sameWorkspace(a, b) {
  return a.workspace.x === b.workspace.x && a.workspace.y === b.workspace.y && (a.output || "") === (b.output || "");
}

