// Place an app's window the way a person asks: "snap Files to the left", "keep the
// calculator on top", "move the browser to workspace 2". Named by the app, like windowAction.
//
// The window list (foreign-toplevel bridge) and the compositor's views have different ids; a
// window is matched to its view by its title, then by app id. Each change is confirmed from the
// compositor afterwards: snapping by the view's new geometry, moving by the view's workspace, and
// keep-on-top by the compositor's own reply (views do not report it).
import { findAppWindow } from "./WindowActions.js";
import { SLOTS, slotName, slotRect, absoluteRect } from "./WindowSlots.js";
import { anchorPoint, isAnchor } from "./anchors.js";
import { moveToMonitor } from "./WindowMonitor.js";

export const SIDES = Object.freeze(["left", "right"]);

/** The compositor view for a window from the window list. */
export function viewFor(views, win) {
  const toplevels = views.filter((v) => v && v.toplevel !== false);
  // The window list already paired it (WindowWorkspaces.js): two windows with one title stay apart.
  const paired = Number.isInteger(win.viewId) ? toplevels.find((v) => Number(v.id) === win.viewId) : null;
  if (paired) return paired;
  return toplevels.find((v) => win.title && v.title === win.title)
    || toplevels.find((v) => win.appId && (v.appId === win.appId || (typeof v.title === "string" && v.title.endsWith(`AppMageOS - ${win.appId}`))))
    || null;
}

/** The window a request means: exactly WINDOWID (while it is still that window), else an app's window. */
export function requestedWindow(windows, { app, windowId, expectedIncarnation }) {
  if (!windowId) return findAppWindow(windows, app);
  return windows.find((w) => (w.id === windowId || w.compositorId === windowId) && (!expectedIncarnation || w.nativeIncarnation === expectedIncarnation)) || null;
}

/** Workspace n (1-based, row by row) as grid coordinates, or null when outside the grid. */
export function workspaceCell(n, gridWidth, gridHeight) {
  const index = Number(n) - 1;
  if (!Number.isInteger(index) || index < 0 || index >= gridWidth * gridHeight) return null;
  return { x: index % gridWidth, y: Math.floor(index / gridWidth) };
}

/** Half of the work area on one side. */
export function halfOf(workarea, side) {
  return slotRect(workarea, side);
}

const near = (a, b, slack) => Math.abs(Number(a) - Number(b)) <= slack;
/** A window is where it was asked to be (an app may round its size to its own steps). */
const fits = (got, want) => near(got?.x, want.x, 8) && near(got?.y, want.y, 8) && near(got?.width, want.width, 24) && near(got?.height, want.height, 24);

/**
 * @param {{ listWindows(): Promise<object[]>, performWindowAction(p: object): Promise<object> }} windows
 * @param {{ call(method: string, data?: object): Promise<object>, listViews(): Promise<object[]> }} compositor
 * @param {{ app: string, windowId?: string, side?: "left"|"right", onTop?: boolean, workspace?: number, monitor?: {output?: string, direction?: string} }} request
 */
/**
 * The rectangle a request asks for in a work area: a slot (side is the older name for a half),
 * an exact rectangle in pixels (rect), or one as shares of the work area (rect with relative).
 */
export function wantedRect(workarea, { side, slot, rect }) {
  if (rect && isAnchor(rect.align)) return alignedRect(workarea, rect);
  if (rect) {
    if (rect.relative) return absoluteRect(workarea, rect);
    return absoluteRect(workarea, {
      x: (rect.x - workarea.x) / workarea.width, y: (rect.y - workarea.y) / workarea.height,
      width: rect.width / workarea.width, height: rect.height / workarea.height,
    });
  }
  return slotRect(workarea, slot ?? side);
}

/**
 * A window of an exact size (pixels, or shares of the work area with relative) at one of the nine anchors
 * ("center", "middle-right", ...), `margin` pixels in from the edges it touches; never larger than the work area.
 * "Centre the Assistant at 1100 by 820", "dock a 400 by 860 window on the right".
 */
export function alignedRect(workarea, { width, height, relative = false, align, margin = 0 }) {
  const w = Math.round(Math.max(160, Math.min(workarea.width, relative ? width * workarea.width : width)));
  const h = Math.round(Math.max(120, Math.min(workarea.height, relative ? height * workarea.height : height)));
  const room = Math.max(0, Math.min(Number(margin) || 0, (workarea.width - w) / 2, (workarea.height - h) / 2));
  return { ...anchorPoint(workarea, { width: w, height: h }, align, room), width: w, height: h };
}

