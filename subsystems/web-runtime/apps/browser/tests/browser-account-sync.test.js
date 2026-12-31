// The Browser's side of sync: synced bookmarks merge in local order with one per URL, a
// bookmark deleted elsewhere goes, history keeps the newest visit per URL, history ids are stable,
// and the sync step stays quiet when sync is off or the account must sign in again.
import test from "node:test";
import assert from "node:assert/strict";
import { withBrowser } from "./helpers/browser-component-fixture.js";
import { mergeBookmarks, mergeHistory, historyIdOf, OsBrowserSync } from "../src/client/OsBrowserSync.js";

const quietLog = { debug() {}, info() {}, warn() {}, error() {} };

test("synced bookmarks keep local order, add new ones after, drop deleted ones and duplicate URLs", () => {
  const local = [{ id: "a", title: "A", url: "https://a/", folder: "" }, { id: "gone", title: "G", url: "https://g/", folder: "" }, { id: "b", title: "B", url: "https://b/", folder: "" }];
  const synced = [
    { id: "b", data: { title: "B renamed", url: "https://b/", folder: "" } },
    { id: "a", data: { title: "A", url: "https://a/", folder: "" } },
    { id: "c", data: { title: "C", url: "https://c/", folder: "Work" } },
    { id: "a2", data: { title: "A again (other computer's default)", url: "https://a/", folder: "" } },
  ];
  const merged = mergeBookmarks(local, synced, ["gone"]);
  assert.deepEqual(merged.map((b) => b.id), ["a", "b", "c"]);
  assert.deepEqual(mergeBookmarks(local, synced).map((b) => b.id), ["a", "gone", "b", "c"], "one the answer does not name was added meanwhile");
  assert.equal(merged[1].title, "B renamed");
  assert.equal(merged[2].folder, "Work");
});

test("synced history keeps the newest visit per URL, newest first", () => {
  const local = [{ url: "https://a/", title: "A", visitCount: 3, lastVisitTime: 100 }, { url: "https://b/", title: "B", visitCount: 1, lastVisitTime: 300 }];
  const synced = [{ id: historyIdOf("https://a/"), data: { url: "https://a/", title: "A newer", visitCount: 1, lastVisitTime: 500 } }, { id: historyIdOf("https://b/"), data: { url: "https://b/", title: "B older", lastVisitTime: 200 } }];
  const merged = mergeHistory(local, synced);
  assert.deepEqual(merged.map((e) => [e.url, e.title]), [["https://a/", "A newer"], ["https://b/", "B"]]);
  assert.equal(merged[0].visitCount, 3);
});

test("history ids are stable, short and fit the portal's record id rule", () => {
  const id = historyIdOf("https://example.com/a?b=c#d");
  assert.equal(id, historyIdOf("https://example.com/a?b=c#d"));
  assert.notEqual(id, historyIdOf("https://example.com/a?b=c#e"));
  assert.match(id, /^[A-Za-z0-9._:-]{1,128}$/u);
  assert.match(historyIdOf(`https://x/${"y".repeat(5000)}`), /^[A-Za-z0-9._:-]{1,128}$/u);
});

function fakeApp(answer) {
  const calls = [];
  return {
    calls,
    isIncognito: false,
    bookmarks: [{ id: "a", title: "A", url: "https://a/", folder: "" }],
    tabs: [{ url: "https://open.example/", title: "Open" }, { url: "about:newtab" }],
    historyStore: { get: () => [], _save() {} },
    rpc: async (method, params) => { calls.push([method, params]); return answer(params); },
    _bookmarksChanged() { this.changedCount = (this.changedCount || 0) + 1; },
    _updateMenu() {},
  };
}

