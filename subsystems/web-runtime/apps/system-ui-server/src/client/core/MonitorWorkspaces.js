// The workspaces of several monitors. The compositor lists every monitor's, each with its own current one, in one
// list, and says how they belong together (workspaceMode): "together" (all switch at once), "main" (only the main
// monitor has several; what is on the others is always there) or "each" (each monitor by itself).

export const WORKSPACE_MODES = Object.freeze(["together", "main", "each"]);

/** The monitor whose workspaces a person on monitor `here` switches; `here` is the one in use when not given. */
export function workspaceOutput(state, here = "") {
  if (state?.workspaceMode === "main" && state.mainOutput) return state.mainOutput;
  return here || state?.activeOutput || "";
}

/** Its workspaces, never every monitor's in a row; those of the first monitor listed when it is not in the list. */
export function workspacesFor(state, here = "") {
  const list = Array.isArray(state?.targets) ? state.targets : [];
  const wanted = workspaceOutput(state, here);
  const output = list.some(target => target?.output === wanted) ? wanted : list[0]?.output;
  return list.filter(target => target?.output === output);
}

/** The current one of them; null when unknown. */
export function currentWorkspaceFor(state, here = "") {
  return workspacesFor(state, here).find(target => target.current) || null;
}

/** What `monitors` in the workspace settings may be; anything else is the default. */
export function workspaceMode(settings) {
  return WORKSPACE_MODES.includes(settings?.monitors) ? settings.monitors : "together";
}
