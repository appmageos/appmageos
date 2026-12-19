// The dock's pinned apps, one list for every workspace or one list per workspace.
//
// With "Show only this workspace's windows" on (desktop-behavior.isolateWorkspaces, the default),
// each workspace has its own pinned apps, stored in the dock settings as
// workspacePinnedAppIds: {"<n>": [...]}, n the workspace number (1-based, row by row, as people
// count them). A workspace with no list of its own yet shows a copy of the one global list
// (pinnedAppIds), and the first pin or unpin there stores that copy with the change: so on first
// enable every workspace starts from today's list, and a newly added workspace starts from it too.
// With the option off, the global list is read and changed, exactly as before; the per-workspace
// lists stay stored (a removed workspace's list too), unused until the option is on again.

export const DEFAULT_PINNED_APP_IDS = Object.freeze(["org.appmage.Browser", "org.appmage.Terminal", "org.appmage.Files", "org.appmage.TextEditor", "org.appmage.Office"]);

/** The workspace number (1-based, row by row) of a compositor target, or null. */
export function workspaceNumber(target) {
  const x = Number(target?.workspaceX), y = Number(target?.workspaceY), width = Number(target?.gridWidth);
  if (![x, y, width].every(Number.isInteger) || x < 0 || y < 0 || width < 1) return null;
  return y * width + x + 1;
}

const validNumber = (n) => Number.isInteger(n) && n >= 1 && n <= 81;

/**
 * Which list a read or change applies to: {scope: "workspace", workspace: n} when isolating with a known
 * workspace, else {scope: "global"}.
 */
export function pinScope({ isolate, workspace }) {
  return isolate && validNumber(workspace) ? { scope: "workspace", workspace } : { scope: "global", workspace: null };
}

function globalList(settings, fallback) {
  return Array.isArray(settings?.pinnedAppIds) ? [...settings.pinnedAppIds] : [...fallback];
}

/** The pinned app ids shown for `scope` (see pinScope). */
export function pinnedFor(settings, scope, fallback = DEFAULT_PINNED_APP_IDS) {
  if (scope?.scope === "workspace") {
    const own = settings?.workspacePinnedAppIds?.[String(scope.workspace)];
    if (Array.isArray(own)) return [...own];
  }
  return globalList(settings, fallback);
}

/** The dock settings with `ids` stored as the list for `scope`; every other list is kept. */
export function withPinned(settings, scope, ids) {
  const current = settings && typeof settings === "object" ? settings : {};
  if (scope?.scope !== "workspace") return { ...current, pinnedAppIds: [...ids] };
  const lists = current.workspacePinnedAppIds && typeof current.workspacePinnedAppIds === "object" && !Array.isArray(current.workspacePinnedAppIds)
    ? current.workspacePinnedAppIds : {};
  return { ...current, workspacePinnedAppIds: { ...lists, [String(scope.workspace)]: [...ids] } };
}
