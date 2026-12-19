// WindowSize -- an app window asks for a new size (mini mode, per-mode sizes).
//
// One path for both window kinds: an in-shell window goes through the desktop handler's
// configure_window, a native-process window through AppMageWindow "set-size". A Wayland client
// cannot place itself, so this only sizes; placement stays the compositor's.

const MIN_WIDTH = 240; // WindowModeControl's smallest mini card
const MIN_HEIGHT = 200;

/** The size an app window can request: whole pixels, never under the shell's own minimum. */
export function clampWindowSize({ width, height }) {
  return { width: Math.max(MIN_WIDTH, Math.round(Number(width) || 0)), height: Math.max(MIN_HEIGHT, Math.round(Number(height) || 0)) };
}

/** Ask the shell to resize this window. Returns false when no window bridge exists (a browser). */
export function requestWindowSize({ windowInstanceId, width, height, minWidth = MIN_WIDTH, minHeight = MIN_HEIGHT }) {
  const size = clampWindowSize({ width, height });
  const desktop = window.webkit?.messageHandlers?.desktop;
  if (desktop && windowInstanceId) {
    desktop.postMessage(JSON.stringify({ action: "configure_window", id: windowInstanceId, properties: size }));
    return true;
  }
  if (window.AppMageWindow?.control) {
    window.AppMageWindow.control("set-size", { ...size, minWidth: Math.min(minWidth, size.width), minHeight: Math.min(minHeight, size.height) });
    return true;
  }
  return false;
}

/** The rect that keeps a window of this size on its screen, from where it is now; null when it
 * already fits. `view` is the compositor's view of the window (output-local x/y), `screen` the
 * output's logical size. */
export function onScreenRect(view, { width, height }, screen) {
  const x = Number(view?.localX ?? view?.x), y = Number(view?.localY ?? view?.y);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !(screen?.width > 0) || !(screen?.height > 0)) return null;
  if (x + width <= screen.width && y + height <= screen.height && x >= 0 && y >= 0) return null;
  return {
    x: Math.max(0, Math.min(x, screen.width - width)), y: Math.max(0, Math.min(y, screen.height - height)),
    width: Math.min(width, screen.width), height: Math.min(height, screen.height)
  };
}

/** After a window grows, slide it back onto its screen if it now runs past an edge: a Wayland
 * client cannot move itself, so the compositor places it (DesktopWindowRpc.placeWindow). */
export async function keepWindowOnScreen({ rpc, appId, windowInstanceId, width, height, screen = globalThis.screen }) {
  const listed = await rpc("DesktopWindowRpc.listCompositorViews", {});
  const view = (listed?.views || []).find((v) => typeof v.title === "string" && v.title.includes(windowInstanceId));
  const rect = onScreenRect(view, { width, height }, { width: screen?.availWidth, height: screen?.availHeight });
  if (!rect) return null;
  await rpc("DesktopWindowRpc.placeWindow", { app: appId, rect });
  return rect;
}
