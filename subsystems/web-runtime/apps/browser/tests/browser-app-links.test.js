import test from "node:test";
import assert from "node:assert/strict";
import { withBrowser } from "./helpers/browser-component-fixture.js";
import { OsBrowserOmnibox } from "../src/client/components/OsBrowserOmnibox.js";
import { isAppLink } from "../src/client/BrowserAppLinks.js";

const settle = () => new Promise(resolve => setTimeout(resolve, 0));

function prepare(component, answer) {
  const calls = [], panels = [], alerts = [];
  component.tabs = [{ id: "page", title: "Page", url: "https://example.org/" }];
  component.activeTabId = "page";
  component.omniboxComponent = { ...component.omniboxComponent, securityBadge: {} };
  component.rpc = async (method, params) => { calls.push([method, params]); if (component.refuse) throw Object.assign(new Error("raw"), { code: component.refuse }); };
  component.alertDialog = async text => { alerts.push(text); };
  component._openBrowserPanel = async (kind, options) => { panels.push([kind, options.props.permKind]); return { closed: Promise.resolve(answer), close() {} }; };
  const link = (url, tabId = component.activeTabId) => component.bus.emit("tab:app-link", { tabId, url });
  return { calls, panels, alerts, link };
}

test("which addresses belong to another app", () => {
  for (const url of ["mailto:a@example.org", "TEL:1", "zoommtg://x"]) assert.equal(isAppLink(url), true, url);
  for (const url of ["https://example.org", "about:blank", "javascript:x", "data:text/html,x", "", null, "/x"]) assert.equal(isAppLink(url), false, String(url));
});

test("a mail address typed in the address bar opens the composer, and the tab stays", () => {
  const sent = [], emitted = [];
  const bar = Object.assign(Object.create(OsBrowserOmnibox.prototype), {
    activeTabId: "page", searchEngine: () => ({ name: "Test", url: "https://search.test/?q=" }), urlInput: { value: "mailto:ada@example.org", blur() {} },
    bus: { navigate: (...args) => sent.push(args), send() {} }, updateSecurityBadge() {}, _setSuggestionsOpen() {}, emit: (...args) => emitted.push(args)
  });
  bar.submitUrl("mailto:ada@example.org");
  assert.deepEqual([sent, emitted], [[], [["app-link", { tabId: "page", url: "mailto:ada@example.org" }]]]);
  bar.submitUrl("example.org");
  assert.deepEqual(sent, [["page", "https://example.org"]]);
});

test("mail and phone links go to the system's open-with route and leave the tab alone", () => withBrowser(async ({ component, posted }) => {
  const { calls, panels, link } = prepare(component);
  const before = component.tabs.length, sent = posted.length;
  link("mailto:ada@example.org?subject=x"); link("tel:+15550100"); link("tel:1", "a-tab-in-the-back"); link("https://example.org/");
  await settle();
  assert.deepEqual(calls, [["DesktopAppRegistryRpc.openUrl", { url: "mailto:ada@example.org?subject=x" }], ["DesktopAppRegistryRpc.openUrl", { url: "tel:+15550100" }]]);
  assert.deepEqual(panels, []);
  assert.equal(component.tabs.length, before);
  assert.deepEqual(posted.slice(sent).filter(message => ["navigate", "new_tab"].includes(message.action)), []);
}));

test("any other app's link asks every time and opens only on Allow", () => withBrowser(async ({ component }) => {
  const denied = prepare(component, { reason: "action", action: "deny" });
  denied.link("steam://run/1"); await settle(); await settle();
  assert.deepEqual(denied.panels, [["permission", "app-link"]]);
  assert.deepEqual(denied.calls, []);
  const allowed = prepare(component, { reason: "action", action: "allow" });
  allowed.link("steam://run/1"); allowed.link("steam://run/2"); await settle(); await settle();
  assert.equal(allowed.panels.length, 1, "one question at a time");
  assert.deepEqual(allowed.calls, [["DesktopAppRegistryRpc.openUrl", { url: "steam://run/1" }]]);
}));

test("a link no app opens says so in plain words", () => withBrowser(async ({ component }) => {
  const { alerts, link } = prepare(component);
  component.refuse = "NO_LINK_HANDLER";
  link("mailto:a@example.org"); await settle(); await settle();
  assert.deepEqual(alerts, ["No app on this computer opens this kind of link."]);
}));
