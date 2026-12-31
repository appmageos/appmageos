// The Downloads list: its buttons and the browser.download commands are one path, and nothing fails in silence.
import test from "node:test";
import assert from "node:assert/strict";
import { withBrowser, ElementFixture } from "./helpers/browser-component-fixture.js";
import { BrowserDownloadActions } from "../src/client/BrowserDownloadActions.js";
import { OsBrowserDownloadsDrawer } from "../src/client/components/OsBrowserDownloadsDrawer.js";

const DONE = { id: "done", state: "completed", progress: 1, filename: "tea.pdf", path: "/home/u/Downloads/tea.pdf", uri: "https://one.test/tea.pdf" };
const FAILED = { id: "failed", state: "failed", failed: true, reason: "network", filename: "a.iso", uri: "https://one.test/a.iso" };
const RUNNING = { id: "running", state: "downloading", progress: 0.2, filename: "b.iso", uri: "https://one.test/b.iso" };
const MANUAL = { id: "page", state: "failed", failed: true, reason: "interrupted", filename: "old" };

function withList(run, { items = [DONE, FAILED, RUNNING, MANUAL], gone = false, launch = { success: true }, ...options } = {}) {
  return withBrowser(async ({ component, contract, posted }) => {
    const list = new OsBrowserDownloadsDrawer({ bus: component.bus, profileStorage: { getItem: () => JSON.stringify(items), setItem() {} } });
    list.renderDownloads = () => {};
    component.downloadsComponent = list;
    component.toolbarComponent = { setActiveTab() {}, btnDownloads: Object.assign(new ElementFixture("button"), { style: { setProperty() {} } }) };
    component._showDownloads = async () => true;
    const calls = [], said = [];
    component.rpc = async (method, params) => {
      calls.push([method, params]);
      if (method === "FileManagerRpc.getFileMetadata") { if (gone) throw new Error("ENOENT: no such file"); return { size: 5 }; }
      return launch;
    };
    component.alertDialog = async text => { said.push(text); };
    component.newTab({ url: "https://one.test/" });
    const send = component.bus.send.bind(component.bus);
    component.bus.send = (action, payload) => {
      if (action === "download_uri") setTimeout(() => list.apply({ id: "new", state: "checking", filename: "a.iso", uri: payload.uri }), 5);
      if (action === "cancel_download") setTimeout(() => list.apply({ id: payload.downloadId, state: "failed", failed: true, reason: "cancelled" }), 5);
      return send(action, payload);
    };
    await run({ component, contract, list, calls, said, posted });
  }, options);
}
const press = async (component, action, id) => component.downloadActions.pressed(action, { id });

test("browser.downloads shows what the list shows, a failure with its reason", () => withList(({ contract }) => {
  const { value } = contract.read("browser.downloads", { limit: 2 });
  assert.equal(value.total, 4);
  assert.deepEqual(value.downloads.map(({ id, state, reason, canRetry, path }) => [id, state, reason, canRetry, path]),
    [["done", "completed", undefined, false, DONE.path], ["failed", "failed", "network", true, ""]]);
}));

test("in a private window the list names nothing", () => withList(({ component, contract, list }) => {
  assert.equal(component.isIncognito, true);
  const [first] = contract.read("browser.downloads").value.downloads;
  assert.deepEqual([first.filename, first.path, first.url], ["[incognito]", "[incognito]", "[incognito]"]);
  assert.ok(list.downloads.length);
}, { incognito: true }));

test("Open and Show in Files hand the finished file on", () => withList(async ({ component, calls }) => {
  await component.openBrowserDownload({ id: "done" });
  await component.showBrowserDownload({ id: "done" });
  assert.deepEqual(calls.filter(([method]) => method.startsWith("DesktopApp")), [
    ["DesktopAppRegistryRpc.openFile", { filePath: DONE.path }], ["DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Files", filePath: DONE.path }]]);
  await assert.rejects(component.openBrowserDownload({ id: "running" }), { code: "NOT_FINISHED" });
}));

test("a file that is gone is said, to the person and to the Assistant", () => withList(async ({ component, said, calls }) => {
  await press(component, "open-download", "done");
  assert.match(said[0], /no longer there/u);
  await assert.rejects(component.showBrowserDownload({ id: "done" }), { code: "FILE_GONE" });
  assert.equal(calls.some(([method]) => method.startsWith("DesktopApp")), false);
}, { gone: true }));

test("an app that did not open is said, without the system's own words", () => withList(async ({ component, said }) => {
  await press(component, "open-download", "done");
  assert.equal(said.length, 1);
  assert.doesNotMatch(said[0], /spawn/u);
}, { launch: { success: false, error: "spawn xdg-open ENOENT" } }));

test("a failed download starts again as a new entry; without an address it says so", () => withList(async ({ component, list, said }) => {
  const again = await component.retryBrowserDownload({ id: "failed" });
  assert.equal(again.verification.passed, true);
  assert.equal(again.result.id, "new");
  assert.equal(list.downloads.some(item => item.id === "failed"), false);
  await press(component, "retry-download", "page");
  assert.match(said[0], /can't be started again/u);
  assert.ok(list.downloads.some(item => item.id === "page"), "the entry stays");
}));

test("a site that does not answer: the failed entry stays, and the person is told", () => withList(async ({ component, list, said }) => {
  const usual = BrowserDownloadActions.STARTS_WITHIN_MS, { bus } = component;
  BrowserDownloadActions.STARTS_WITHIN_MS = 60;
  const asked = [];
  bus.downloadUri = (_tab, uri) => { asked.push(uri); };
  try {
    await Promise.all([press(component, "retry-download", "failed"), assert.rejects(component.retryBrowserDownload({ id: "failed" }), { code: "STILL_RUNNING" })]);
  } finally { BrowserDownloadActions.STARTS_WITHIN_MS = usual; }
  assert.deepEqual([asked.length, said.length], [1, 1]);
  assert.match(said[0], /not answered yet/u);
  assert.ok(list.downloads.some(item => item.id === "failed"), "the entry stays");
  await press(component, "open-download", "gone");
  assert.match(said[1], /no longer in the list/u);
}));

test("a running download is cancelled, and only a running one", () => withList(async ({ component, contract }) => {
  assert.equal((await component.cancelBrowserDownload({ id: "running" })).verification.passed, true);
  assert.equal(contract.read("browser.downloads").value.downloads.find(item => item.id === "running").reason, "cancelled");
  await assert.rejects(component.cancelBrowserDownload({ id: "done" }), { code: "NOT_RUNNING" });
}));

test("a download starts from a web address only", () => withList(async ({ component }) => {
  assert.deepEqual((await component.startBrowserDownload({ url: "https://one.test/a.iso" })).result, { id: "new", filename: "a.iso", state: "checking" });
  for (const url of ["file:///etc/passwd", "javascript:alert(1)", "tea"]) await assert.rejects(component.startBrowserDownload({ url }), { code: "INVALID_COMMAND_INPUT" });
}));

test("taking entries off the list keeps a running download", () => withList(async ({ component, list }) => {
  assert.equal((await component.removeBrowserDownload({ id: "done" })).verification.passed, true);
  await assert.rejects(component.removeBrowserDownload({ id: "running" }), { code: "STILL_RUNNING" });
  const cleared = await component.clearBrowserDownloads({});
  assert.deepEqual([cleared.result, cleared.verification.passed], [{ removed: 2, running: 1 }, true]);
  assert.deepEqual(list.downloads.map(item => item.id), ["running"]);
}));
