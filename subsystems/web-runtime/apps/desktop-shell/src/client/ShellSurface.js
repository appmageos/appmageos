import { displayParameter } from "@appmage/app-sdk/hosting";

/**
 * The shell window this page is in, by the id it was created with (OsDesktopRoot): "panel_<id>",
 * "panel_<id>@<monitor>" for a panel of another monitor than the main one, "system_overlay", or "desktop" for the desktop page itself. A page that opens a menu or panel names it, so the overlay opens on the
 * monitor this window is on (desktop-shell-integration-architecture.md, "Overlays open where they were called from").
 */
export function shellSurfaceId(search) {
  const overlay = displayParameter("overlay", search);
  if (!overlay) return "desktop";
  if (overlay !== "panel") return overlay;
  const output = displayParameter("output", search);
  return `panel_${displayParameter("panelId", search) || "default-panel"}${output ? `@${output}` : ""}`;
}

/** The monitor a panel's page belongs to; "" for the main one's panels. */
export const shellSurfaceOutput = (search) => displayParameter("output", search) || "";
