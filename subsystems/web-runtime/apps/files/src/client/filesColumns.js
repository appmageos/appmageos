// The widths of Files' three columns: places sidebar, file view, preview/properties pane.
// One pure function decides them, so the window never needs a horizontal scrollbar:
// - defaults are shares of the window, kept between a minimum and a maximum;
// - widths the user dragged win, but are clamped to the window they are shown in now;
// - when the window is too narrow, the preview pane shrinks, then hides (for now, without
//   changing the user's choice to show it), then the sidebar shrinks.

export const COLUMN_LIMITS = Object.freeze({
  divider: 4,
  browserMin: 320,
  sidebar: Object.freeze({ share: 0.16, min: 160, max: 260, dragMin: 120, dragMax: 420 }),
  preview: Object.freeze({ share: 0.3, min: 260, max: 480, dragMin: 220, dragMax: 900, wide: 550 }),
});

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

/** The default width of a column in a window this wide. */
export function defaultColumnWidth(column, windowWidth) {
  const limits = COLUMN_LIMITS[column];
  return Math.round(clamp(windowWidth * limits.share, limits.min, limits.max));
}

/**
 * Column widths for a window.
 * @param {{width:number, sidebar?:number|null, preview?:number|null, sidebarOpen?:boolean, previewOpen?:boolean, previewWide?:boolean}} input
 *   `sidebar`/`preview` are the user's dragged widths, or null for the defaults.
 * @returns {{sidebar:number, preview:number, previewShown:boolean, browser:number}}
 */
export function fitColumns({ width, sidebar = null, preview = null, sidebarOpen = true, previewOpen = true, previewWide = false }) {
  const total = Math.max(0, Math.floor(Number(width) || 0));
  const { divider, browserMin } = COLUMN_LIMITS;
  const S = COLUMN_LIMITS.sidebar, P = COLUMN_LIMITS.preview;
  let side = sidebarOpen ? (Number.isFinite(sidebar) ? clamp(sidebar, S.dragMin, S.dragMax) : defaultColumnWidth("sidebar", total)) : 0;
  let pre = previewOpen ? (previewWide ? P.wide : Number.isFinite(preview) ? clamp(preview, P.dragMin, P.dragMax) : defaultColumnWidth("preview", total)) : 0;
  let previewShown = previewOpen;
  const room = () => total - (side ? side + divider : 0) - (previewShown ? pre + divider : 0);

  // 1. The preview pane gives way first, down to its minimum, then hides.
  if (previewShown && room() < browserMin) pre = Math.max(Math.min(pre, P.min), pre - (browserMin - room()));
  if (previewShown && room() < browserMin) { previewShown = false; pre = 0; }
  // 2. Then the sidebar, down to the smallest a drag allows.
  if (side && room() < browserMin) side = Math.max(Math.min(side, S.dragMin), side - (browserMin - room()));
  // 3. A window narrower than all minimums: the sidebar never takes more than half of it.
  if (side && room() < 0) side = Math.max(0, Math.floor((total - divider) / 2));

  side = Math.round(side);
  pre = Math.round(pre);
  return { sidebar: side, preview: previewShown ? pre : 0, previewShown, browser: Math.max(0, room()) };
}

/** The widest a dragged column may be in this window, keeping the file view at its minimum. */
export function dragLimit(column, { width, sidebar = 0, preview = 0 }) {
  const limits = COLUMN_LIMITS[column];
  const other = column === "sidebar" ? preview : sidebar;
  const room = Math.floor(width) - COLUMN_LIMITS.browserMin - (other ? other + COLUMN_LIMITS.divider : 0) - COLUMN_LIMITS.divider;
  return { min: limits.dragMin, max: Math.max(limits.dragMin, Math.min(limits.dragMax, room)) };
}
