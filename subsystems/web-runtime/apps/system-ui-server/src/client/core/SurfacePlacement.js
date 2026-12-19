// Where a panel surface (launcher, Quick Settings, calendar…) opens: beside the applet that
// opens it, on the panel that holds it, in the layout the current style shows. One answer for a
// click, a keyboard shortcut and the Assistant (Super opened the Windows Start menu in
// the screen corner while a click opened it above the centred Start button).

const APPLET_OF = { launcher: "launcher", quick: "quicksettings", calendar: "clock", tasks: "taskrunner",
  cloudsync: "cloudsync", systemmonitor: "systemmonitor", agent: "agenttrigger" };

/**
 * The applet that opens a surface. The launcher is the dock's own apps button when the style
 * puts one there (ux.dock.appsButton: a Start button, or GNOME's show-apps).
 */
export function appletForSurface(component, dataset = globalThis.document?.documentElement?.dataset || {}) {
  if (component === "launcher" && dataset.dockAppsButton && dataset.dockAppsButton !== "none") return "dock";
  return APPLET_OF[component] || component;
}

/** { panelId, edge, region } of the panel area that holds the surface's applet, or null. */
export function surfacePlacement(panels = [], component, dataset) {
  const wanted = appletForSurface(component, dataset);
  const candidates = wanted === "dock" ? ["dock", "launcher"] : [wanted];
  for (const applet of candidates) {
    for (const panel of panels || []) {
      for (const [region, items] of Object.entries(panel.layout || {})) {
        if (items?.includes(applet)) return { panelId: panel.id, edge: panel.position || "top", region };
      }
    }
  }
  return null;
}
