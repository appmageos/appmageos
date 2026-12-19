// The one place the desktop decides "something is full screen here", from the window list the shell already
// broadcasts (desktop-window-state-changed) and the compositor's current workspaces (compositor-state-changed).
// The panel and dock are covered by the compositor itself, which lifts a full-screen window above them while it is
// the front window of its output's current workspace (wayfire promotion-manager.hpp). Parts drawn above every
// window (the avatar, the Assistant's orb) follow the same rule from here.

/**
 * Is `win` on the workspace shown now on its output? `state` is the compositor's own state
 * (DesktopWindowRpc.getWorkspaceState / compositor-state-changed). Unknown (no workspace on the window, no state,
 * an output not in the state) counts as here, so missing data never hides a window.
 */
export function isOnCurrentWorkspace(win, state) {
  const ws = win?.workspace;
  const targets = Array.isArray(state?.targets) ? state.targets.filter(target => target?.current) : [];
  if (!ws || !targets.length) return true;
  const current = ws.output ? targets.find(target => target.output === ws.output) : targets[0];
  if (!current) return true;
  return current.workspaceX === ws.x && current.workspaceY === ws.y;
}

const isActive = win => Boolean(win.active || win.focused);

/**
 * Does a full-screen window cover `output` now? A menu or the launcher takes the keyboard without uncovering the
 * panel, so the full-screen window need not be the active one; another active window in front of it does uncover it.
 * A window whose output is unknown counts only while active (or when there is one output). Without `output` (a page
 * that does not know its own), only the active window counts.
 */
export function fullscreenCovers(windows, { output = null, state = null } = {}) {
  const shown = (Array.isArray(windows) ? windows : []).filter(win => win && !win.minimized);
  if (!output) return shown.some(win => win.fullscreen && isActive(win));
  const outputs = new Set((state?.targets || []).map(target => target?.output));
  const here = shown.filter(win => {
    const own = win.workspace?.output;
    return (own ? own === output : isActive(win) || outputs.size < 2) && isOnCurrentWorkspace(win, state);
  });
  return here.some(win => win.fullscreen) && !here.some(win => isActive(win) && !win.fullscreen);
}
