// B-DL-5..8: a download is never silent. Found 2026-12-17: a 2.25 GB download showed "0%" for its
// first 22 MB, gave no cause when it ended, and stayed "running" in the list after it was cut off.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { withBrowser, ElementFixture } from "./helpers/browser-component-fixture.js";
import { OsBrowserDownloadsDrawer } from "../src/client/components/OsBrowserDownloadsDrawer.js";
import { DownloadsPanel } from "../src/client/components/panels/DownloadsPanel.js";

const IMAGE = 2_250_061_288;
const t = (key, vars = {}) => key.replace(/\{(\w+)\}/gu, (_, name) => vars[name]);
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

function drawer(component, stored = []) {
  const saved = [];
  const list = new OsBrowserDownloadsDrawer({ bus: component.bus, profileStorage: {
    getItem: () => JSON.stringify(stored), setItem: (_key, value) => saved.push(JSON.parse(value)) } });
  list.renderDownloads = () => {};
  return { list, saved };
}

function panel() {
  const sent = [];
  const el = (tag, className = "", text = "") => { const node = new ElementFixture(tag); node.className = className; node.textContent = text; return node; };
  const container = el("div");
  const view = new DownloadsPanel({ container, el, t, interact: (action, payload) => sent.push([action, payload]),
    button: (className, label, run) => { const node = el("button", className, label); node.addEventListener("click", run); return node; } });
  const nodes = node => [node, ...node.children.flatMap(nodes)];
  return { view, sent, text: () => nodes(container).map(node => node.textContent).filter(Boolean), button: label => nodes(container).find(node => node.tagName === "BUTTON" && node.textContent === label) };
}

async function withDownloads(run, { availableBytes, rpc, dir = "" } = {}) {
  await withBrowser(async ({ component, owner, posted }) => {
    component._getBrowserSettings = () => ({ downloadsDir: dir });
    const { list } = drawer(component);
    const opened = [];
    component.downloadsComponent = list;
    component.toolbarComponent = { btnDownloads: Object.assign(new ElementFixture("button"), { style: { setProperty() {} } }) };
    component.t = t;
    component._openDownloadsPanel = () => opened.push(list.downloads[0].state);
    component.rpc = rpc || (async (method, params) => { assert.equal(method, "OsBrowserRpc.downloadSpace"); assert.equal(params.path, "/home/u/Downloads/os.img.xz"); return { availableBytes }; });
    const status = { id: "dl_1", state: "checking", filename: "os.img.xz", path: "/home/u/Downloads/os.img.xz", totalBytes: IMAGE, receivedBytes: 0, progress: 0 };
    list.apply(status);
    component._onDownloadStatus(status);
    await tick();
    await run({ component, list, opened, owner, actions: () => posted.filter(message => message.downloadId).map(message => message.action), sent: () => posted.filter(message => message.downloadId) });
  });
}

test("a download that fits starts after the space check, with the list open", () => withDownloads(({ opened, actions, component }) => {
  assert.deepEqual(actions(), ["start_download"]);
  assert.deepEqual(opened, ["checking"]);
  assert.ok(component.toolbarComponent.btnDownloads.classList.contains("is-downloading"));
}, { availableBytes: IMAGE * 2 }));

test("the folder in Settings is checked and sent when a download starts, whatever this window was told before", async () => {
  const checked = [];
  await withDownloads(({ sent }) => {
    assert.deepEqual(checked, ["/srv/files/os.img.xz"]);
    assert.deepEqual(sent().map(({ action, dir }) => [action, dir]), [["start_download", "/srv/files/"]]);
  }, { dir: "/srv/files/", rpc: async (_method, { path }) => { checked.push(path); return { availableBytes: 9e9 }; } });
});

test("a download that does not fit never starts and says what it needs", () => withDownloads(({ list, actions }) => {
  assert.deepEqual(actions(), ["cancel_download"]);
  list.apply({ id: "dl_1", state: "failed", failed: true, reason: "cancelled" }); // WebKit's answer to the cancel
  const { view, text } = panel();
  view.render({ downloads: list.downloads });
  assert.ok(text().some(line => /^Not enough space: this needs 2\.25\sGB and 1\sGB is free\.$/u.test(line)), text().join("|"));
}, { availableBytes: 1e9 }));

test("unknown free space does not leave the download waiting", () => withDownloads(({ actions }) => {
  assert.deepEqual(actions(), ["start_download"]);
}, { rpc: async () => { throw new Error("offline"); } }));

test("a failure opens the list again; a cancel and progress do not", () => withDownloads(async ({ component, list, opened }) => {
  const send = status => component._onDownloadStatus(list.apply({ id: "dl_1", ...status }));
  await send({ state: "downloading", receivedBytes: 5e6, progress: 0.002 });
  assert.equal(opened.length, 1);
  await send({ state: "failed", failed: true, reason: "network" });
  assert.equal(opened.length, 2);
  await component._onDownloadStatus({ id: "dl_2", state: "failed", reason: "cancelled" });
  assert.equal(opened.length, 2);
}, { availableBytes: IMAGE * 2 }));

test("the first megabytes of a large file are visible, and progress keeps the buttons", () => {
  const { view, sent, text, button } = panel();
  const item = { id: "a", filename: "os.img.xz", state: "downloading", totalBytes: IMAGE, receivedBytes: 5e6, progress: 5e6 / IMAGE };
  view.render({ downloads: [item] });
  assert.ok(text().some(line => /^5\sMB of 2\.25\sGB \(0%\)$/u.test(line)), text().join("|"));
  const cancel = button("Cancel");
  assert.equal(view.update({ downloads: [{ ...item, receivedBytes: 9e6 }] }), true);
  assert.ok(text().some(line => /^9\sMB of/u.test(line)));
  assert.equal(button("Cancel"), cancel, "the button under the pointer is not replaced");
  cancel.click();
  assert.deepEqual(sent, [["cancel-download", { id: "a" }]]);
  assert.equal(view.update({ downloads: [{ ...item, state: "completed" }] }), false, "a new state renders again");
});

