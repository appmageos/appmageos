// What a person types in the address bar is theirs (B-ADDR-6), and the engine that is named is the one that searches (B-ADDR-4).
import test from "node:test";
import assert from "node:assert/strict";
import { withBrowser } from "./helpers/browser-component-fixture.js";
import { OsBrowserNewTab } from "../src/client/components/OsBrowserNewTab.js";
import { pageThatRan } from "./helpers/new-tab-page.js";
import { OsBrowserOmnibox } from "../src/client/components/OsBrowserOmnibox.js";
import { OsBrowserSettingsStore } from "../src/client/OsBrowserSettingsStore.js";

/** The Browser with its real address bar on a loaded page; `person` does what a person does in the field. */
const bar = (run, options) => withBrowser(async context => {
  const { component } = context;
  Object.assign(document, { addEventListener() {}, activeElement: null, hasFocus: () => context.focused });
  context.focused = true;
  component.t = (key, vars) => key.replace(/\{(\w+)\}/gu, (_, name) => vars?.[name] ?? "");
  component.tabs = [{ id: "a", title: "A", url: "https://a.test/" }, { id: "b", title: "B", url: "https://b.test/" }];
  component.activeTabId = "a";
  const omnibox = component.omniboxComponent = await component.initializeChild(new OsBrowserOmnibox({
    bus: component.bus, activeTabId: "a", isIncognito: component.isIncognito, searchEngine: () => component.settingsStore.searchEngine()
  }));
  omnibox.t = component.t;
  await omnibox.render();
  const input = omnibox.urlInput;
  const fire = (event, detail = {}) => { for (const listener of input.listeners.get(event) || []) listener({ preventDefault() {}, ...detail }); };
  let selected = 0;
  input.select = () => { selected += 1; };
  input.focus = () => { document.activeElement = input; fire("focus"); };
  input.blur = () => { document.activeElement = null; fire("blur"); };
  omnibox.setValue("https://a.test/");
  await run({ ...context, omnibox, input, selections: () => selected, press: key => fire("keydown", { key }),
    type: text => { input.value = text; fire("input"); }, leaveWindow: () => { context.focused = false; fire("blur"); },
    move: (url, tabId = "a") => component.bus.emit("tab:url", { tabId, url }) });
}, options);

test("a page that redirects leaves the typed address alone, and Enter opens it", () => bar(async ({ input, type, move, press, posted }) => {
  input.focus(); type("example.o");
  move("https://a.test/next"); move("https://a.test/last");
  assert.equal(input.value, "example.o");
  type("example.org"); press("Enter");
  assert.equal(posted.findLast(message => message.action === "navigate").url, "https://example.org");
}));

test("Enter is taken by the address bar: it never reaches the page that gets the keyboard", () => bar(async ({ input, type, posted }) => {
  input.focus(); type("example.org");
  let taken = false;
  for (const listener of input.listeners.get("keydown")) listener({ key: "Enter", preventDefault() { taken = true; } });
  assert.ok(posted.some(message => message.action === "focus_active_tab"));
  assert.equal(taken, true);
}));

test("looking something up in another window keeps the typed address too", () => bar(async ({ input, type, move, leaveWindow }) => {
  input.focus(); type("example.o");
  move("https://a.test/next"); leaveWindow();
  assert.equal(input.value, "example.o");
}));

test("Escape brings the address of the page back, the one it moved to meanwhile", () => bar(async ({ input, type, move, press }) => {
  input.focus(); type("example.o");
  move("https://a.test/next");
  press("Escape");
  assert.equal(input.value, "example.o", "the first Escape closes the suggestions");
  press("Escape");
  assert.equal(input.value, "https://a.test/next");
}));

test("nothing typed: the new address shows when the field is left, an emptied field shows it again", () => bar(async ({ input, type, move }) => {
  input.focus(); move("https://a.test/next"); input.blur();
  assert.equal(input.value, "https://a.test/next");
  input.focus(); type(""); input.blur();
  assert.equal(input.value, "https://a.test/next");
}));

test("another tab, and a page that moves on while the person is in it, show their address", () => bar(async ({ component, input, type, move, leaveWindow }) => {
  input.focus(); type("example.o"); component.selectTab("b");
  assert.equal(input.value, "https://b.test/");
  type("example.o"); leaveWindow(); move("https://b.test/clicked", "b");
  assert.equal(input.value, "https://b.test/clicked");
}));

