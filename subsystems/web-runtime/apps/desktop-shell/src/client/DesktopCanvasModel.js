export const DESKTOP_URI_MIME = "text/uri-list";
export const PORTAL_TRANSFER_MIME = "application/vnd.portal.filetransfer";

export function parseFileUriList(value) {
  return String(value || "").split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !line.startsWith("#") && line.startsWith("file://"))
    .map(uri => decodeURIComponent(uri.slice(7)));
}

export function snapDesktopPoint(x, y, grid = 8) {
  return {
    x: Math.round(Math.max(grid, Number(x) || 0) / grid) * grid,
    y: Math.round(Math.max(grid, Number(y) || 0) / grid) * grid
  };
}

/**
 * A widget's horizontal placement. "center": the desktop placed it (the starter clock and search) and
 * it stays centred on the work area at any size, scale or output; "manual": the person moved or
 * resized it, so its saved x is kept (only clamped on screen). Saved pixels alone broke centring:
 * the starter x was computed once, from the viewport at first paint, and kept forever.
 */
export const WIDGET_ALIGN_CENTER = "center";
export const WIDGET_ALIGN_MANUAL = "manual";
const STARTER_WIDGET_IDS = new Set(["starter-clock", "starter-search"]);

export function centredWidgetX(workArea, width) {
  return Math.round(workArea.left + (workArea.right - workArea.left - (Number(width) || 0)) / 2);
}

/** Layouts saved before placement was recorded: a starter widget with no align is a default one. */
export function migrateWidgetAlignment(widget) {
  if (widget && !widget.align && STARTER_WIDGET_IDS.has(widget.id)) widget.align = WIDGET_ALIGN_CENTER;
  return widget;
}

export function removeWorkspaceItem(items, id, workspace, localize = true) {
  return (items || []).filter(item => {
    if (item.id !== id) return true;
    return localize && (item.workspace || "0,0") !== workspace;
  });
}

export function validatedDesktopGroupName(value) {
  if (typeof value !== "string" || !value.trim() || value.length > 40 || /[\u0000-\u001f\u007f]/u.test(value))
    throw Object.assign(new Error("Group name must be bounded literal text"), { code: "INVALID_COMMAND_INPUT" });
  return value.trim();
}
