// Saved tabs when windows close by their last tab, links arrive early, or a crash or an older version left some (B-TAB-9).
import test from "node:test";
import assert from "node:assert/strict";
import { withBrowser } from "./helpers/browser-component-fixture.js";
const page = name => ({ id: name, title: name, url: `https://${name}.test/` });
const machine = () => ({ storage: new Map(), windows: [], slow: null });
const open = (m, id, run) => withBrowser(async ({ component }) => {
  component.launched = []; component.unsavedWorkChanged = () => {};
  component.rpc = async (method, p) => { if (method === "DesktopWindowRpc.listWindows") { await m.slow?.(component); return m.windows.map(windowInstanceId => ({ windowInstanceId })); } if (method === "DesktopAppRegistryRpc.launchApp") component.launched.push(p); };
  m.windows.push(id); await run(component); m.windows = m.windows.filter(x => x !== id);
}, { storage: m.storage, windowId: id });
const browse = (c, ...names) => { c.tabs = names.map(page); c.activeTabId = names[0]; c.saveBrowserState(); };
const titles = c => c.tabs.map(t => t.title);
const MAIN = "shared-org.appmage.Browser";

test("a second window whose last tab was closed does not replace the last session", async () => {
  const m = machine();
  await open(m, MAIN, async main => {
    browse(main, "mail", "news");
    await open(m, "window-2", async second => { browse(second, "maps"); await second.closeTab("maps"); second._beforeUnload(); });
    main._recordClosedWindow();
  });
  await open(m, MAIN, async c => { await c.restoreBrowserState(); assert.deepEqual(titles(c), ["mail", "news"]); });
});
test("a tab opened while the window list is asked does not replace the saved tabs", async () => {
  const m = machine();
  await open(m, MAIN, async main => { browse(main, "mail", "news"); await open(m, "window-2", async s => browse(s, "maps")); });
  await open(m, MAIN, async c => {
    m.slow = async w => { m.slow = null; w.newTab({ url: "https://link.test/", title: "link" }); };
    await c.restoreBrowserState();
    const all = [...titles(c), ...c.launched.length ? ["+window"] : []];
    assert.ok(all.includes("mail") && all.includes("news"), String(all));
  });
});
test("a start with a link after a crash keeps the crashed window's tabs somewhere", async () => {
  const m = machine();
  await open(m, MAIN, async main => browse(main, "mail", "news"));
  await open(m, MAIN, async c => {
    c.newTab({ url: "https://link.test/", title: "link" });
    const kept = JSON.stringify([...m.storage]);
    assert.ok(kept.includes("news.test"), "the tabs of the crash are nowhere");
  });
});
test("0.3.1 session unread because of a start with a link does not replace a later closed session", async () => {
  const m = machine();
  m.storage.set("appmage.browser.session", JSON.stringify({ tabs: [page("old")], activeTabId: "old" }));
  await open(m, MAIN, async c => { browse(c, "mail"); c._recordClosedWindow(); });
  await open(m, MAIN, async c => { await c.restoreBrowserState(); assert.ok([...titles(c)].includes("mail"), String(titles(c))); });
});
test("private window writes nothing", async () => {
  const storage = new Map();
  await withBrowser(async ({ component }) => { component.rpc = async () => []; const before = JSON.stringify([...storage]); component.tabs = [page("secret")]; component.activeTabId = "secret"; component.saveBrowserState(); component._recordClosedWindow(); component.reopenLastClosedWindow(); component._saveSessionSoon(); assert.equal(JSON.stringify([...storage]), before); }, { storage, incognito: true });
});
test("a link opened while the window list is asked stays in front, and is saved with the restored tabs", async () => {
  const m = machine();
  await open(m, MAIN, async main => { browse(main, "mail"); await open(m, "window-2", async s => browse(s, "maps")); });
  await open(m, MAIN, async c => {
    m.slow = async w => { m.slow = null; w.newTab({ url: "https://link.test/", title: "link" }); };
    await c.restoreBrowserState();
    assert.equal(c.tabs.find(tab => tab.id === c.activeTabId).title, "link");
    c.saveBrowserState();
    assert.deepEqual(c.sessions.find(c.sessions.name).tabs.map(tab => tab.title).sort(), ["link", "mail"]);
    assert.deepEqual(c._recentlyClosed(), [], "restored tabs are not offered as closed");
  });
});
test("a start with a link after a crash: Reopen Closed Window has the tabs, once", async () => {
  const m = machine();
  await open(m, MAIN, async main => browse(main, "mail", "news"));
  await open(m, MAIN, async c => {
    c.newTab({ url: "https://link.test/", title: "link" }); c.saveBrowserState();
    assert.deepEqual(c._recentlyClosed().map(entry => entry.tabs.map(tab => tab.title)), [["mail", "news"]]);
  });
});
test("a crashed window nobody brought back does not hide the session that closed after it", async () => {
  const m = machine(), now = Date.now;
  Date.now = () => now() - 3_600_000;
  try { await open(m, "window-2", async s => browse(s, "maps")); } finally { Date.now = now; }
  await open(m, MAIN, async c => { browse(c, "mail"); c._recordClosedWindow(); });
  await open(m, MAIN, async c => { await c.restoreBrowserState(); assert.deepEqual([titles(c), c.launched.length], [["mail"], 1]); });
});
test("an unread session of 0.3.1 waits in Reopen Closed Window", async () => {
  const m = machine();
  m.storage.set("appmage.browser.session", JSON.stringify({ tabs: [page("old")], activeTabId: "old" }));
  await open(m, MAIN, async c => {
    browse(c, "mail");
    assert.deepEqual(c._recentlyClosed().map(entry => entry.tabs[0].title), ["old"]);
    assert.equal(m.storage.has("appmage.browser.session"), false);
  });
});
test("with full storage a window that cannot be reopened stays in the list", async () => {
  const m = machine();
  await open(m, "window-2", async c => { browse(c, "maps"); c._recordClosedWindow(); });
  await open(m, MAIN, async c => {
    c.sessions.put = () => { throw new Error("QuotaExceededError"); };
    try { c.reopenLastClosedWindow(); } catch { /* the present code throws here */ }
    assert.deepEqual([c._recentlyClosed().length, c.launched.length], [1, 0]);
  });
});
test("a save that was still waiting does not turn a closed window into a crashed one", async () => {
  const m = machine();
  await open(m, MAIN, async c => { browse(c, "mail", "news"); c.selectTab("news"); c._saveSessionSoon(); c._recordClosedWindow(); });
  const record = JSON.parse(m.storage.get("appmage.browser.session_shared_org_appmage_Browser"));
  assert.ok(record.closedAt); assert.equal(record.activeTabId, "news");
});

