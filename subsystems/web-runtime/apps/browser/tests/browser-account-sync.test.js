// The Browser's side of sync: synced bookmarks merge in local order with one per URL, a
// bookmark deleted elsewhere goes, history keeps the newest visit per URL, history ids are stable,
// and the sync step stays quiet when sync is off or the account must sign in again.
import test from "node:test";
import assert from "node:assert/strict";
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
  const merged = mergeBookmarks(local, synced);
  assert.deepEqual(merged.map((b) => b.id), ["a", "b", "c"]);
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
