/**
 * Geometry for the workspace overview, kept free of DOM so it can be tested: where the current
 * workspace, its neighbours and the thumbnail strip go in the overlay's page, and how a workspace's windows are
 * spread inside its card so none overlap (GNOME's Activities layout: rows of windows at one common scale, each
 * keeping its own shape, never scaled above its real size).
 */

const MARKER = /\s-\sAppMageOS\s-\s(\S+)$/u;

/** A window title without the shell's instance and app-id suffixes ("Inbox | 1a2b - AppMageOS - org.x" -> "Inbox"). */
export function cleanWindowTitle(title) {
  return String(title || "").replace(/\s\|\s.*$/u, "").replace(MARKER, "").trim();
}

/** The app a window belongs to: the app id the shell bakes into hosted windows' titles, else the native app id. */
export function windowAppId(win) {
  return String(win?.title || "").match(MARKER)?.[1] || win?.appId || "";
}

/**
 * The name to show under a window: its own title, unless that is empty or only repeats the app id (some apps
 * title their window with it, e.g. "org.appmage.Files"), then the app's name from the registry.
 */
export function windowLabel(win, appName = "") {
  const title = cleanWindowTitle(win?.title);
  const appId = windowAppId(win);
  if (title && title !== appId) return title;
  return appName || title || "";
}

/**
 * The workspaces of one output. The compositor lists every output's workspaces in one list; shown whole, a second
 * output (a monitor plugged in, HDMI-A-1 on a test laptop) read as extra workspaces appearing.
 * The output is the compositor's active one, else the first listed.
 */
export function oneOutputTargets(targets, activeOutput = "") {
  const list = Array.isArray(targets) ? targets : [];
  const output = list.some(target => target?.output === activeOutput) ? activeOutput : list[0]?.output;
  return list.filter(target => target?.output === output);
}

/**
 * @targets as they will be once workspace @index is current: the overview shows a switch in the same frame and the
 * compositor's answer confirms it. Window geometry is relative to the current workspace, so it shifts with it.
 */
export function withCurrent(targets, index) {
  const next = targets?.[index];
  const was = targets?.find(target => target.current);
  if (!next || !was || next === was) return targets;
  const width = Number(was.logicalWidth) || 0, height = Number(was.logicalHeight) || 0;
  const dx = (next.workspaceX - was.workspaceX) * width, dy = (next.workspaceY - was.workspaceY) * height;
  return targets.map(target => ({
    ...target, current: target === next,
    windows: (target.windows || []).map(win => ({ ...win, x: (Number(win.x) || 0) - dx, y: (Number(win.y) || 0) - dy }))
  }));
}

/** What the overview draws from a compositor state: equal keys need no new layout or pictures. */
export function overviewStateKey(targets) {
  return JSON.stringify((Array.isArray(targets) ? targets : []).map(target => [
    target?.output, target?.workspaceX, target?.workspaceY, Boolean(target?.current),
    (target?.windows || []).map(win => [win.id, win.x, win.y, win.width, win.height, Boolean(win.minimized), win.title])
  ]));
}

/**
 * A window's rectangle on its own workspace. The compositor reports geometry relative to the current workspace,
 * so a window on the workspace to the right has x beyond the output's width.
 */
export function windowLocalRect(win, target, current, output) {
  const dx = ((Number(target?.workspaceX) || 0) - (Number(current?.workspaceX) || 0)) * output.width;
  const dy = ((Number(target?.workspaceY) || 0) - (Number(current?.workspaceY) || 0)) * output.height;
  return { x: (Number(win.x) || 0) - dx, y: (Number(win.y) || 0) - dy, width: Math.max(1, Number(win.width) || 1), height: Math.max(1, Number(win.height) || 1) };
}

/** The most columns the compositor's workspace grid takes (DesktopWindowRpc.configureWorkspaceGrid allows 1 to 9). */
export const MAX_WORKSPACE_COLUMNS = 9;
/** The frame drawn around each thumbnail's picture, the room under it for its name, and under the current card. */
export const THUMB_FRAME = 4;
const THUMB_LABEL = 26;
const CAPTION = 30;
/** The previous and next workspace buttons beside the current card. */
const ARROW = 44;