test("progress is not stored on every tick, and a silent download is shown as waiting", () => withBrowser(({ component }) => {
  const { list, saved } = drawer(component);
  list.apply({ id: "a", state: "checking" });
  for (let i = 1; i < 50; i++) list.apply({ id: "a", state: "downloading", receivedBytes: i });
  list.apply({ id: "a", state: "completed", progress: 1 });
  assert.equal(saved.length, 3, "start, first data, end");
  list.apply({ id: "b", state: "downloading" });
  assert.equal(list.markStalled(Date.now() + 14_000), false);
  assert.equal(list.markStalled(Date.now() + 16_000), true);
  list.apply({ id: "b", state: "downloading" });
  assert.equal(list.downloads[0].stalled, false);
}));

test("a download cut off by closing the Browser is not shown as running", () => withBrowser(({ component }) => {
  const { list } = drawer(component, [{ id: "old", filename: "x", progress: 0.4 }, { id: "other", state: "downloading", progress: 0.1 }, { id: "done", progress: 1 }]);
  list.reconcile([{ id: "other", state: "downloading", progress: 0.6 }, { id: "unrelated", state: "downloading" }]);
  assert.deepEqual(list.downloads.map(item => [item.id, item.state ?? "done", item.reason, item.progress]),
    [["old", "failed", "interrupted", 0.4], ["other", "downloading", undefined, 0.6], ["done", "done", undefined, 1]]);
  list.clearAll();
  assert.deepEqual(list.downloads.map(item => item.id), ["other"]);
}));

// Live on 2026-12-17: the panel had ended without the Browser hearing of it, so a download that was
// refused updated a panel that was not there, and nothing showed.
test("a download whose list is gone opens it again, once", () => withDownloads(async ({ component, opened }) => {
  opened.length = 0;
  component.browserPanel = { kind: "downloads", handle: { update: async () => { component.browserPanel = null; return { success: false, stale: true }; } } };
  await Promise.all([component._onDownloadStatus({ id: "dl_2", state: "checking", path: "/home/u/Downloads/os.img.xz", totalBytes: IMAGE }),
    component._onDownloadStatus({ id: "dl_2", state: "failed", reason: "network" })]);
  assert.equal(opened.length, 1);
}, { availableBytes: IMAGE * 2 }));

test("a list that is already open does not block the next opening", () => withDownloads(async ({ component, opened }) => {
  opened.length = 0;
  component.browserPanel = { kind: "downloads", handle: { update: async () => ({ success: true }) } };
  await component._revealDownloads();
  assert.equal(opened.length, 0, "opening it again would close it");
  component.browserPanel = null;
  await component._revealDownloads();
  assert.equal(opened.length, 1);
}, { availableBytes: IMAGE * 2 }));

const shell = name => readFile(new URL(`../../../shell/src/${name}`, import.meta.url), "utf8");

test("the native side holds the destination and never waits forever for the answer", async () => {
  const source = await shell("browser_downloads.rs");
  assert.match(source, /connect_decide_destination\(move \|download, suggested\| \{ it\.decide\(download, suggested\); true \}\)/u);
  const decide = source.slice(source.indexOf("fn decide("), source.indexOf("fn save_to("));
  assert.match(decide, /entry\.held = true/u);
  assert.match(decide, /if asked \{[\s\S]*timeout_add_local_once\(DECISION_DEADLINE, move \|\| start\(&id, None\)\);\s*\} else \{\s*start\(&self\.id, None\);/u);
});

// Root cause of "download does nothing" (2026-12-17): response decisions were left to WebKitGTK,
// whose default ignores a type it cannot show unless the server sends Content-Disposition.
test("a response the page cannot show becomes a download before the navigation-only rules", async () => {
  const browser = await shell("browser.rs");
  const policy = browser.slice(browser.indexOf("content_wv.connect_decide_policy"));
  const response = policy.indexOf("browser_downloads::decide_response(decision)");
  assert.ok(response > 0 && response < policy.indexOf("PolicyDecisionType::NavigationAction"));
  assert.match(await shell("browser_downloads.rs"), /fn decide_response[\s\S]*?if download \{\s*decision\.download\(\);\s*\}\s*Some\(download\)/u);
});

// Live on 2026-12-17: the window was closed and opened again while a file was being saved. The file
// grew, but its states still went to the closed window, so the list stood still.
test("a download started in a closed window reports to the profile's open window", async () => {
  const browser = await shell("browser.rs");
  const wire = browser.slice(browser.indexOf("fn wire_download_manager("), browser.indexOf('"download:progress"'));
  assert.match(wire, /browser_downloads::watch_from\(chrome_wv, profile\.clone\(\)\)/u);
  assert.match(wire, /view\.root\(\)\.is_some\(\)\)\.or_else\(\|\| crate::browser_downloads::open_window\(/u);
});

// Live in Arabic on 2026-12-17: the Downloads list opened at x 1536 of a 1451 px wide screen.
test("the overlay gives Browser panels a physical origin, so they stay on screen in Arabic", async () => {
  const overlay = await readFile(new URL("../../desktop-shell/src/client/components/overlays/OsSystemOverlay.js", import.meta.url), "utf8");
  assert.match(overlay, /\.container-browser-panel \{\s*top: 0;\s*left: 0;\s*\}/u);
});
