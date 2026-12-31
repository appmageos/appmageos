// FILES-10: a drop goes to the folder or place under the pointer; on the same disk it moves, to another disk it copies.
import test from "node:test";
import assert from "node:assert/strict";
import { acceptDrops, diskOf, dropMode, toUriList } from "../src/client/filesDrop.js";
import { FileBrowser } from "../src/client/components/FileBrowser.js";

const STICK = "/run/media/appmage/1000/HOLIDAY";

test("the same disk moves, another disk copies, and Ctrl and Shift decide", () => {
  const mounts = ["/home/a/Cloud/Drive"];
  assert.equal(diskOf(`${STICK}/x/y`), STICK);
  assert.equal(diskOf("/home/a/x"), "");
  assert.equal(diskOf("/home/a/Cloud/Drive/x", mounts), "/home/a/Cloud/Drive");
  assert.equal(diskOf("/home/a/Cloud/Drivers/x", mounts), "");
  const mode = (sources, target, keys) => dropMode({ sources, target, mounts, ...keys });
  assert.equal(mode(["/home/a/x"], "/home/a/Documents"), "move");
  assert.equal(mode([`${STICK}/x`], `${STICK}/y`), "move");
  assert.equal(mode([`${STICK}/x`], "/home/a"), "copy");
  assert.equal(mode(["/home/a/x"], STICK), "copy");
  assert.equal(mode(["/home/a/x"], "/home/a/Cloud/Drive"), "copy");
  assert.equal(mode(["/home/a/x", `${STICK}/x`], "/home/a/Documents"), "copy");
  assert.equal(mode([`${STICK}/x`], "/home/a", { shiftKey: true }), "move");
  assert.equal(mode(["/home/a/x"], "/home/a/Documents", { ctrlKey: true }), "copy");
});

function window_({ existing = [], replace = true, readOnly = false } = {}) {
  const tasks = [], trashed = [], asked = [], failures = [];
  const browser = Object.create(FileBrowser.prototype);
  Object.defineProperty(browser, "log", { value: { error() {}, warn() {} } });
  Object.assign(browser, {
    t: (key) => key, rpc: async (_method, params) => { asked.push(params.directoryPath); return { files: existing.map(name => ({ name })) }; },
    confirmDialog: async () => replace, reportFailure: async (title) => { failures.push(title); },
    app: { model: { undo: { together: run => run() } }, currentPath: "/home/a", currentTab: { readOnly }, sidebar: { cloudDrives: [], trashPath: "/home/a/.local/share/Trash/files" },
      startFileTask: async (kind, input) => { tasks.push(input); return { taskId: "t" }; }, execute: async (id, input) => { trashed.push([id, input.paths]); } },
  });
  return { browser, tasks, trashed, asked, failures };
}
const dropOf = (data, keys = {}) => ({ preventDefault() {}, stopPropagation() {}, dataTransfer: { getData: (type) => data[type] ?? "" }, ...keys });
/** Our own drag, as WebKit hands it to the page: no file:// address, but our own list. */
const drop = (paths, keys) => dropOf({ "text/uri-list": "", "application/x-appmage-file-list": JSON.stringify(paths) }, keys);

test("names with a percent sign, a space or other letters survive a drag, also from a source that gives addresses", async () => {
  const paths = ["/home/b/100%.txt", "/home/b/%41 b#?.txt", "/home/b/படம்.png"];
  for (const event of [drop(paths), dropOf({ "text/uri-list": toUriList(paths) }), dropOf({ "text/uri-list": `https://example.com\n${toUriList(paths)}` })]) {
    const { browser, tasks } = window_();
    await browser.handleDrop(event, "/home/a/Documents");
    assert.deepEqual(tasks[0]?.paths, paths);
  }
});

test("a drop on a folder or a place goes into it, and its own contents are checked for a taken name", async () => {
  const { browser, tasks, asked } = window_({ existing: ["x"] });
  await browser.handleDrop(drop(["/home/a/x"]), "/home/a/Documents");
  assert.deepEqual(asked, ["/home/a/Documents"]);
  assert.deepEqual(tasks, [{ paths: ["/home/a/x"], targetDirectory: "/home/a/Documents", move: true, replacePaths: ["/home/a/x"] }]);
});

test("from a stick to the open folder is a copy; the stick keeps its files", async () => {
  const { browser, tasks } = window_();
  await browser.handleDrop(drop([`${STICK}/x`]));
  assert.equal(tasks[0].move, false);
  assert.equal(tasks[0].targetDirectory, "/home/a");
});

test("a refused question, a folder on itself, the folder it is in, and a read-only folder change nothing", async () => {
  const cases = [
    [{ existing: ["x"], replace: false }, ["/home/b/x"], undefined],
    [{}, ["/home/a/Documents"], "/home/a/Documents"],
    [{}, ["/home/a/x"], "/home/a"],
    [{ readOnly: true }, ["/home/b/x"], undefined],
  ];
  for (const [state, paths, target] of cases) {
    const { browser, tasks } = window_(state);
    await browser.handleDrop(drop(paths), target);
    assert.deepEqual(tasks, []);
  }
  const { browser, tasks } = window_({ existing: ["x"] });
  await browser.handleDrop(drop(["/home/a/x"], { ctrlKey: true }));
  assert.deepEqual(tasks, [{ paths: ["/home/a/x"], targetDirectory: "/home/a", move: false, replacePaths: [] }], "Ctrl in the same folder makes a copy beside it, with no question");
});

test("a drop on the Trash trashes, so it can be restored", async () => {
  const { browser, tasks, trashed } = window_();
  await browser.handleDrop(drop(["/home/a/x"]), browser.app.sidebar.trashPath);
  assert.deepEqual(tasks, []);
  assert.deepEqual(trashed, [["files.entry.trash", ["/home/a/x"]]]);
});

test("the pointer shows what will happen, and the folder under it is marked", () => {
  let age = 0;
  globalThis.localStorage = { getItem: () => JSON.stringify({ paths: [`${STICK}/x`, "/home/a/Documents"], timestamp: Date.now() - age }), setItem() {}, removeItem() {} };
  const { browser } = window_();
  const handlers = {}, classes = new Set();
  const element = { addEventListener: (name, run) => { handlers[name] = run; }, classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c) } };
  const over = () => ({ defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, dataTransfer: { types: ["text/uri-list"], dropEffect: "none" } });
  acceptDrops(element, "/home/a/Music", () => browser);
  const event = over();
  handlers.dragover(event);
  assert.equal(event.dataTransfer.dropEffect, "copy");
  assert.ok(classes.has("ofm-drop-target"));
  handlers.dragleave();
  assert.equal(classes.size, 0);
  acceptDrops(element, "/home/a/Documents", () => browser);
  const itself = over();
  handlers.dragover(itself);
  assert.equal(itself.defaultPrevented, false, "a folder cannot be dropped on itself");
  age = 60_000;
  const later = over();
  handlers.dragover(later);
  assert.equal(later.defaultPrevented, true, "the note of an older drag says nothing about this one");
});