test("sync applies a bookmark from another computer; open tabs from others show up", async () => {
  const app = fakeApp(({ kind }) => kind === "bookmarks"
    ? { ok: true, items: [{ id: "a", data: { title: "A", url: "https://a/" } }, { id: "z", data: { title: "Z", url: "https://z/" } }] }
    : kind === "tabs" ? { ok: true, device: "me", items: [{ id: "me", data: { name: "this", tabs: [] } }, { id: "aspen-1", data: { name: "aspen", tabs: [{ url: "https://aspen.example/", title: "On Aspen" }] } }] }
    : { ok: true, off: true });
  const sync = new OsBrowserSync(app);
  sync._log = quietLog;
  await sync.syncAll();
  assert.deepEqual(app.bookmarks.map((b) => b.id), ["a", "z"]);
  assert.equal(app.changedCount, 1);
  assert.deepEqual(sync.otherComputers, [{ computer: "aspen", updatedAt: null, tabs: [{ url: "https://aspen.example/", title: "On Aspen" }] }]);
  // Only real web tabs leave this computer.
  const tabsCall = app.calls.find(([, p]) => p.kind === "tabs");
  assert.deepEqual(tabsCall[1].items, [{ title: "Open", url: "https://open.example/" }]);
});

test("not signed in for sync: one try, then quiet until something changes", async () => {
  const app = fakeApp(() => ({ ok: false, code: "SYNC_SIGN_IN_AGAIN" }));
  const sync = new OsBrowserSync(app);
  sync._log = quietLog;
  await sync.syncAll();
  await sync.syncAll();
  assert.equal(app.calls.length, 1);
  assert.equal(app.changedCount, undefined);
});

test("incognito windows never sync", async () => {
  const app = fakeApp(() => ({ ok: true, items: [] }));
  app.isIncognito = true;
  const sync = new OsBrowserSync(app);
  sync._log = quietLog;
  assert.equal(await sync.syncKind("bookmarks"), "stopped");
  assert.equal(app.calls.length, 0);
});

test("a change to a kind the Browser does not hold (settings, Wi-Fi, clipboard, apps) asks for nothing", () => {
  // Live on the default VM 2026-12-14: account-sync-changed {kind: "wifi"/"settings"/...} made the
  // Browser call AccountSyncRpc.reconcile with that kind, which the RPC refuses (an error each time).
  const app = fakeApp(() => ({ ok: true, items: [] }));
  const sync = new OsBrowserSync(app);
  sync._log = quietLog;
  const handlers = {};
  sync.start({ on: (name, fn) => { handlers[name] = fn; }, off() {} });
  const scheduled = [];
  sync.later = (kind) => scheduled.push(kind);
  for (const kind of ["wifi", "clipboard", "apps", "settings", "keyreq", "bookmarks", "history", "tabs"]) handlers["account-sync-changed"]({ kind });
  handlers["account-sync-changed"]({});
  sync.stop();
  assert.deepEqual(scheduled, ["bookmarks", "history", "all", "all"]);
});

test("more bookmarks than sync takes: nothing is sent, and the Browser knows why, only while sync is on", async () => {
  let on = true;
  const app = fakeApp(() => ({ ok: true, on, signedIn: true, kinds: { bookmarks: true }, items: [] }));
  const sync = new OsBrowserSync(app);
  sync._log = quietLog;
  app.bookmarks = Array.from({ length: 5001 }, (_, i) => ({ id: `b${i}`, url: `https://s${i}.test/` }));
  assert.equal(await sync.syncKind("bookmarks"), "failed");
  assert.deepEqual([sync.bookmarksProblem, app.calls.map(([method]) => method)], ["TOO_MANY", ["AccountSyncRpc.status"]]);
  on = false;
  await sync.syncKind("bookmarks");
  assert.equal(sync.bookmarksProblem, null);
  assert.equal(app.bookmarks.length, 5001, "none is lost");
  sync.bookmarksProblem = "TOO_MANY";
  app.bookmarks = app.bookmarks.slice(0, 1);
  await sync.syncKind("bookmarks");
  assert.equal(sync.bookmarksProblem, null, "gone when it syncs again");
});