test("two plain starts at the same moment: every saved tab is shown once, and no window opens empty", async () => {
  const m = machine();
  await open(m, "window-a", async a => { browse(a, "mail", "news"); await open(m, "window-b", async b => browse(b, "maps")); });
  await open(m, "window-c", first => open(m, "window-d", async second => {
    // The second start read the saved tabs, and is still waiting when the first one takes them.
    m.slow = async w => { if (w === second) await first.restoreBrowserState(); };
    await second.restoreBrowserState();
    const asked = [...first.launched, ...second.launched].map(p => p.url.split("#")[1]);
    assert.deepEqual([titles(second), second.launched.length, asked.length], [[], 0, 1]);
    const waiting = second.sessions.find(asked[0]).tabs.map(tab => tab.title);
    assert.deepEqual([...titles(first), ...waiting].sort(), ["maps", "mail", "news"].sort());
  }));
});
test("a window of the last session that could not be opened waits for the next start", async () => {
  const m = machine();
  await open(m, "window-a", async a => { browse(a, "mail"); await open(m, "window-b", async b => browse(b, "maps")); });
  await open(m, "window-c", async c => {
    const ask = c.rpc;
    c.rpc = async (method, p) => { if (method === "DesktopAppRegistryRpc.launchApp") throw new Error("refused"); return ask(method, p); };
    await c.restoreBrowserState();
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(c.sessions.untaken(c.sessions.records()).filter(record => record.name !== c.sessions.name).length, 1);
  });
});
