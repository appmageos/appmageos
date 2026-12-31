// 2026-12-17: a file link in an app window did nothing, and an attachment was saved without a word.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { AppDownloadBridge, CONTROL_EVENT, DOWNLOAD_EVENT, PROGRESS_NOTICE_MS } from "../src/client/components/desktop/AppDownloadBridge.js";

const t = (key, vars = {}) => key.replace(/\{(\w+)\}/gu, (_, name) => vars[name]);
const checking = { id: "dl_1", state: "checking", filename: "disk.iso", path: "/home/u/Downloads/disk.iso", totalBytes: 2_250_000_000, receivedBytes: 0, appName: "Omnix" };

function bridge({ availableBytes = 9e9, space = async () => ({ availableBytes }) } = {}) {
  const posted = [], notices = [], target = new EventTarget(), clock = { now: 1_000_000 };
  const it = new AppDownloadBridge({ t, target, now: () => clock.now, post: message => posted.push(message),
    rpc: async (method, params) => {
      if (method === "OsBrowserRpc.downloadSpace") { assert.equal(params.path, checking.path); return space(); }
      assert.equal(method, "NotificationRpc.receiveNotification");
      notices.push(params.notif);
    } });
  it._log = { warn() {} };
  return { it, posted, notices, target, clock };
}

test("a download that fits starts, says its size, shows progress quietly and ends with the file", async () => {
  const { it, posted, notices, clock } = bridge();
  await it.apply(checking);
  assert.deepEqual(posted, [{ action: "app_download", op: "start", downloadId: "dl_1" }]);
  assert.equal(notices[0].text, "Starting download of 2.25 GB…");
  await it.apply({ id: "dl_1", state: "downloading", progress: 0.1, receivedBytes: 225_000_000 });
  assert.equal(notices.length, 1, "progress does not replace the start pop-up at once");
  clock.now += PROGRESS_NOTICE_MS;
  await it.apply({ id: "dl_1", state: "downloading", progress: 0.1, receivedBytes: 225_000_000 });
  await it.apply({ id: "dl_1", state: "downloading", progress: 0.11, receivedBytes: 240_000_000 });
  assert.equal(notices.length, 2, "progress is throttled");
  clock.now += PROGRESS_NOTICE_MS;
  await it.apply({ id: "dl_1", state: "downloading", progress: 0.2, receivedBytes: 450_000_000 });
  await it.apply({ id: "dl_1", state: "completed", progress: 1, receivedBytes: 2_250_000_000 });
  assert.deepEqual(notices.map(notice => [notice.id, notice.title, notice.appName, notice.toast]), [true, false, false, true].map(toast => ["app-download-dl_1", "disk.iso", "Omnix", toast]));
  assert.equal(notices[2].text, "450 MB of 2.25 GB (20%)");
  assert.deepEqual([notices[3].text, notices[3].appId, notices[3].target], ["Completed", "org.appmage.Files", { filePath: checking.path }]);
  assert.ok(notices.slice(0, 3).every(notice => !notice.appId), "the app's id would hold the pop-up back while its window is focused");
});

test("a file that does not fit is refused once, with both sizes", async () => {
  const { it, posted, notices } = bridge({ availableBytes: 849_000_000 });
  await it.apply(checking);
  await it.apply({ id: "dl_1", state: "failed", failed: true, reason: "cancelled" });
  assert.equal(posted[0].op, "cancel");
  assert.deepEqual(notices.map(notice => [notice.text, notice.toast]), [["Not enough space: this needs 2.25 GB and 849 MB is free.", true]]);
});

test("an unreadable free space never blocks, and a failure gives its cause", async () => {
  const { it, posted, notices } = bridge({ space: async () => { throw new Error("no answer"); } });
  await it.apply(checking);
  assert.equal(posted[0].op, "start");
  await it.apply({ id: "dl_1", state: "failed", failed: true, reason: "network" });
  assert.deepEqual([notices.at(-1).text, notices.at(-1).toast], ["The connection was lost before the download finished.", true]);
});