/** A Browser window over a storage, with sync against `account`: a server that answers like AccountSyncService. */
const BOOKMARKS = "appmage.browser.bookmarks";
async function windowOver(storage, run) {
  await withBrowser(async ({ component, owner }) => {
    const sync = component.accountSync; sync._log = quietLog; sync.later = () => {};
    component._log = quietLog;
    await run({ component, sync, owner });
  }, { storage });
}
const bookmark = (id) => ({ id, title: id, url: `https://${id}.test/`, folder: "" });
const record = ({ id, title, url }) => ({ id, data: { title, url, folder: "", icon: null } });

test("bookmarks from another computer that can't be stored: nothing is deleted there, also after a restart", async () => {
  const storage = new Map([[BOOKMARKS, JSON.stringify([bookmark("own")])]]);
  const account = ["own", "x", "y"].map((id) => record(bookmark(id))), sent = [];
  const answer = async (method, params) => { if (method !== "AccountSyncRpc.reconcile") return {}; sent.push(params); return { ok: true, items: account, deleted: [] }; };
  let full = true;
  for (let start = 0; start < 2; start += 1) await windowOver(storage, async ({ component, sync }) => {
    component.rpc = answer;
    const { profileStorage } = component, keep = profileStorage.setItem;
    profileStorage.setItem = (key, value) => { if (full && key === BOOKMARKS) throw new Error("QuotaExceededError"); return keep.call(profileStorage, key, value); };
    for (let i = 0; i < 2; i += 1) assert.equal(await sync.syncKind("bookmarks"), "failed");
    assert.equal(sync.bookmarksProblem, "NO_ROOM");
    await sync.syncAll();
    assert.ok(sent.some(({ kind }) => kind === "tabs"), "the other kinds go on");
  });
  for (const { kind, items, deleted } of sent) if (kind === "bookmarks") assert.deepEqual([items.map((item) => item.id), deleted], [["own"], []]);
  full = false;
  await windowOver(storage, async ({ component, sync }) => {
    component.rpc = answer;
    assert.equal(await sync.syncKind("bookmarks"), "ok");
    assert.deepEqual([component.bookmarks.map(({ id }) => id), sync.bookmarksProblem], [["own", "x", "y"], null]);
  });
});

test("what the person deletes is named once, with what hides behind it, and does not come back meanwhile", () => windowOver(new Map([[BOOKMARKS, JSON.stringify([bookmark("a"), bookmark("b"), bookmark("c")])]]), async ({ component, sync }) => {
  const sent = [];
  let meanwhile = null, items = [...["a", "b", "c"].map((id) => record(bookmark(id))), { id: "a2", data: record(bookmark("a")).data }];
  component.rpc = async (method, params) => { sent.push(params); const during = meanwhile; meanwhile = null; await during?.(); return { ok: true, items, deleted: [] }; };
  await sync.syncKind("bookmarks");
  await component.removeBrowserBookmark({ id: "a" });
  items = items.filter(({ id }) => !id.startsWith("a"));
  meanwhile = () => component.removeBrowserBookmark({ id: "b" });
  await sync.syncKind("bookmarks");
  assert.deepEqual(sent[1].deleted.map(({ id }) => id), ["a", "a2"]);
  assert.deepEqual(component.bookmarks.map(({ id }) => id), ["c"], "b was deleted while the account answered");
  await sync.syncKind("bookmarks");
  assert.deepEqual(sent[2].deleted.map(({ id }) => id), ["b"]);
  component.rpc = async () => ({ ok: false, code: "OFFLINE" });
  component.newTab({ url: "https://c.test/" });
  await component.bookmarkBrowserTab({ bookmarked: false });
  await sync.syncKind("bookmarks");
  assert.deepEqual(sync.marks.of("bookmarks").deleted.map(({ id }) => id).slice(-1), ["c"], "kept until the account has it");
}));

