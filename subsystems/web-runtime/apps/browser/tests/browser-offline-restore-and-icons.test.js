import test from "node:test";
import assert from "node:assert/strict";
import { withBrowser, ElementFixture } from "./helpers/browser-component-fixture.js";
import { restorePlan } from "../src/client/BrowserSessionRestore.js";
import { OsBrowserNewTab } from "../src/client/components/OsBrowserNewTab.js";
import { BrowserFaviconCache } from "../src/client/BrowserFaviconCache.js";

// B-TAB-4: only the tab that was showing loads on session restore; B-TAB-5: New Tab icons
// come from this profile's own store, never from an icon service on the internet.

const saved = {
  activeTabId: "tab_b",
  tabs: [
    { id: "tab_a", title: "Mail", url: "https://mail.example/inbox", favicon: "data:image/png;base64,QQ==" },
    { id: "tab_b", title: "News", url: "https://news.example/" },
    { id: "tab_c", title: "Radio", url: "https://radio.example/", keepActive: true },
    { id: "tab_d", title: "Docs", url: "https://docs.example/" }
  ]
};

test("the restore plan loads the tab that was showing and starts the rest discarded", () => {
  const plan = restorePlan(saved);
  assert.equal(plan.activeTabId, "tab_b");
  assert.deepEqual(plan.tabs.map(tab => [tab.id, tab.active, tab.discarded]), [
    ["tab_a", false, true], ["tab_b", true, false], ["tab_c", false, false], ["tab_d", false, true]
  ]);
  // A saved active id that is gone falls back to the first tab; garbage restores nothing.
  assert.equal(restorePlan({ ...saved, activeTabId: "gone" }).activeTabId, "tab_a");
  assert.deepEqual(restorePlan(null), { tabs: [], activeTabId: null });
});

test("restoring a session creates a page only for the tab that was showing", async () => {
  await withBrowser(async ({ component, posted }) => {
    component.profileStorage.setItem("appmage.browser.session", JSON.stringify(saved));
    assert.equal(component.restoreBrowserState(), true);
    const created = posted.filter(p => p.action === "new_tab").map(p => p.tabId);
    assert.deepEqual(created.sort(), ["tab_b", "tab_c"], "background tabs make no page and no request");
    assert.equal(component.activeTabId, "tab_b");

    const mail = component.tabs.find(tab => tab.id === "tab_a");
    assert.equal(mail.discarded, true);
    assert.equal(mail.discardReason, "restored");
    assert.deepEqual([mail.title, mail.url, mail.favicon], ["Mail", "https://mail.example/inbox", "data:image/png;base64,QQ=="]);

    // The session is saved again unchanged: a discarded tab keeps its address.
    const resaved = JSON.parse(component.profileStorage.getItem("appmage.browser.session"));
    assert.deepEqual(resaved.tabs.map(tab => tab.url), saved.tabs.map(tab => tab.url));

    // Selecting it loads its page then, through the discarded-tab path.
    component.selectTab("tab_a");
    const opened = posted.findLast(p => p.action === "new_tab");
    assert.deepEqual([opened.tabId, opened.url, opened.active], ["tab_a", "https://mail.example/inbox", true]);
    assert.equal(mail.discarded, false);
  });
});

function renderedIconSources(page) {
  const sources = [];
  page.grid = new ElementFixture();
  page.t = key => key;
  page.el = (tag, className, text) => {
    const node = new ElementFixture(tag);
    node.className = className;
    if (text !== undefined) node.textContent = text;
    node.replaceWith = () => {};
    if (tag === "img") Object.defineProperty(node, "src", { set: value => sources.push(value), get: () => sources.at(-1) });
    return node;
  };
  page._renderGrid();
  return sources;
}

test("Most Visited icons come only from the profile's own store", () => {
  const storage = new Map();
  const cache = new BrowserFaviconCache({ getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) });
  const cached = "data:image/png;base64,Y2FjaGVk";
  const kept = "data:image/png;base64,a2VwdA==";
  assert.equal(cache.set("https://cached.example/page", cached), true);

  const page = Object.create(OsBrowserNewTab.prototype);
  page.faviconCache = cache;
  page.dials = [
    { title: "Cached", url: "https://cached.example/" },
    { title: "Kept", url: "https://kept.example/", favicon: kept },
    { title: "Remote", url: "https://remote.example/", favicon: "https://remote.example/favicon.ico" },
    { title: "Unknown", url: "https://unknown.example/" }
  ];
  const sources = renderedIconSources(page);
  assert.deepEqual(sources, [cached, kept], "no address on the network is ever loaded as a tile icon");
});
