// Duplicate Tab: the tab strip's menu enables it only when the app has `duplicateTab`.
import test from "node:test";
import assert from "node:assert/strict";
import { withBrowser } from "./helpers/browser-component-fixture.js";

const page = (id, extra = {}) => ({ id, title: id, url: `https://${id}.test/`, ...extra });

test("Duplicate Tab opens the same page once, right beside it, in front", () => withBrowser(async ({ component, posted }) => {
  component.tabs = [page("mail"), page("news"), page("maps")];
  component.activeTabId = "maps";
  assert.equal(typeof component.duplicateTab, "function");
  component.emit("tab-duplicate-requested", { id: "mail" });
  await component.duplicateTab("mail");
  assert.deepEqual(component.tabs.map(tab => tab.title), ["mail", "mail", "news", "maps"]);
  assert.equal(component.activeTabId, component.tabs[1].id);
  assert.deepEqual(posted.filter(m => m.action === "new_tab").map(m => m.url), ["https://mail.test/"]);
}));

test("the copy of a pinned tab is not among the pinned ones", () => withBrowser(async ({ component }) => {
  component.tabs = [page("mail", { pinned: true }), page("news", { pinned: true }), page("maps")];
  component.activeTabId = "maps";
  await component.duplicateTab("mail");
  assert.deepEqual(component.tabs.map(tab => [tab.title, Boolean(tab.pinned)]), [["mail", true], ["news", true], ["mail", false], ["maps", false]]);
}));

test("the command browser.tab.duplicate opens the copy of the tab in front, and says which one it is", () => withBrowser(async ({ component }) => {
  component.tabs = [page("mail"), page("news")];
  component.activeTabId = "news";
  const { result: copy, verification } = await component.duplicateBrowserTab({});
  assert.equal(verification.passed, true);
  assert.equal(copy.url, "https://news.test/");
  assert.equal(component.tabs[2].id, copy.id);
  await assert.rejects(async () => component.duplicateBrowserTab({ tabId: "gone" }));
}));