test("the first letters typed in a new tab stay, before it is drawn and while its page loads", () => bar(async ({ component, input, type, selections, move }) => {
  let draw;
  globalThis.requestAnimationFrame = callback => { draw = callback; return 1; };
  const tab = component.newTab({});
  assert.equal(document.activeElement, input, "ready to type at once");
  type("ex");
  const before = selections();
  draw();
  assert.equal(selections(), before, "a selected text would be replaced by the next letter");
  move("http://localhost:7070/desktop?overlay=OsBrowserNewTab", tab.id);
  assert.equal(input.value, "ex");
}));

test("a typed text never changes what the security sign says about the page", () => bar(async ({ omnibox, input, type }) => {
  input.focus(); type("exa");
  omnibox.setPageProblem({ url: "https://a.test/", cause: "offline" });
  assert.equal(omnibox.securityBadge.dataset.secure, "neutral");
}));

test("the address bar names the engine it uses, also after Settings changed it", () => bar(async ({ component, omnibox, input, type, press, posted }) => {
  const opened = () => posted.findLast(message => message.action === "navigate").url;
  for (const [settings, name, address] of [
    [{}, "Google", "https://www.google.com/search?q=red%20tulips"],
    [{ searchEngine: "bing" }, "Bing", "https://www.bing.com/search?q=red%20tulips"],
    [{ searchEngine: "custom", searchEngineCustomUrl: "https://find.test/?q=" }, "find.test", "https://find.test/?q=red%20tulips"],
    [{ searchEngine: "custom", searchEngineCustomUrl: "" }, "DuckDuckGo", "https://duckduckgo.com/?q=red%20tulips"]
  ]) {
    component._setBrowserSettings(settings);
    input.focus();
    assert.equal(input.placeholder, `Search with ${name} or enter address`);
    type("red tulips");
    assert.equal(omnibox.currentSuggestions[0].hint, `Search with ${name}`);
    press("Enter");
    assert.equal(opened(), address);
  }
}));

test("the New Tab page searches with the engine the window hands over, in a private window too", async () => {
  const id = "2809be2e-3c97-448a-90dc-11bf3b86c2dd";
  const settings = () => new Map([["appmage.browser.settings", JSON.stringify({ searchEngine: "bing" })], [`appmage.browser.profiles.${id}.settings`, JSON.stringify({ searchEngine: "duckduckgo" })], [`appmage.browser.profileName.${id}`, "Other"]]);
  const search = async (options) => {
    let address;
    await withBrowser(async ({ component, posted }) => {
      const tab = component.newTab();
      component.bus.emit("tab:loading", { tabId: tab.id, isLoading: false });
      const content = pageThatRan(posted.findLast(({ action, tabId }) => action === "evaluate_js" && tabId === tab.id).script, component.newTabSpare.pageUrl);
      address = Object.assign(Object.create(OsBrowserNewTab.prototype), { content })._parseUrlOrSearch("tulips");
    }, { storage: settings(), ...options });
    return address;
  };
  assert.equal(await search({}), "https://www.bing.com/search?q=tulips");
  assert.equal(await search({ incognito: true }), "https://www.bing.com/search?q=tulips");
  assert.equal(await search({ profileId: id }), "https://duckduckgo.com/?q=tulips");
  assert.match(Object.create(OsBrowserNewTab.prototype)._parseUrlOrSearch("tulips"), /^https:\/\/.+tulips$/u, "without the window it still searches");
});

test("a private window uses the profile's settings and writes none", () => withBrowser(async ({ component, storage }) => {
  const saved = JSON.stringify({ searchEngine: "bing", defaultZoom: 1.5 });
  storage.set("appmage.browser.settings", saved);
  component.settingsStore.set({ searchEngine: "duckduckgo" });
  assert.deepEqual([component.settingsStore.searchEngine().name, component.settingsStore.get().defaultZoom], ["DuckDuckGo", 1.5]);
  assert.equal(storage.get("appmage.browser.settings"), saved);
  assert.equal(new OsBrowserSettingsStore({ getItem: () => "null" }).get().searchEngine, "google", "broken settings are the defaults");
}, { incognito: true }));
