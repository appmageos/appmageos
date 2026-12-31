// Pages that moved into a section of another (old links, notifications, saved tasks and the quick menu still open them).
// The old Supernet page is the private-network section of Settings › Mesh (design decision D5, 2026-12-13; on the Mesh page
// since 2026-12-18, where private network details belong). Portal Connection is a closed row of the AppMage Account page
// since 0.4.
export const MOVED_PANELS = Object.freeze({
  proaccount: { panel: "mesh" },
  "portal-connection": { panel: "appmage-account", section: "server-address" },
});

/** Pages that are an app of their own now, and what that app opens with. */
export const MOVED_TO_APPS = Object.freeze({
  help: { id: "org.appmage.Help", tab: "org.appmage.Settings" },
});

/** The app PANEL_ID became, or null. */
export function appOfPanel(panelId) {
  return Object.hasOwn(MOVED_TO_APPS, panelId) ? MOVED_TO_APPS[panelId] : null;
}

/** The page that shows PANEL_ID now: itself, or the one it moved into. */
export function currentPanelId(panelId) {
  return Object.hasOwn(MOVED_PANELS, panelId) ? MOVED_PANELS[panelId].panel : panelId;
}
