// The Bookmark Manager's changes, for the person and for the Assistant.
import test from "node:test";
import assert from "node:assert/strict";
import { withBrowser } from "./helpers/browser-component-fixture.js";

const SAVED = JSON.stringify([{ id: "tea", title: "Tea", url: "https://tea.test/", folder: "" }, { id: "jam", title: "Jam", url: "https://jam.test/", folder: "Food" }]);
const withBookmarks = run => withBrowser(run, { storage: new Map([["appmage.browser.bookmarks", SAVED]]) });
const stored = storage => JSON.parse(storage.get("appmage.browser.bookmarks"));

test("browser.bookmarks names the id and the folder, so that one can be changed", () => withBookmarks(({ contract }) => {
  assert.deepEqual(contract.read("browser.bookmarks").value.bookmarks[1], { id: "jam", title: "Jam", url: "https://jam.test/", folder: "Food" });
}));

test("a bookmark is renamed, moved and given another address; the rest stays", () => withBookmarks(async ({ component, storage }) => {
  assert.equal((await component.updateBrowserBookmark({ id: "tea", title: "Green tea", folder: "Drinks" })).verification.passed, true);
  await component.updateBrowserBookmark({ id: "jam", url: "jam.test/new", folder: "" });
  assert.deepEqual(stored(storage).map(({ id, title, url, folder }) => [id, title, url, folder]),
    [["tea", "Green tea", "https://tea.test/", "Drinks"], ["jam", "Jam", "https://jam.test/new", ""]]);
}));

test("words are no address: the old one stays, and the person is told", () => withBookmarks(async ({ component, storage }) => {
  await assert.rejects(component.updateBrowserBookmark({ id: "tea", url: "green tea" }), { code: "INVALID_COMMAND_INPUT" });
  await assert.rejects(component.updateBrowserBookmark({ id: "gone", title: "x" }), { code: "NOT_FOUND" });
  const said = [];
  component.alertDialog = async text => { said.push(text); };
  let interact;
  component._openBrowserPanel = async (_kind, options) => { interact = options.onInteraction; };
  component._openBookmarksManagerPanel();
  interact({ action: "update", payload: { id: "tea", url: "javascript:alert(1)" } }, { update: async () => {} });
  assert.equal(said.length, 1);
  assert.equal(component.bookmarks[0].url, "https://tea.test/");
  interact({ action: "remove", payload: { id: "tea" } }, { update: async () => {} });
  assert.deepEqual(stored(storage).map(item => item.id), ["jam"]);
}));

test("a bookmark goes without opening its page", () => withBookmarks(async ({ component, storage }) => {
  assert.equal((await component.removeBrowserBookmark({ id: "jam" })).verification.passed, true);
  assert.deepEqual(stored(storage).map(item => item.id), ["tea"]);
}));

test("full storage: the bookmarks stay as they are kept, the star too, and the person is told", () => withBookmarks(async ({ component, storage }) => {
  component.tabs = [{ id: "t", title: "New", url: "https://new.test/" }]; component.activeTabId = "t";
  const keep = component.profileStorage.setItem, said = [];
  component.profileStorage.setItem = (key, value) => { if (key.endsWith("bookmarks")) throw new Error("QuotaExceededError"); return keep?.call(component.profileStorage, key, value); };
  component.alertDialog = async text => { said.push(text); };
  await component._bookmarkPressed();
  assert.deepEqual(said, ["The bookmark could not be changed. Try again."]);
  for (const change of [() => component.bookmarkBrowserTab({}), () => component.updateBrowserBookmark({ id: "tea", title: "x" }), () => component.removeBrowserBookmark({ id: "tea" })]) {
    await assert.rejects(change(), error => error.code === "NOT_SAVED" && !/Quota/u.test(error.message));
    assert.deepEqual(component.bookmarks, stored(storage));
  }
  assert.equal(component.omniboxComponent.btnBookmark.getAttribute("data-starred"), "false");
}));
