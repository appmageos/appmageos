// Save Link As, Save Image As, Save Page As (B-SAVE): the person chooses the place.
import test from "node:test";
import assert from "node:assert/strict";
import { withBrowser } from "./helpers/browser-component-fixture.js";
import { pageFileName } from "../src/client/BrowserSaveAs.js";

const HELD = { id: "dl_1", state: "checking", ask: true, filename: "report.pdf", path: "/home/u/Downloads/report.pdf", totalBytes: 10 };
const later = () => new Promise(resolve => setTimeout(resolve, 5));

async function browser(run, { answer = null, free = 1e9 } = {}) {
  await withBrowser(async ({ component, posted, owner }) => {
    const seen = { dialogs: [], checked: [], removed: [], applied: [], revealed: 0, said: [], requests: [] };
    owner.AppMageDialog = { request: async options => { seen.said.push(options.message); } };
    component.transients = { destroy() {}, open: async ({ props }) => { seen.dialogs.push(props); return { closed: Promise.resolve(answer ? { action: "confirm", payload: { path: answer } } : { action: "cancel" }) }; } };
    component.rpc = async (method, { path }) => { seen.checked.push(path); return { availableBytes: free }; };
    component.defaultPickerFolder = async () => "~";
    component.downloadsComponent = { downloads: [], active: () => [], removeDownload: id => seen.removed.push(id), apply: item => seen.applied.push(item), fail() {} };
    component._showDownloads = async () => true;
    component._revealDownloads = async () => { seen.revealed++; };
    component.bus.request = async (action, payload) => { seen.requests.push([action, payload]); return action === "evaluate_js" ? { ok: true, result: seen.type || "text/html" } : { ok: !seen.refuse, saved: !seen.refuse }; };
    await run({ component, seen, sent: () => posted.filter(message => /download/u.test(message.action)).map(({ action, downloadId, path, dir, uri, ask }) => JSON.parse(JSON.stringify({ action, downloadId, path, dir, uri, ask }))) });
  });
}

test("the held download goes to the file that was chosen, and the next dialog starts in that folder", () => browser(async ({ component, seen, sent }) => {
  await component._onDownloadStatus(HELD); await later();
  assert.equal(seen.dialogs[0].mode, "save-file");
  assert.deepEqual([seen.dialogs[0].suggestedName, seen.dialogs[0].path], ["report.pdf", "/home/u/Downloads"]);
  assert.deepEqual(seen.checked, ["/srv/work/mine.pdf"], "the free space of the chosen folder counts");
  assert.deepEqual(sent(), [{ action: "start_download", downloadId: "dl_1", path: "/srv/work/mine.pdf" }]);
  await component._onDownloadStatus({ ...HELD, id: "dl_2" });
  assert.equal(seen.dialogs[1].path, "/srv/work");
}, { answer: "/srv/work/mine.pdf" }));

test("Cancel saves nothing and leaves no entry in the list", () => browser(async ({ component, seen, sent }) => {
  await component._onDownloadStatus(HELD);
  assert.deepEqual(sent(), [{ action: "cancel_download", downloadId: "dl_1" }]);
  await component._onDownloadStatus({ id: "dl_1", state: "failed", reason: "cancelled" });
  assert.deepEqual([seen.removed, seen.revealed], [["dl_1"], 0]);
}));

test("a chosen place without room is not started", () => browser(async ({ component, sent }) => {
  await component._onDownloadStatus({ ...HELD, totalBytes: 5e9 }); await later();
  assert.deepEqual(sent().map(message => message.action), ["cancel_download"]);
}, { answer: "/mnt/stick/a.pdf", free: 10 }));

test("a window that closes with its file dialog open leaves no download waiting", () => browser(async ({ component, sent }) => {
  component.transients.open = async () => ({ closed: new Promise(() => {}) });
  component._onDownloadStatus(HELD); await later();
  component._beforeUnload();
  assert.deepEqual(sent(), [{ action: "cancel_download", downloadId: "dl_1" }]);
}));

test("an ordinary download asks nothing", () => browser(async ({ component, seen, sent }) => {
  await component._onDownloadStatus({ ...HELD, ask: false }); await later();
  assert.equal(seen.dialogs.length, 0);
  assert.deepEqual(sent(), [{ action: "start_download", downloadId: "dl_1", dir: "" }]);
}));