test("a changed bookmark takes the same page's other record with it, so the old address does not come back", () => windowOver(new Map([[BOOKMARKS, JSON.stringify([bookmark("a")])]]), async ({ component, sync }) => {
  const sent = [];
  let items = [record(bookmark("a")), { id: "a2", data: record(bookmark("a")).data }];
  component.rpc = async (method, params) => { sent.push(params); return { ok: true, items, deleted: [] }; };
  await sync.syncKind("bookmarks");
  const { profileStorage } = component, keep = profileStorage.setItem;
  profileStorage.setItem = () => { throw new Error("QuotaExceededError"); };
  assert.throws(() => component.changeBookmark("a", { url: "https://new.test/" }));
  profileStorage.setItem = keep;
  assert.deepEqual(sync.marks.of("bookmarks").deleted, [], "not saved: nothing is named");
  await component.updateBrowserBookmark({ id: "a", url: "https://new.test/" });
  assert.deepEqual(sync.marks.of("bookmarks").deleted.map(({ id }) => id), ["a2"]);
  items = [record({ ...bookmark("a"), url: "https://new.test/" })];
  await sync.syncKind("bookmarks");
  assert.deepEqual([sent[1].deleted.map(({ id }) => id), component.bookmarks.map(({ url }) => url)], [["a2"], ["https://new.test/"]]);
}));

test("an older list of this window never goes to the account, nor over what another window stored meanwhile", () => {
  const storage = new Map([[BOOKMARKS, JSON.stringify([bookmark("a")])]]);
  const newer = (title) => storage.set(BOOKMARKS, JSON.stringify([{ ...bookmark("a"), title }]));
  return windowOver(storage, async ({ component, sync }) => {
    const sent = [];
    component.rpc = async (method, params) => { sent.push(params); newer("3"); return { ok: true, items: [], deleted: [] }; };
    newer("2");
    await sync.syncKind("bookmarks");
    assert.deepEqual([sent[0].items[0].data.title, JSON.parse(storage.get(BOOKMARKS))[0].title, component.bookmarks[0].title], ["2", "3", "3"]);
  });
});

test("history: a page, a time and all of it are named; a full storage names nothing", () => windowOver(new Map(), async ({ component, sync }) => {
  const now = Date.now(), url = "https://a.test/";
  component.historyStore._save([{ url, title: "A", lastVisitTime: now }, { url: "https://b.test/", title: "B", lastVisitTime: now - 9_000_000 }]);
  assert.deepEqual(sync.marks.of("history"), { deleted: [], cleared: [] });
  component.forgetVisit(url);
  assert.deepEqual(sync.marks.of("history").deleted.map(({ id }) => id), [historyIdOf(url)]);
  component.bus.clearBrowsingData = async () => ({ ok: true });
  await component.clearBrowsingData({ types: ["history"], timeRange: "all" });
  assert.deepEqual(sync.marks.of("history").cleared.map(({ from }) => from), [0]);
}));

test("a page that failed to load is only named when its visit can have reached the account", () => windowOver(new Map(), async ({ component, sync }) => {
  component.rpc = async () => ({ ok: true, items: [], deleted: [] });
  const url = "https://a.test/";
  component.newTab({ url: "https://start.test/" });
  const tab = component.tabs.at(-1);
  const visit = () => { tab.lastVisit = { url, undo: component.historyStore.addVisit(url, "A") }; };
  const fails = () => component.bus.emit("tab:load-error", { tabId: tab.id, url, cause: "dns" });
  visit(); fails();
  assert.deepEqual([sync.marks.of("history").deleted, component.historyStore.get().some((entry) => entry.url === url)], [[], false]);
  visit();
  await sync.syncKind("history");
  fails();
  assert.deepEqual(sync.marks.of("history").deleted.map(({ id }) => id), [historyIdOf(url)]);
}));

test("another window of the profile stored bookmarks: this one shows them and does not undo them", () => {
  const storage = new Map([[BOOKMARKS, JSON.stringify([bookmark("a")])]]);
  return windowOver(storage, async ({ component }) => {
    storage.set(BOOKMARKS, JSON.stringify([bookmark("a"), bookmark("b")]));
    component._bookmarksKeptElsewhere();
    await component.updateBrowserBookmark({ id: "a", title: "A" });
    assert.deepEqual(JSON.parse(storage.get(BOOKMARKS)).map(({ title }) => title), ["A", "b"]);
    assert.equal(component.profileStorage.isKey(BOOKMARKS, "theme"), false);
  });
});
