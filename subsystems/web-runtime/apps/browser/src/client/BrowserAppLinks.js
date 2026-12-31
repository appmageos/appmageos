/**
 * Links on a page that belong to another app (mailto:, tel:, an app's own scheme). The shell keeps the
 * page where it is and reports the person's click here (tab_policy.rs AppLink, docs/usage.md B-LINK).
 *
 * Mail and phone links open Mail's composer and Phone's dial pad filled in: nothing is sent or dialled.
 * Any other scheme starts a program the page chose, so the person is asked every time.
 */
const FILLS_IN = new Set(["mailto", "tel", "sip", "sips"]);
const TAB_SCHEMES = new Set(["http", "https", "about", "blob", "data", "file", "javascript", "view-source", "filesystem"]);

const schemeOf = url => /^\s*([a-z][a-z0-9+.-]*):/iu.exec(String(url || ""))?.[1].toLowerCase() || "";

export function isAppLink(url) {
  const scheme = schemeOf(url);
  return Boolean(scheme) && !TAB_SCHEMES.has(scheme);
}

async function mayStart(app, tabId) {
  // One question at a time: a page cannot stack them.
  if (app._askingAppLink || !app.omniboxComponent?.securityBadge) return false;
  app._askingAppLink = true;
  try {
    const origin = app._originFromUrl(app.tabs.find(tab => tab.id === tabId)?.url || "");
    const handle = await app._openBrowserPanel("permission", {
      anchorEl: app.omniboxComponent.securityBadge, placement: "bottom-start",
      dismissOnOutsideClick: true, props: { permKind: "app-link", origin }
    });
    const result = await handle?.closed;
    return app.activeTabId === tabId && result?.reason === "action" && result.action === "allow";
  } finally { app._askingAppLink = false; }
}

export async function openAppLink(app, { tabId, url }) {
  if (tabId !== app.activeTabId || !isAppLink(url)) return false;
  try {
    if (!FILLS_IN.has(schemeOf(url)) && !(await mayStart(app, tabId))) return false;
    await app.rpc("DesktopAppRegistryRpc.openUrl", { url });
    return true;
  } catch (error) {
    app.log.warn("A link for another app did not open", { scheme: schemeOf(url), code: error?.code });
    await app.alertDialog(error?.code === "NO_LINK_HANDLER" ? "No app on this computer opens this kind of link."
      : error?.code === "INVALID_INPUT" ? "This link is not complete, so it can't be opened."
      : "The link could not be opened. Try again.").catch(() => {});
    return false;
  }
}
