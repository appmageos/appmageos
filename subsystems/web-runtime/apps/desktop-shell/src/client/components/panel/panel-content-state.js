const withoutApplet = (layout, appletId) => {
  if (!layout || typeof layout !== "object") return;
  for (const region of ["left", "center", "right"])
    if (Array.isArray(layout[region])) layout[region] = layout[region].filter(id => id !== appletId);
};

export function removeAppletFromPanelSettings(settings, appletId) {
  const next = structuredClone(settings || {});
  withoutApplet(next.layout, appletId);
  for (const panel of next.panels || []) withoutApplet(panel?.layout, appletId);
  for (const workspace of Object.values(next.workspaceProfiles || {}))
    for (const panel of Object.values(workspace?.panels || {})) withoutApplet(panel?.layout, appletId);
  return next;
}