/**
 * Whether the strip offers "New workspace": the grid (one row of columns, added by DesktopWindowRpc
 * .configureWorkspaceGrid {add: 1}) is below its most columns. An older compositor plugin that does not report the
 * grid counts the columns it lists.
 */
export function canAddWorkspace(targets) {
  const list = Array.isArray(targets) ? targets : [];
  if (!list.length) return false;
  const current = list.find(target => target?.current) || list[0];
  const columns = Number(current?.gridWidth) || (Math.max(...list.map(target => Number(target?.workspaceX) || 0)) + 1);
  return columns < MAX_WORKSPACE_COLUMNS;
}

/**
 * Page rectangles of the overview's parts for a viewport of @width x @height and an output of aspect @aspect:
 * the search field; the thumbnail strip (one picture per workspace, in @count, plus the "New workspace" tile when
 * @addTile), each with a frame around it and its name under it; the current workspace's card, centred, with a
 * caption line under it; the previous/next buttons beside it; and a card per neighbour at @offset positions,
 * placed wholly outside the page (a half-cut neighbour at the screen's edge read as broken), so
 * they only come into view while swiping.
 */
export function stageLayout({ width, height, aspect, count, currentIndex, addTile = false }) {
  const pad = Math.round(Math.max(16, Math.min(40, width * 0.025)));
  const search = { width: Math.min(560, width - 2 * pad), height: 44 };
  search.x = Math.round((width - search.width) / 2);
  search.y = pad;
  const strip = count > 1 || addTile;
  const slots = count + (addTile ? 1 : 0);
  // Pictures 24 px apart: 16 px between their frames.
  const thumbGap = 16 + 2 * THUMB_FRAME;
  let thumbHeight = strip ? Math.round(Math.max(56, Math.min(132, height * 0.13))) : 0;
  let thumbWidth = Math.round(thumbHeight * aspect);
  const room = width - 2 * pad - 2 * THUMB_FRAME;
  if (strip && slots * thumbWidth + (slots - 1) * thumbGap > room) {
    thumbWidth = Math.max(24, Math.floor((room - (slots - 1) * thumbGap) / slots));
    thumbHeight = Math.round(thumbWidth / aspect);
  }
  const stripWidth = strip ? slots * thumbWidth + (slots - 1) * thumbGap : 0;
  const stripY = search.y + search.height + 16 + THUMB_FRAME;
  const at = i => ({ x: Math.round((width - stripWidth) / 2 + i * (thumbWidth + thumbGap)), y: stripY, width: thumbWidth, height: thumbHeight });
  const thumbs = [];
  for (let i = 0; i < (strip ? count : 0); i++) thumbs.push(at(i));
  const add = strip && addTile ? at(count) : null;
  const stageTop = strip ? stripY + thumbHeight + THUMB_FRAME + THUMB_LABEL + 16 : search.y + search.height + 24;
  const stageBottom = height - pad - CAPTION;
  const available = Math.max(80, stageBottom - stageTop);
  // The current workspace takes most of the width, leaving room beside it for the previous/next buttons.
  const maxCardWidth = count > 1 ? Math.min(width * 0.8, width - 2 * (ARROW + 32)) : width * 0.9;
  const cardHeight = Math.max(60, Math.floor(Math.min(available, maxCardWidth / aspect)));
  const cardWidth = Math.floor(cardHeight * aspect);
  const current = { x: Math.round((width - cardWidth) / 2), y: Math.round(stageTop + (available - cardHeight) / 2), width: cardWidth, height: cardHeight };
  const gap = Math.round(Math.max(24, width * 0.03));
  // A neighbour starts where the page ends: none is ever half on screen.
  const step = cardWidth + Math.max(gap, current.x);
  const cards = [];
  for (let i = 0; i < count; i++) {
    const offset = i - currentIndex;
    cards.push({ ...current, x: current.x + offset * step, offset });
  }
  const caption = { x: current.x, y: current.y + cardHeight + 6, width: cardWidth, height: CAPTION - 6 };
  const arrowY = Math.round(current.y + (cardHeight - ARROW) / 2);
  const side = Math.round((current.x - ARROW) / 2);
  const prev = currentIndex > 0 ? { x: side, y: arrowY, width: ARROW, height: ARROW } : null;
  const next = currentIndex < count - 1 ? { x: width - side - ARROW, y: arrowY, width: ARROW, height: ARROW } : null;
  return { search, thumbs, add, current, cards, caption, prev, next };
}

