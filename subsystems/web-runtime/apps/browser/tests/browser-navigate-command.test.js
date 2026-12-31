// browser.navigate and browser.tab.new read what they are given as the address bar does, and say what really happened.
import test from "node:test";
import assert from "node:assert/strict";
import { withBrowser } from "./helpers/browser-component-fixture.js";

const loaded = (component, tabId) => component.bus.emit("tab:loading", { tabId, isLoading: false });

test("an address without a scheme and words to search for open like in the address bar", () => withBrowser(async ({ component, nativeUrls }) => {
  const tab = (await component.newBrowserTab({ url: "example.com" })).result;
  assert.equal(nativeUrls.get(tab.id), "https://example.com");
  assert.equal((await component.navigateBrowser({ url: "localhost:8080/a" })).verification.passed, true);
  assert.equal(nativeUrls.get(tab.id), "http://localhost:8080/a");
  component.settingsStore.set({ searchEngine: "duckduckgo" });
  await component.navigateBrowser({ url: "green tea" });
  assert.equal(nativeUrls.get(tab.id), "https://duckduckgo.com/?q=green%20tea");
}));

test("a page that could not load is a failure, though the error page keeps its address", () => withBrowser(async ({ component, contract }) => {
  const tab = (await component.newBrowserTab({ url: "https://one.test/" })).result;
  const url = "https://gone.test/";
  component.bus.navigate(tab.id, url);
  component.bus.emit("tab:load-error", { tabId: tab.id, url, cause: "not-found" });
  const evidence = await contract.commands.get("browser.navigate").verify({ url }, { tabId: tab.id, url, before: "https://one.test/" }, {});
  assert.equal(evidence.passed, false);
  assert.match(evidence.reason, /could not be loaded \(not-found\)/u);
}));

test("a site that sends the tab on to another address has opened, and the answer names that address", () => withBrowser(async ({ component, contract, nativeUrls }) => {
  const tab = (await component.newBrowserTab({ url: "https://one.test/" })).result;
  component.bus.navigate(tab.id, "https://two.test/");
  nativeUrls.set(tab.id, "https://www.two.test/home");
  const verify = () => contract.commands.get("browser.navigate").verify({ url: "https://two.test/" }, { tabId: tab.id, url: "https://two.test/", before: "https://one.test/" }, {});
  setTimeout(() => loaded(component, tab.id), 60);
  const evidence = await verify();
  assert.deepEqual([evidence.passed, evidence.url, evidence.redirected], [true, "https://www.two.test/home", true]);
}));
