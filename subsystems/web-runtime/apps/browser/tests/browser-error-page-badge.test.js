// Reported 2026-12-16 (screenshot: "You're offline" page for https://google.com/ with a red
// warning triangle in the address bar). An error page is the Browser's own page (as Epiphany sets
// EPHY_SECURITY_LEVEL_LOCAL_PAGE for it): a network problem shows a neutral icon; the certificate
// warning stays for real TLS problems. The offline page's "Open Wi-Fi settings" runs the
// availability resolver's shared action. A new tab paints the theme from its first frame.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { withBrowser } from "./helpers/browser-component-fixture.js";
import { OsBrowserOmnibox } from "../src/client/components/OsBrowserOmnibox.js";
import { BrowserNetworkNotice, errorPageBadge, networkNoticePayload } from "../src/client/BrowserNetworkNotice.js";

const settle = () => new Promise(resolve => setTimeout(resolve, 0));

async function errorPage(cause) {
  let badge;
  await withBrowser(async ({ component }) => {
    const tab = (await component.newBrowserTab({ url: "https://google.com/" })).result;
    document.addEventListener = () => {};
    const omnibox = component.omniboxComponent = await component.initializeChild(new OsBrowserOmnibox({ bus: component.bus }));
    await omnibox.render();
    omnibox.setActiveTab(tab.id);
    component.activeTabId = tab.id;
    // The native order for a failed load: the error event, the address, then the finished
    // load's TLS state (an error page has no certificate: secure false).
    component.bus.emit("tab:load-error", { tabId: tab.id, url: "https://google.com/", cause });
    component.bus.emit("tab:url", { tabId: tab.id, url: "https://google.com/" });
    component.bus.emit("tab:tls", { tabId: tab.id, secure: false, isHttps: true });
    await settle();
    badge = { html: omnibox.securityBadge.innerHTML, secure: omnibox.securityBadge.dataset.secure, title: omnibox.securityBadge.title };
    // A real page after Try again: the security icon is back.
    component.bus.emit("tab:load-recovered", { tabId: tab.id, url: "https://google.com/" });
    component.bus.emit("tab:tls", { tabId: tab.id, secure: true, isHttps: true });
    await settle();
    badge.after = omnibox.securityBadge.innerHTML;
  });
  return badge;
}

test("an offline error page shows a neutral offline icon, never the certificate warning", async () => {
  const badge = await errorPage("offline");
  assert.doesNotMatch(badge.html, /exclamation-triangle/u, "no security warning for a network problem");
  assert.match(badge.html, /bi-wifi-off/u);
  assert.equal(badge.secure, "neutral");
  assert.equal(badge.title, "You're offline");
  assert.match(badge.after, /bi-lock-fill/u, "the lock returns once the real page loads");
});

test("other network failures show the plain globe; certificate problems keep the warning", async () => {
  assert.match((await errorPage("refused")).html, /bi-globe/u);
  assert.match((await errorPage("certificate")).html, /exclamation-triangle/u, "a real TLS problem keeps the warning");
  assert.equal(errorPageBadge("secure"), null);
  assert.equal(errorPageBadge(null), null);
  assert.equal(errorPageBadge("network-sign-in").icon, "wifi-off");
});

test("Open Wi-Fi settings runs the availability resolver's action for network.internet", async () => {
  const calls = [];
  const action = { kind: "settings", label: "Open Wi-Fi settings", rpc: "DesktopAppRegistryRpc.launchApp", params: { id: "org.appmage.Settings", tab: "wifi" } };
  const rpc = async (method, params) => { calls.push([method, params]); return method === "AvailabilityRpc.check" ? { available: false, action } : true; };
  const notice = new BrowserNetworkNotice({ bus: null, subscribe: null, t: k => k, rpc });
  assert.equal(await notice.runNetworkAction(), true);
  assert.deepEqual(calls, [["AvailabilityRpc.check", { id: "network.internet" }], ["DesktopAppRegistryRpc.launchApp", action.params]]);
  const online = new BrowserNetworkNotice({ t: k => k, rpc: async () => ({ available: true }) });
  assert.equal(await online.runNetworkAction(), false, "back online: nothing to run, the page reloads by itself");
  assert.equal(networkNoticePayload({ state: "unavailable" }, k => `«${k}»`).text.wifiSettings, "«Open Wi-Fi settings»");
});

test("the page's button reaches the chrome only while the tab shows an error page", async () => {
  const rust = await readFile(new URL("../../../shell/src/browser.rs", import.meta.url), "utf8");
  const app = await readFile(new URL("../src/client/components/OsBrowserApp.js", import.meta.url), "utf8");
  const bus = await readFile(new URL("../src/client/OsBrowserBus.js", import.meta.url), "utf8");
  assert.match(rust, /register_script_message_handler\("network_action", Some\(PAGE_WORLD\)\)/u, "private world only");
  const handler = rust.slice(rust.indexOf('connect_script_message_received(Some("network_action")'));
  assert.ok(handler.indexOf("failed_loads") > 0 && handler.indexOf("failed_loads") < handler.indexOf('"tab:network-action"'), "checked against the error page first");
  assert.match(bus, /forwardEvent\("tab:network-action", "tab:network-action"\)/u);
  assert.match(app, /this\.bus\.on\("tab:network-action"[\s\S]{0,160}runNetworkAction\(\)/u);
});

test("a tab paints the theme before its first frame for our pages and white for web pages", async () => {
  const rust = await readFile(new URL("../../../shell/src/browser.rs", import.meta.url), "utf8");
  assert.doesNotMatch(rust, /let bg_color = gtk4::gdk::RGBA::builder\(\)\.red\(0\.98\)/u, "no fixed white for every tab");
  assert.match(rust, /paint_page_background\(state_clone, &content_wv, &raw_url, false\);/u, "at creation, from the first URL");
  const committed = rust.slice(rust.indexOf("content_wv.connect_load_changed(move"));
  assert.ok(committed.indexOf("paint_page_background(") < committed.indexOf("LoadEvent::Finished"), "switched on commit, before the page's first frame");
  for (const signal of ["connect_load_failed(move", "connect_load_failed_with_tls_errors(move"]) {
    const body = rust.slice(rust.indexOf(signal));
    assert.ok(body.indexOf("paint_page_background(&state, wv, uri, true)") < body.indexOf("wv.load_alternate_html("), `${signal}: theme before the error page loads`);
  }
  const app = await readFile(new URL("../src/client/components/OsBrowserApp.js", import.meta.url), "utf8");
  assert.match(app, /this\.bus\?\.setTheme\(mode, this\._themeSurfaceColor\(\)\)/u, "the chrome sends the theme's surface colour");
});
