/**
 * Opens Quick Look on a list of files at one of them. Any surface can call this, or send the same
 * DesktopWindowRpc.openTransientSurface request itself: Files, desktop icons, the launcher's file results, file pickers.
 * Only plain data crosses: path, name, isDir, size.
 */
export const QUICK_LOOK_MAX = 2000;

export function quickLookRequest(items, index = 0) {
  const list = (Array.isArray(items) ? items : []).filter(item => typeof item?.path === "string");
  const at = Math.max(0, Math.min(list.length - 1, Number(index) || 0));
  // keep the window of the list around the chosen file when a folder is huge
  const start = Math.max(0, Math.min(at - Math.floor(QUICK_LOOK_MAX / 2), list.length - QUICK_LOOK_MAX));
  const slice = list.slice(start, start + QUICK_LOOK_MAX).map(({ path, name, isDir, size, isSymlink }) => ({ path, name, isDir: Boolean(isDir), size: Number(size) || 0, isSymlink: Boolean(isSymlink) }));
  return {
    component: "quick_look", lane: "modal",
    placement: "center",
    behavior: { keyboard: "exclusive", dismissOnEscape: true, dismissOnOutsideClick: true, dismissOnFocusLoss: true },
    props: { items: slice, index: at - start }
  };
}

export async function openQuickLook(rpc, items, index = 0) {
  const request = quickLookRequest(items, index);
  if (!request.props.items.length) return null;
  return rpc("DesktopWindowRpc.openTransientSurface", request);
}
