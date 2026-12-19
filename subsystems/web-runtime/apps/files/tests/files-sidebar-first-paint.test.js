// The Files sidebar draws its places at once and fills in the real folder paths,
// cloud drives and removable media as their calls answer. It used to wait for all three (the
// disk inventory is the slow one) before the window could paint.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { FileSidebar } from "../src/client/components/FileSidebar.js";

function sidebar(answers) {
  const s = Object.create(FileSidebar.prototype);
  const renders = [];
  Object.assign(s, {
    app: { navigateTo() {} }, activePath: "", cloudDrives: [], removableMedia: [],
    el: () => ({ replaceChildren() {}, appendChild() {}, querySelectorAll: () => [] }),
    render() { renders.push(this.shortcuts.map(p => p.path)); },
    updateActiveItems() {},
    rpc: (method) => answers[method] ?? new Promise(() => {}),
  });
  Object.defineProperty(s, "log", { value: { warn() {}, info() {}, debug() {} } });
  return { s, renders };
}

test("the sidebar is ready with its places while the drive calls are still out", async () => {
  const base = Object.getPrototypeOf(FileSidebar.prototype);
  const original = base.initialize;
  base.initialize = async () => {};
  try {
    const { s, renders } = sidebar({});
    const ready = await Promise.race([s.initialize().then(() => "ready"), new Promise(r => setTimeout(() => r("waiting"), 200))]);
    assert.equal(ready, "ready", "initialize does not wait for getUserDirectories, listDrives or inventory");
    assert.equal(renders.length, 1);
    assert.deepEqual(renders[0].slice(0, 2), ["~", "~/Desktop"]);
  } finally {
    base.initialize = original;
  }
});

test("the real folder paths and drives fill in when they answer", async () => {
  const base = Object.getPrototypeOf(FileSidebar.prototype);
  const original = base.initialize;
  base.initialize = async () => {};
  try {
    const { s, renders } = sidebar({
      "FileManagerRpc.getUserDirectories": Promise.resolve({ home: "/home/u", documents: "/home/u/Docs" }),
      "StorageRpc.listDrives": Promise.resolve([{ enabled: true, label: "Box", mountPath: "/home/u/Box" }]),
      "DiskRpc.inventory": Promise.resolve({ devices: [] }),
    });
    await s.initialize();
    await s.loaded;
    assert.equal(renders.at(-1)[0], "/home/u");
    assert.equal(renders.at(-1)[2], "/home/u/Docs");
    assert.equal(s.cloudDrives.length, 1);
  } finally {
    base.initialize = original;
  }
});

test("the start-folder check runs while the parts mount, settled before the first listing", async () => {
  const source = await readFile(new URL("../src/client/components/OsFileManagerApp.js", import.meta.url), "utf8");
  const init = source.slice(source.indexOf("  async initialize() {"));
  const check = init.indexOf("FileManagerRpc.listDirectory");
  const mount = init.indexOf("await Promise.all([");
  const settle = init.indexOf("await settleStartPath()");
  const firstListing = init.indexOf("await this.updateWorkspace()");
  assert.ok(check > 0 && mount > check, "the check starts before the mount");
  assert.doesNotMatch(init.slice(check - 30, check), /await this\.rpc\($/u, "the mount does not wait for it");
  assert.ok(settle > mount && settle < firstListing, "the fallback lands before the first listing");
});

import { FileBrowser } from "../src/client/components/FileBrowser.js";

function browser(rpc) {
  const b = Object.create(FileBrowser.prototype);
  let renders = 0;
  Object.assign(b, { items: [], selectedIds: new Set(), app: {}, rpc, render() { renders += 1; } });
  Object.defineProperty(b, "log", { value: { warn() {}, info() {}, debug() {} } });
  return { b, renders: () => renders };
}

test("a folder listing draws at once, before the sync state answers", () => {
  const { b, renders } = browser(() => new Promise(() => {}));
  b.setItems([{ path: "/home/u/a.txt", name: "a.txt" }]);
  assert.equal(renders(), 1, "drawn without waiting for listSyncPolicies/listAccounts");
});

test("sync badges redraw the folder only when the sync state changed", async () => {
  const answers = { "StorageRpc.listSyncPolicies": [], "StorageRpc.listAccounts": [] };
  const { b, renders } = browser(async (method) => answers[method]);
  assert.equal(await b.loadSyncState(), false, "nothing to badge: no redraw");
  answers["StorageRpc.listAccounts"] = [{ id: "box" }];
  assert.equal(await b.loadSyncState(), true, "an account appeared: redraw");
  b.setItems([]);
  await new Promise(r => setTimeout(r, 10));
  assert.equal(renders(), 1, "unchanged state: the listing is drawn once");
});

test("the browser does not hold the Files mount for the sync state", async () => {
  const source = await readFile(new URL("../src/client/components/FileBrowser.js", import.meta.url), "utf8");
  const init = source.slice(source.indexOf("  async initialize() {"), source.indexOf("  setItems("));
  assert.doesNotMatch(init, /await this\.loadSyncState\(\)/u);
});
