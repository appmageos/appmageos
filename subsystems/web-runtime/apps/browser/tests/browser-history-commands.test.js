// The browsing history for the Assistant, and "Clear all" of the History page (B-CLEAR, B-TAB-11).
import test from "node:test";
import assert from "node:assert/strict";
import { withBrowser } from "./helpers/browser-component-fixture.js";
import { OsBrowserHistoryStore } from "../src/client/OsBrowserHistoryStore.js";

const VISITS = ["Tea shop", "Jam shop", "News"].map((title, i) => ({ url: `https://${title.split(" ")[0].toLowerCase()}.test/`, title, favicon: "data:,x", visitCount: 1, lastVisitTime: Date.now() - i * 3_600_000 * 2 }));
const withHistory = (run, options) => withBrowser(async context => {
  const { component, owner } = context;
  component.historyStore._save(VISITS);
  const ask = component.bus.request.bind(component.bus);
  component.bus.request = (action, payload, ...rest) => action === "clear_browsing_data" ? Promise.resolve(owner.cleared ?? { ok: true }) : ask(action, payload, ...rest);
  component.bus.clearBrowsingData = payload => component.bus.request("clear_browsing_data", payload);
  await run(context);
}, options);

test("pages visited before are found by a word, or listed newest first", () => withHistory(async ({ component }) => {
  const found = (await component.searchBrowserHistory({ query: "SHOP", limit: 1 })).result;
  assert.deepEqual([found.total, found.pages.map(page => page.title)], [2, ["Tea shop"]]);
  assert.match(found.pages[0].lastVisit, /^\d{4}-\d\d-\d\dT/u);
  assert.equal((await component.searchBrowserHistory({})).result.pages.at(-1).title, "News");
}));

test("a private window has no history to read or delete", () => withHistory(async ({ component }) => {
  await assert.rejects(component.searchBrowserHistory({}), { code: "PRIVATE_WINDOW" });
  await assert.rejects(component.clearBrowserData({ types: ["history"], timeRange: "all" }), { code: "PRIVATE_WINDOW" });
}, { incognito: true }));

test("one page is taken out", () => withHistory(async ({ component }) => {
  assert.equal((await component.removeFromBrowserHistory({ url: "https://jam.test/" })).verification.passed, true);
  assert.deepEqual(component.historyStore.get().map(entry => entry.title), ["Tea shop", "News"]);
  await assert.rejects(component.removeFromBrowserHistory({ url: "https://jam.test/" }), { code: "NOT_FOUND" });
}));

test("browser.data.clear keeps to the kinds and the time, and a failure is a failure", () => withHistory(async ({ component, owner }) => {
  await component.clearBrowserData({ types: ["history"], timeRange: "hour" });
  assert.deepEqual(component.historyStore.get().map(entry => entry.title), ["Jam shop", "News"]);
  await component.clearBrowserData({ types: ["cache"], timeRange: "all" });
  assert.equal(component.historyStore.get().length, 2);
  owner.cleared = { ok: false, error: { message: "g-io-error" } };
  await assert.rejects(component.clearBrowserData({ types: ["cookies"], timeRange: "all" }), error => error.code === "CLEAR_FAILED" && !/g-io/u.test(error.message));
  await assert.rejects(component.clearBrowserData({ types: [], timeRange: "all" }), { code: "INVALID_COMMAND_INPUT" });
}));

test("a deletion that takes long is neither done nor failed", () => withHistory(async ({ component }) => {
  const { constructor } = component, usual = constructor.CLEAR_ANSWER_MS;
  constructor.CLEAR_ANSWER_MS = 20;
  component.bus.clearBrowsingData = () => new Promise(resolve => setTimeout(resolve, 300, { ok: true }));
  try { await assert.rejects(component.clearBrowserData({ types: ["cookies"], timeRange: "all" }), { code: "STILL_CLEARING" }); } finally { constructor.CLEAR_ANSWER_MS = usual; }
}));

test("Clear all of the History page also forgets closed tabs, saved windows and icons", () => withHistory(async ({ component, storage }) => {
  storage.set("appmage.browser.recentlyClosed", JSON.stringify([{ kind: "tab", tab: { url: "https://tea.test/" }, closedAt: 1 }]));
  storage.set("appmage.browser.session_other", JSON.stringify({ tabs: [{ url: "https://tea.test/" }], savedAt: 1, closedAt: 1 }));
  let answer;
  component._openBrowserPanel = async (_kind, options) => { answer = options.onInteraction; };
  component._openHistoryPanel();
  await answer({ action: "clear-all" }, { update: async () => {} });
  assert.deepEqual([component.historyStore.get(), component._recentlyClosed(), storage.has("appmage.browser.session_other")], [[], [], false]);
}));

test("full storage: the oldest visits make room for the new one", () => {
  const kept = new Map(), storage = { getItem: key => kept.get(key) ?? null, setItem(key, value) { if (value.length > 400) throw new Error("QuotaExceededError"); kept.set(key, value); } };
  const store = new OsBrowserHistoryStore(storage);
  for (let i = 0; i < 20; i++) store.addVisit(`https://site${i}.test/`, `Site ${i}`);
  assert.equal(store.get()[0].title, "Site 19");
});
