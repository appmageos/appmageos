// Windows after a monitor changed. The compositor moves the windows of an unplugged monitor to another one,
// but when a monitor gets smaller (resolution, scale, rotation) it keeps each window's size, so a window can be
// larger than the screen or mostly past its edge. This brings those back.

/** Where a window goes to be reachable in `area`, or null when it already is. A window hanging a little over an edge stays. */
export function visiblePlace(rect, area) {
  if (!(rect?.width > 0) || !(area?.width > 0) || !(area?.height > 0)) return null;
  const width = Math.min(rect.width, area.width);
  const height = Math.min(rect.height, area.height);
  const centre = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  const lost = centre.x < area.x || centre.x > area.x + area.width || centre.y > area.y + area.height || rect.y < area.y;
  if (!lost && width === rect.width && height === rect.height) return null;
  const within = (value, start, length, own) => Math.round(Math.min(Math.max(value, start), start + length - own));
  return { x: within(rect.x, area.x, area.width, width), y: within(rect.y, area.y, area.height, height), width, height };
}

/**
 * Brings back every window that cannot be reached, on the workspace each monitor shows now (the compositor
 * places a window relative to that one). Full-screen windows are the compositor's own size and stay.
 * @returns {Promise<number>} how many windows moved
 */
export async function rescueWindows(compositor) {
  const views = await compositor.listViews();
  const targets = (await compositor.call("appmage/get-workspaces"))?.targets || [];
  let moved = 0;
  for (const view of views) {
    const screen = targets.find((t) => t.output === view.output);
    if (!screen || view.minimized || !view.workspace) continue;
    if (view.workspace.x !== screen.workspaceX || view.workspace.y !== screen.workspaceY) continue;
    const now = await compositor.call("appmage/set-view-geometry", { id: view.id, query: true });
    if (!now?.workarea || (now.x === 0 && now.y === 0 && now.width === screen.logicalWidth && now.height === screen.logicalHeight)) continue;
    const place = visiblePlace(now, now.workarea);
    if (!place) continue;
    const reply = await compositor.call("appmage/set-view-geometry", { id: view.id, ...place });
    if (!reply?.error) moved += 1;
  }
  return moved;
}