test("a page is saved with its pictures under its title, and shown in Downloads", () => browser(async ({ component, seen }) => {
  await component.saveAs.page({ id: "one", title: "Tea / Cake", url: "https://one.test/" });
  assert.equal(seen.dialogs[0].suggestedName, "Tea Cake.mhtml");
  assert.deepEqual(seen.requests.at(-1), ["save_page", { tabId: "one", path: "/home/u/Tea.mhtml" }]);
  assert.deepEqual([seen.applied[0].state, seen.applied[0].path, seen.revealed], ["completed", "/home/u/Tea.mhtml", 1]);
}, { answer: "/home/u/Tea.mhtml" }));

test("a page that could not be saved says so and is not listed", () => browser(async ({ component, seen }) => {
  seen.refuse = true;
  await component.saveAs.page({ id: "one", title: "Tea", url: "https://one.test/" });
  assert.deepEqual([seen.said.length, seen.applied], [1, []]);
}, { answer: "/readonly/Tea.mhtml" }));

test("a PDF is saved as the file it is", () => browser(async ({ component, seen, sent }) => {
  seen.type = "application/pdf";
  await component.saveAs.page({ id: "one", title: "Bill", url: "https://one.test/bill.pdf" });
  assert.deepEqual([seen.dialogs.length, sent()], [0, [{ action: "download_uri", uri: "https://one.test/bill.pdf", ask: true }]]);
}));

test("a page title becomes a safe file name", () => {
  assert.equal(pageFileName("../../etc/passwd", "https://a.test/"), "etc passwd.mhtml");
  assert.equal(pageFileName("", "https://a.test/x"), "a.test.mhtml");
  assert.equal(pageFileName("\u202Egnp.exe", ""), "gnp.exe.mhtml");
  assert.equal([...pageFileName("ü".repeat(300), "")].length, 86);
  for (const letter of ["த", "हि", "日", "😀", "👩‍👩‍👧"]) {
    const name = pageFileName(letter.repeat(90), "");
    assert.ok(Buffer.byteLength(name) <= 206, letter);
    assert.equal(name.replace(".mhtml", "").replaceAll(letter, ""), "", "whole characters only");
  }
});

test("the Assistant saves a page: same way, no dialog, under the person's home, and the file is looked at", () => browser(async ({ component, seen }) => {
  const tab = (await component.newBrowserTab({ url: "https://one.test/" })).result;
  const asked = [];
  component.rpc = async (method, params) => { asked.push([method, params.filePath]); return method === "FileManagerRpc.getUserDirectories" ? { home: "/home/u" } : { size: 512 }; };
  const saved = await component.savePageAsFile({ filePath: "~/Documents/Tea.mhtml" });
  assert.equal(saved.result.filePath, "/home/u/Documents/Tea.mhtml");
  assert.equal(saved.verification.passed, true);
  assert.deepEqual(asked.at(-1), ["FileManagerRpc.getFileMetadata", "/home/u/Documents/Tea.mhtml"]);
  assert.deepEqual(seen.requests.filter(([action]) => action === "save_page").map(([, request]) => [request.tabId, request.path]), [[tab.id, "/home/u/Documents/Tea.mhtml"]]);
  assert.deepEqual([seen.dialogs.length, seen.said.length, seen.applied.length], [0, 0, 1]);
  assert.ok(component.applicationContract.commands.has("browser.page.save"));
}));

test("what the Assistant can't save is an error, and nothing is listed", () => browser(async ({ component, seen }) => {
  const saves = () => seen.requests.filter(([action]) => action === "save_page").length;
  const refused = (code, filePath = "/home/u/Tea.mhtml") => assert.rejects(() => component.savePageAsFile({ filePath }), { code });
  await component.newBrowserTab({});
  await refused("NOT_A_PAGE");
  await component.newBrowserTab({ url: "https://one.test/" });
  for (const wrong of ["/home/u/.bashrc", "/home/u/Tea.pdf", "Tea.mhtml", "~/a/../Tea.mhtml", "/home/u/link/../Tea.html"]) await refused("INVALID_COMMAND_INPUT", wrong);
  seen.type = "application/pdf";
  await refused("NOT_A_PAGE");
  seen.type = "text/html";
  component.isIncognito = true;
  await refused("PRIVATE_TAB");
  component.isIncognito = false;
  assert.equal(saves(), 0);
  seen.refuse = true;
  await refused("SAVE_FAILED");
  const { request } = component.bus;
  component.bus.request = async (action, ...rest) => action === "save_page" ? { ok: false, error: { code: "BROWSER_TIMEOUT" } } : request(action, ...rest);
  await refused("STILL_SAVING");
  assert.equal(seen.applied.length, 0);
}));