test("the desktop listens for the shell's event until it stops", async () => {
  const { it, posted, target } = bridge();
  const send = () => target.dispatchEvent(Object.assign(new Event(DOWNLOAD_EVENT), { detail: checking }));
  it.start(); send(); await new Promise(resolve => setImmediate(resolve)); await it.notices;
  it.stop(); send(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(posted.length, 1);
});

test("a running download has Cancel and a failed one Try again, and the buttons reach the shell", async () => {
  const { it, posted, notices, clock } = bridge();
  const labels = () => notices.at(-1).actions.map(action => [action.label, action.rpc, action.params]);
  const uri = "https://example.org/disk.iso";
  await it.apply({ ...checking, uri });
  assert.deepEqual(labels(), [["Cancel", "AppDownloadRpc.cancel", { downloadId: "dl_1" }]]);
  clock.now += PROGRESS_NOTICE_MS;
  await it.apply({ id: "dl_1", state: "downloading", progress: 0.1, receivedBytes: 225_000_000 });
  assert.deepEqual(labels()[0][0], "Cancel");
  const listeners = new Map();
  const socket = { on: (name, run) => listeners.set(name, run), off: name => listeners.delete(name) };
  it.attach(socket);
  listeners.get(CONTROL_EVENT)({ op: "cancel", downloadId: "dl_1" });
  listeners.get(CONTROL_EVENT)({ op: "start", downloadId: "dl_1" });
  assert.deepEqual(posted.slice(1), [{ action: "app_download", op: "cancel", downloadId: "dl_1" }], "only Cancel and Try again");
  await it.apply({ id: "dl_1", state: "failed", failed: true, reason: "cancelled" });
  assert.deepEqual([notices.at(-1).text, notices.at(-1).toast], ["Cancelled", false], "the person's own Cancel does not pop up");
  await it.apply({ ...checking, id: "dl_2", uri });
  await it.apply({ id: "dl_2", state: "failed", failed: true, reason: "network" });
  assert.deepEqual(labels(), [["Try again", "AppDownloadRpc.retry", { downloadId: "dl_2" }]]);
  it.stop();
  assert.equal(listeners.size, 0);
});

test("offline shows the pause at once, and its end", async () => {
  const { it, posted, notices } = bridge();
  it.setOffline(true);
  assert.deepEqual(posted, [{ action: "app_download", op: "network", offline: true }]);
  await it.apply(checking);
  await it.apply({ id: "dl_1", state: "downloading", progress: 0.1, receivedBytes: 225_000_000 });
  await it.apply({ id: "dl_1", state: "paused" });
  assert.equal(notices.at(-1).text, "Paused: no internet connection. 225 MB saved so far");
  await it.apply({ id: "dl_1", state: "downloading" });
  assert.equal(notices.at(-1).text, "225 MB of 2.25 GB (10%)");
  assert.equal(notices.length, 3);
});

test("app windows and Browser tabs share one response policy, and only the desktop answers", async () => {
  const shell = name => readFile(new URL(`../../../shell/src/${name}`, import.meta.url), "utf8");
  const [app, browser, actions] = await Promise.all(["web_app.rs", "browser.rs", "bridge_policy.rs"].map(shell));
  // Both ask the address rule (tab_policy.rs) first, then the same shared response policy.
  const policy = /connect_decide_policy\(move \|\w+, decision, decision_type\| \{[\s\S]{0,600}?if answered\.is_some_and\(\|uri\| !decide_scope\.may_load\(&uri\)\) \{\s*decision\.ignore\(\);\s*return true;\s*\}\s*if let Some\(handled\) = crate::browser_downloads::decide_response\(decision\) \{\s*return handled;/u;
  assert.match(app, policy);
  // A tab's own refusals come first: a system address, and a link of another app. Between them and the shared policy nothing
  // lets a load through, so every other answer still passes decide_response.
  const tab = /connect_decide_policy\(move \|\w+, decision, decision_type\| \{([\s\S]*?)if let Some\(handled\) = crate::browser_downloads::decide_response\(decision\) \{\s*return handled;/u.exec(browser)?.[1] || "";
  assert.match(tab, /TabAnswer::Refuse => \{[^}]*decision\.ignore\(\);\s*return true;\s*\}/u);
  assert.doesNotMatch(tab, /return false|decision\.use_\(\)|decision\.download\(\)/u);
  // A page of this computer is held until its own rules are ready (local_pages.rs); then it is asked again, or refused.
  const held = "if state_policy.local_pages.hold(&target, decision) { return true; }";
  assert.equal(tab.split(held).length, 2);
  assert.equal(tab.replace(held, "").match(/return true;/gu).length, tab.match(/decision\.ignore\(\);/gu).length, "each early answer refuses the load");
  assert.match(app, /fn lock_view\([^{]*\{\s*watch_downloads\(webview, &frame, is_popup\);/u);
  assert.match(app, new RegExp(DOWNLOAD_EVENT, "u"));
  assert.match(actions, /action\("app_download", &\[Desktop\], false\)/u);
});
