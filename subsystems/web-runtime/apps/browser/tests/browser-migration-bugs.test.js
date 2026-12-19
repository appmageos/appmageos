import test from "node:test";
import assert from "node:assert/strict";
import { OsBrowserApp } from "../src/client/components/OsBrowserApp.js";
import { OsBrowserBus } from "../src/client/OsBrowserBus.js";

test("Bookmark mutation honors an explicitly targeted background tab", () => {
  const app = Object.create(OsBrowserApp.prototype);
  let activeStarChanges = 0;
  Object.assign(app, { tabs: [{ id: "a", title: "Active", url: "https://active.example" }, { id: "b", title: "Background", url: "https://background.example" }],
    activeTabId: "a", bookmarks: [], _bookmarksChanged() {},
    omniboxComponent: { btnBookmark: { setAttribute() { activeStarChanges++; } } } });
  assert.equal(app.toggleBookmarkCurrentTab("b").bookmarked, true);
  assert.equal(app.bookmarks[0].url, "https://background.example");
  assert.equal(activeStarChanges, 0, "Background mutation must not star the active omnibox");
});

test("Browser bus removes all owned native listeners on destruction", () => {
  const before = globalThis.window, listeners = new Map();
  globalThis.window = { addEventListener(event, listener) { if (!listeners.has(event)) listeners.set(event, new Set()); listeners.get(event).add(listener); },
    removeEventListener(event, listener) { listeners.get(event)?.delete(listener); } };
  try {
    const bus = new OsBrowserBus();
    assert.ok([...listeners.values()].some(set => set.size));
    bus.destroy();
    assert.equal([...listeners.values()].reduce((count, set) => count + set.size, 0), 0);
  } finally { globalThis.window = before; }
});

test("Destroying Browser bus resolves pending native requests and rejects further dispatch", async () => {
  const bus = new OsBrowserBus();
  const response = bus.request("evaluate_js", { tabId: "owned", script: "location.href" });
  bus.destroy();
  assert.equal((await response).error.code, "BROWSER_CLOSED");
  assert.equal((await bus.request("reload", {})).error.code, "BROWSER_CLOSED");
  assert.equal(bus.send("reload", {}), null);
});
