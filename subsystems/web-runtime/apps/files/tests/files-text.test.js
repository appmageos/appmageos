// FILES-17, FILES-18: whole sentences that can be translated, sizes of any disk, and names in the order a person expects.
import test from "node:test";
import assert from "node:assert/strict";
import { compareNames, formatBytes } from "../src/client/filesText.js";
import { FileBrowser } from "../src/client/components/FileBrowser.js";

test("a size always has a unit", () => {
  const shown = [0, undefined, 0.5, 500, 1536, 1024 ** 3, 2 * 1024 ** 4, 3 * 1024 ** 5, 5000 * 1024 ** 5, 1024 ** 3 - 1].map(formatBytes);
  assert.deepEqual(shown, ["0 B", "0 B", "0.5 B", "500 B", "1.5 KB", "1 GB", "2 TB", "3 PB", "5000 PB", "1 GB"]);
});

test("folders first, numbers by value, and equal sizes by name", () => {
  assert.deepEqual(["file10", "File2", "file1", "élan", "zoo", "eye"].sort(compareNames), ["élan", "eye", "file1", "File2", "file10", "zoo"]);
  const browser = Object.create(FileBrowser.prototype);
  Object.assign(browser, { sortBy: "size", sortOrder: "asc", items: [{ name: "b10", size: 1 }, { name: "b2", size: 1 }, { name: "a", size: 9 }, { name: "z", isDir: true }] });
  browser.sortItems();
  assert.deepEqual(browser.items.map(item => item.name), ["z", "b2", "b10", "a"]);
  Object.assign(browser, { sortBy: "name", sortOrder: "desc" });
  browser.sortItems();
  assert.deepEqual(browser.items.map(item => item.name), ["z", "b10", "b2", "a"]);
});

test("the question before a permanent deletion is one sentence, with the names", async () => {
  const asked = [];
  const browser = Object.create(FileBrowser.prototype);
  Object.assign(browser, { t: (key, values) => [key, values], destructiveDialog: async (text) => { asked.push(text); return false; }, selectedIds: new Set(["/home/a/x.txt"]) });
  await browser.deleteSelected();
  browser.selectedIds.add("/home/a/y");
  await browser.deleteSelected();
  assert.deepEqual(asked, [['Permanently delete "{name}"? This cannot be undone.', { name: "x.txt" }], ["Permanently delete {count} items: {names}? This cannot be undone.", { count: 2, names: '"x.txt", "y"' }]]);
});

test("only what the question named is deleted, also when the choice changes while it is open", async () => {
  const browser = Object.create(FileBrowser.prototype), deleted = [];
  Object.assign(browser, { t: key => key, selectedIds: new Set(["/home/a/x"]), app: { startFileTask: async (_kind, input) => { deleted.push(...input.paths); } },
    destructiveDialog: async () => { browser.selectedIds.add("/home/a/other"); return true; } });
  await browser.deleteSelected();
  assert.deepEqual([deleted, [...browser.selectedIds]], [["/home/a/x"], ["/home/a/other"]]);
});