export async function placeWindow(windows, compositor, { app, windowId, expectedIncarnation, side, slot, rect, onTop, workspace, monitor }, { settleMs = 1500, pollMs = 150, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  if (side === undefined && slot === undefined && rect === undefined && onTop === undefined && workspace === undefined && monitor === undefined) {
    return { ok: false, code: "INVALID_INPUT", error: `Say where: slot (${SLOTS.join(", ")}), rect ({x, y, width, height}), onTop (true or false), workspace (a number) or monitor.` };
  }
  if (side !== undefined && !SIDES.includes(side)) return { ok: false, code: "INVALID_INPUT", error: `side must be one of: ${SIDES.join(", ")}.` };
  if (slot !== undefined && !slotName(slot)) return { ok: false, code: "INVALID_INPUT", error: `slot must be one of: ${SLOTS.join(", ")}.` };
  if (rect !== undefined && !(rect.width > 0 && rect.height > 0 && ((Number.isFinite(rect.x) && Number.isFinite(rect.y)) || isAnchor(rect.align)))) {
    return { ok: false, code: "INVALID_INPUT", error: "rect needs width and height and either x and y or align (center, middle-right, top-left, ...); pixels, or shares of the screen 0-1 with relative: true." };
  }
  const moving = side !== undefined || slot !== undefined || rect !== undefined;
  const win = requestedWindow(await windows.listWindows(), { app, windowId, expectedIncarnation });
  if (!win) return { ok: false, verified: false, code: "NO_WINDOW", error: windowId ? "That window is no longer open." : `${app} has no open window.` };
  let view = viewFor(await compositor.listViews(), win);
  if (!view) return { ok: false, verified: false, code: "NO_VIEW", error: `The compositor has no view for ${app || win.appId}'s window.` };
  const id = Number(view.id);
  const done = {};

  if (onTop !== undefined) {
    const reply = await compositor.call("wm-actions/set-always-on-top", { view_id: id, state: Boolean(onTop) });
    if (reply?.error) return { ok: false, verified: false, code: "COMPOSITOR_REFUSED", error: String(reply.error) };
    done.onTop = Boolean(onTop);
  }

  // First the monitor: a workspace, a slot and pixels are those of the monitor the window is on.
  if (monitor !== undefined) {
    const moved = await moveToMonitor(compositor, { id, ...monitor, ...(windowId ? { focus: true } : {}) });
    if (!moved.ok) return moved;
    done.monitor = moved.monitor;
    view = (await compositor.listViews()).find((v) => Number(v.id) === id) || view;
  }

  if (workspace !== undefined) {
    const state = await compositor.call("appmage/get-workspaces");
    const targets = state?.targets || [];
    const here = targets.find((t) => t.current && (!view.output || t.output === view.output)) || targets.find((t) => t.current);
    const cell = here ? workspaceCell(workspace, here.gridWidth, here.gridHeight) : null;
    if (!cell) return { ok: false, verified: false, code: "NO_SUCH_WORKSPACE", error: `There is no workspace ${workspace}; there are ${here ? here.gridWidth * here.gridHeight : "?"}.` };
    const reply = await compositor.call("vswitch/send-view", { x: cell.x, y: cell.y, "view-id": id });
    if (reply?.error) return { ok: false, verified: false, code: "COMPOSITOR_REFUSED", error: String(reply.error) };
    let moved = false;
    for (let waited = 0; waited <= settleMs && !moved; waited += pollMs) {
      view = (await compositor.listViews()).find((v) => Number(v.id) === id) || view;
      moved = view.workspace?.x === cell.x && view.workspace?.y === cell.y;
      if (!moved) await sleep(pollMs);
    }
    if (!moved) return { ok: false, verified: false, code: "NOT_CONFIRMED", error: `The window didn't reach workspace ${workspace}.`, observed: { workspace: view.workspace } };
    done.workspace = Number(workspace);
  }

  if (moving) {
    // A maximized or full-screen window ignores a new size.
    if (win.maximized) await windows.performWindowAction({ id: win.id, action: "unmaximize" }).catch(() => {});
    if (win.fullscreen) await windows.performWindowAction({ id: win.id, action: "unfullscreen" }).catch(() => {});
    if (win.minimized) await windows.performWindowAction({ id: win.id, action: "unminimize" }).catch(() => {});
    const now = await compositor.call("appmage/set-view-geometry", { id, query: true });
    if (now?.error || !now?.workarea) return { ok: false, verified: false, code: "COMPOSITOR_REFUSED", error: String(now?.error || "No work area") };
    const want = wantedRect(now.workarea, { side, slot, rect });
    let got = null;
    for (let waited = 0; waited <= settleMs; waited += pollMs) {
      if (waited === 0 || (got && !fits(got, want))) await compositor.call("appmage/set-view-geometry", { id, ...want });
      got = await compositor.call("appmage/set-view-geometry", { id, query: true });
      if (fits(got, want)) break;
      await sleep(pollMs);
    }
    if (!fits(got, want)) {
      return { ok: false, verified: false, code: "NOT_CONFIRMED", error: `The window didn't move to ${slot ?? side ?? "that place"}.`, observed: { x: got?.x, y: got?.y, width: got?.width, height: got?.height } };
    }
    if (side !== undefined) done.side = side;
    if (slot !== undefined) done.slot = slotName(slot);
    done.geometry = { x: got.x, y: got.y, width: got.width, height: got.height };
  }

  return { ok: true, verified: true, app: win.appId, ...done };
}
