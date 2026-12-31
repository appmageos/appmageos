import test from "node:test";
import assert from "node:assert/strict";
import { withBrowser, ElementFixture } from "./helpers/browser-component-fixture.js";
import { restorePlan } from "../src/client/BrowserSessionRestore.js";
import { OsBrowserNewTab } from "../src/client/components/OsBrowserNewTab.js";
import { BrowserFaviconCache } from "../src/client/BrowserFaviconCache.js";
import { mostVisited } from "../src/client/BrowserNewTabContent.js";
import { pageThatRan } from "./helpers/new-tab-page.js";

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
    assert.equal(await component.restoreBrowserState(), true);
    const created = posted.filter(p => p.action === "new_tab").map(p => p.tabId);
    assert.deepEqual(created.sort(), ["tab_b", "tab_c"], "background tabs make no page and no request");
    assert.equal(component.activeTabId, "tab_b");

    const mail = component.tabs.find(tab => tab.id === "tab_a");
    assert.equal(mail.discarded, true);
    assert.equal(mail.discardReason, "restored");
    assert.deepEqual([mail.title, mail.url, mail.favicon], ["Mail", "https://mail.example/inbox", "data:image/png;base64,QQ=="]);

    // The session is saved again unchanged: a discarded tab keeps its address.
    const resaved = JSON.parse(component.profileStorage.getItem("appmage.browser.session_owned"));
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

const store = () => {
  const storage = new Map();
  return { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) };
};

const startPage = (content) => {
  const page = Object.assign(Object.create(OsBrowserNewTab.prototype), { content, profileStorage: store() });
  page.dials = page._loadDials();
  return page;
};

test("Most Visited icons come only from the profile's own store", () => {
  const cache = new BrowserFaviconCache(store()), cached = "data:image/png;base64,Y2FjaGVk", kept = "data:image/png;base64,a2VwdA==";
  assert.equal(cache.set("https://cached.example/page", cached), true);
  const dials = mostVisited([
    { url: "https://cached.example/", visitCount: 9, lastVisitTime: 1 },
    { url: "https://kept.example/", visitCount: 8, lastVisitTime: 1, favicon: kept },
    { url: "https://remote.example/", visitCount: 7, lastVisitTime: 1, favicon: "https://remote.example/favicon.ico" },
    { url: "https://unknown.example/", visitCount: 6, lastVisitTime: 1 },
    { url: "http://unknown.example/a", visitCount: 5, lastVisitTime: 3 },
    { url: "https://www.unknown.example/b", visitCount: 5, lastVisitTime: 2 },
    { url: "file:///home/a/page.html", visitCount: 90, lastVisitTime: 9 }
  ], cache);
  assert.deepEqual(dials.map(({ title, url }) => [title, url]), [["unknown.example", "http://unknown.example/a"], ["cached.example", "https://cached.example/"],
    ["kept.example", "https://kept.example/"], ["remote.example", "https://remote.example/"]], "one tile for each site");
  const page = startPage({ dials });
  assert.deepEqual(renderedIconSources(page), [cached, kept], "no address on the network is ever loaded as a tile icon");
  const letters = page.grid.children.map(tile => tile.children[0].children[0]).filter(icon => icon.className === "oba-dial-letter").map(icon => icon.textContent.name);
  assert.deepEqual(letters, ["U", "R"], "a site without an icon shows its first letter");
  page._hideDial("www.cached.example");
  assert.ok(!page._loadDials().some(({ title }) => title === "cached.example"), "a removed site stays away");
});

test("every site New Tab offers a new profile has an icon that comes with the app; a stored one wins", () => {
  const page = startPage({ dials: [] });
  assert.equal(page.dials.length, 6);
  const sources = renderedIconSources(page);
  assert.equal(new Set(sources).size, 6);
  for (const source of sources) assert.ok(BrowserFaviconCache.accepts(source));
  assert.equal(page._dialIcon({ url: "https://github.com", icon: "data:image/png;base64,b3du" }), "data:image/png;base64,b3du");
});

test("an address that leads on to the same site shows that site's icon, another site's never", () => {
  const cache = new BrowserFaviconCache(store()), icon = "data:image/png;base64,d2lraQ==";
  cache.set("https://www.wikipedia.example/", icon);
  for (const url of ["https://wikipedia.example", "http://wikipedia.example/", "http://www.wikipedia.example/a"]) assert.equal(cache.get(url), icon, url);
  for (const url of ["https://mail.wikipedia.example", "https://wikipedia.example.test", "https://wikipedia.example:8443"]) assert.equal(cache.get(url), null, url);
});

const iconOf = (text) => `data:image/png;base64,${btoa(text)}`;

test("the window hands its New Tab page the visited sites, also when an icon arrives later or the history is deleted", async () => withBrowser(async ({ component, posted }) => {
  const scripts = (tabId) => posted.filter((sent) => sent.action === "evaluate_js" && sent.tabId === tabId).map((sent) => sent.script);
  const { pageUrl } = component.newTabSpare;
  component.newTab({ id: "site", url: "https://www.visited.example/" });
  component.bus.emit("tab:url", { tabId: "site", url: "https://www.visited.example/" });
  component.newTab({ id: "start" });
  component.bus.emit("tab:loading", { tabId: "start", isLoading: false });
  const first = scripts("start").at(-1);
  assert.deepEqual(pageThatRan(first, pageUrl).dials, [{ title: "visited.example", url: "https://www.visited.example/", icon: null }]);
  assert.equal(pageThatRan(first, pageUrl, { listenFirst: true }).dials.length, 1, "a page that is already there gets it too");
  assert.equal(pageThatRan(first, "https://elsewhere.example/"), undefined, "a website never gets it");

  component.bus.emit("tab:favicon", { tabId: "site", faviconUrl: iconOf("late") });
  assert.equal(pageThatRan(scripts("start").at(-1), pageUrl).dials[0].icon, iconOf("late"));
  component.forgetVisit("https://www.visited.example/");
  assert.deepEqual(pageThatRan(scripts("start").at(-1), pageUrl).dials, []);

  const count = scripts("site").length;
  component.selectTab("site");
  component._flushTabSelection(true);
  assert.equal(scripts("site").length, count, "nothing is sent while a website is on show");
}));

test("New Tab in a private window never shows what the ordinary profile visited", async () => {
  const storage = new Map();
  const dials = async (incognito) => {
    let shown;
    await withBrowser(async ({ component, posted }) => {
      if (!incognito) component.historyStore.addVisit("https://www.visited.example/", "Visited", iconOf("visited"));
      component.newTab({ id: "start" });
      component.bus.emit("tab:loading", { tabId: "start", isLoading: false });
      const { script } = posted.findLast((sent) => sent.action === "evaluate_js" && sent.tabId === "start");
      shown = pageThatRan(script, component.newTabSpare.pageUrl).dials;
    }, { incognito, storage });
    return shown;
  };
  assert.equal((await dials(false)).length, 1);
  assert.equal((await dials(false))[0].url, "https://www.visited.example/", "the ordinary window keeps it");
  const page = startPage({ dials: await dials(true) });
  assert.equal(page.dials.length, 6);
  assert.ok(!page.dials.some(({ url }) => url.includes("visited.example")), "a private window offers the starter sites only");
});