/** Whether @rect lies wholly inside a @width x @height page (a compositor mirror is never clipped by the page). */
export function fullyVisible(rect, width, height) {
  return rect.x >= 0 && rect.y >= 0 && rect.x + rect.width <= width && rect.y + rect.height <= height;
}

/**
 * Spreads @windows (each {width, height} plus an id and its real x/y) inside @area so none overlap: rows of
 * windows at one common scale, rows and windows centred, ordered by where the windows really are (top to bottom,
 * then left to right). @label is the height under each window for its icon and title. Returns one slot per
 * window, in the input order: {x, y, width, height} relative to @area.
 */
export function spreadWindows(windows, area, { gap = 24, label = 34, padding = 24, maxScale = 1 } = {}) {
  const n = windows.length;
  if (!n) return [];
  const inner = { width: Math.max(1, area.width - 2 * padding), height: Math.max(1, area.height - 2 * padding) };
  const order = windows.map((win, index) => ({ index, win }))
    .sort((a, b) => (a.win.y + a.win.height / 2) - (b.win.y + b.win.height / 2) || (a.win.x - b.win.x));
  let best = null;
  for (let rowCount = 1; rowCount <= n; rowCount++) {
    const rows = splitRows(order, rowCount);
    const rowWidths = rows.map(row => row.reduce((sum, item) => sum + item.win.width, 0));
    const rowHeights = rows.map(row => Math.max(...row.map(item => item.win.height)));
    const widestGaps = Math.max(...rows.map(row => (row.length - 1) * gap));
    const scaleX = Math.min(...rows.map((row, i) => (inner.width - (row.length - 1) * gap) / rowWidths[i]));
    const scaleY = (inner.height - (rows.length - 1) * gap - rows.length * label) / rowHeights.reduce((a, b) => a + b, 0);
    const scale = Math.min(maxScale, scaleX, scaleY);
    if (!(scale > 0) || widestGaps >= inner.width) continue;
    if (!best || scale > best.scale + 1e-6) best = { rows, rowHeights, scale };
  }
  if (!best) best = { rows: [order], rowHeights: [Math.max(...order.map(item => item.win.height))], scale: 0.05 };
  const { rows, rowHeights, scale } = best;
  const total = rowHeights.reduce((sum, h) => sum + h * scale + label, 0) + (rows.length - 1) * gap;
  let y = padding + (inner.height - total) / 2;
  const slots = new Array(n);
  rows.forEach((row, r) => {
    const sorted = [...row].sort((a, b) => a.win.x - b.win.x);
    const rowWidth = sorted.reduce((sum, item) => sum + item.win.width * scale, 0) + (sorted.length - 1) * gap;
    let x = padding + (inner.width - rowWidth) / 2;
    const rowHeight = rowHeights[r] * scale;
    for (const item of sorted) {
      const width = item.win.width * scale;
      const height = item.win.height * scale;
      slots[item.index] = { x: Math.round(x), y: Math.round(y + (rowHeight - height) / 2), width: Math.max(1, Math.round(width)), height: Math.max(1, Math.round(height)) };
      x += width + gap;
    }
    y += rowHeight + label + gap;
  });
  return slots;
}

/** Splits @items into @count rows of about equal total width, keeping their order. */
function splitRows(items, count) {
  const total = items.reduce((sum, item) => sum + item.win.width, 0);
  const target = total / count;
  const rows = [];
  let row = [];
  let width = 0;
  items.forEach((item, i) => {
    const remainingItems = items.length - i;
    const remainingRows = count - rows.length;
    if (row.length && (width + item.win.width / 2 > target || remainingItems < remainingRows) && rows.length < count - 1) {
      rows.push(row);
      row = [];
      width = 0;
    }
    row.push(item);
    width += item.win.width;
  });
  if (row.length) rows.push(row);
  return rows;
}
