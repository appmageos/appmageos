import { test } from "node:test";
import assert from "node:assert/strict";
import { OsAppShellBase } from "../src/client/components/app-shell/OsAppShellBase.js";

function shell(readDocumentFile) {
  return Object.assign(Object.create(OsAppShellBase.prototype), {
    documentTabs: [], config: {}, readDocumentFile,
    _log: { error() {} }, t: value => value,
    alerts: 0, saves: 0,
    async _alert() { this.alerts++; },
    selectTab(id) { this.activeTabId = id; },
    scheduleSaveTabsState() { this.saves++; }
  });
}

test("non-interactive read failure rejects without dialog or tab side effects", async () => {
  const owner = shell(async () => { throw new Error("file disappeared after metadata read"); });
  await assert.rejects(owner.loadFile("/tmp/owned.txt", { interactive: false }), { code: "DOCUMENT_READ_FAILED" });
  assert.equal(owner.alerts, 0); assert.equal(owner.saves, 0); assert.equal(owner.documentTabs.length, 0);
});

test("human read failure preserves the existing alert", async () => {
  const owner = shell(async () => { throw new Error("read denied"); });
  await owner.loadFile("/tmp/owned.txt");
  assert.equal(owner.alerts, 1); assert.equal(owner.saves, 0); assert.equal(owner.documentTabs.length, 0);
});

test("invalid content fails but empty content is valid and reusable", async () => {
  const owner = shell(async () => undefined);
  await assert.rejects(owner.loadFile("/tmp/owned.txt", { interactive: false }), { code: "DOCUMENT_READ_FAILED" });
  assert.equal(owner.documentTabs.length, 0);
  owner.readDocumentFile = async () => "";
  const tab = await owner.loadFile("/tmp/owned.txt", { interactive: false });
  assert.equal(tab.content, ""); assert.equal(owner.saves, 1);
  assert.equal(await owner.loadFile("/tmp/owned.txt", { interactive: false }), tab);
  assert.equal(owner.saves, 1);
});

// showcase a6 (2026-12-10): Photos launched on a pictures folder showed "Could not read file: EISDIR" over the take
function folderShell(files, extensions = [".jpg", ".png"]) {
  const owner = shell(async (p) => { if (p === "/home/u/Pictures/Weekend") throw new Error("EISDIR: illegal operation on a directory, read"); return `data:${p}`; });
  owner.config = { supportedExtensions: extensions };
  owner.rpc = async (method, params) => {
    if (method === "FileManagerRpc.getFileMetadata") return { isDirectory: params.filePath === "/home/u/Pictures/Weekend" };
    if (method === "FileManagerRpc.listDirectory") return { files };
    throw new Error(`unexpected ${method}`);
  };
  return owner;
}

test("a folder opens the files in it the app reads, in name order, never an EISDIR alert", async () => {
  const owner = folderShell([
    { name: "b.jpg", path: "/home/u/Pictures/Weekend/b.jpg", isDir: false },
    { name: "notes.txt", path: "/home/u/Pictures/Weekend/notes.txt", isDir: false },
    { name: "a.png", path: "/home/u/Pictures/Weekend/a.png", isDir: false },
    { name: "sub", path: "/home/u/Pictures/Weekend/sub", isDir: true },
  ]);
  const first = await owner.loadFile("/home/u/Pictures/Weekend");
  assert.equal(owner.alerts, 0);
  assert.deepEqual(owner.documentTabs.map(t => t.title), ["a.png", "b.jpg"]);
  assert.equal(owner.activeTabId, first.id);
});

test("a folder with nothing the app reads says so clearly", async () => {
  const owner = folderShell([{ name: "notes.txt", path: "/home/u/Pictures/Weekend/notes.txt", isDir: false }]);
  let said = null; owner._alert = async (m) => { said = m; };
  await owner.loadFile("/home/u/Pictures/Weekend");
  assert.match(said, /no files this app can open: Weekend/);
  assert.equal(owner.documentTabs.length, 0);
});
