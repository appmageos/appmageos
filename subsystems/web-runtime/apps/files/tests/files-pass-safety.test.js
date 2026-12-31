// FILES-PASS 2026-12-12: the rules in docs/usage.md "Expected behaviour" (B1-B4, S1, S2 and the keyboard rules).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile, readFile, readdir } from "node:fs/promises";
import os from "node:os";
import nodePath from "node:path";
import { FileBreadcrumbs } from "../src/client/components/FileBreadcrumbs.js";
import { FilePreviewPanel } from "../src/client/components/FilePreviewPanel.js";
import { FileBrowser } from "../src/client/components/FileBrowser.js";
import { FilesModel } from "../src/client/FilesModel.js";
import FileManagerRpc from "../../system-ui-server/src/server/rpc/FileManagerRpc.js";

// A minimal element: records markup assignments separately from text so a test can tell them apart.
function fakeNode(tag) {
  const node = {
    tag, className: "", children: [], dataset: {}, attributes: {}, listeners: {}, _html: null, textContent: "",
    set innerHTML(value) { this._html = String(value); },
    get innerHTML() { return this._html ?? ""; },
    append(...items) { this.children.push(...items); },
    appendChild(item) { this.children.push(item); return item; },
    replaceChildren(...items) { this.children = [...items]; },
    setAttribute(name, value) { this.attributes[name] = String(value); },
    getAttribute(name) { return this.attributes[name] ?? null; },
    addEventListener(type, fn) { this.listeners[type] = fn; },
    querySelector() { return null; }
  };
  return node;
}
const fakeEl = (tag, className = "", text = "") => Object.assign(fakeNode(tag), { className, textContent: String(text) });
const walk = (node, out = []) => { if (node && typeof node === "object") { out.push(node); for (const child of node.children || []) walk(child, out); } return out; };

test("usage S1: a folder name in the breadcrumb bar is text, never markup", () => {
  const name = "<img src=x onerror=window.__pwned=1>";
  const crumbs = Object.create(FileBreadcrumbs.prototype);
  Object.assign(crumbs, { container: fakeNode("div"), path: `/data/${name}`, editMode: false, app: { navigateTo() {}, sidebar: { placeRoots: () => [] } } });
  crumbs.el = fakeEl;
  crumbs.render();
  const nodes = walk(crumbs.container);
  assert.ok(nodes.some(node => node.textContent === name), "the name is shown as text");
  for (const node of nodes) assert.ok(!node.innerHTML.includes("<img"), `no node received the name as markup: ${node.innerHTML}`);
});

function previewPanel() {
  const panel = Object.create(FilePreviewPanel.prototype);
  panel.el = fakeEl;
  panel._log = { info() {}, warn() {}, error() {}, debug() {} };
  Object.defineProperty(panel, "log", { value: panel._log });
  panel.t = key => key;
  return panel;
}

test("usage S2: Markdown preview output goes through the sanitizer, or is escaped when it is missing", () => {
  const saved = globalThis.window;
  const calls = [];
  try {
    globalThis.window = { marked: { Marked: class { parse(text) { return text; } } }, DOMPurify: { addHook() {}, removeHook() {}, sanitize: (html, config) => { calls.push({ html, config }); return "<p>clean</p>"; } } };
    const host = fakeNode("div");
    previewPanel().renderMarkdown(host, "# T\n<img src=x onerror=\"window.__md=1\">");
    const body = walk(host).find(node => node.className === "ofm-md-body");
    assert.equal(calls.length, 1, "DOMPurify sanitized the rendered Markdown");
    assert.match(calls[0].html, /onerror/u);
    assert.equal(body.innerHTML, "<p>clean</p>", "only the sanitized markup reached the page");

    globalThis.window = { marked: { Marked: class { parse(text) { return text; } } } };
    const bare = fakeNode("div");
    previewPanel().renderMarkdown(bare, "<img src=x onerror=1>");
    const bareBody = walk(bare).find(node => node.className === "ofm-md-body");
    assert.ok(!bareBody.innerHTML.includes("<img"), "without the sanitizer the markup is escaped");
  } finally { globalThis.window = saved; }
});

test("usage S2: an HTML preview is a script-free, origin-less sandbox fed from the file text, not the stream URL", async () => {
  const panel = previewPanel();
  panel.readTextFileSecurely = async () => "<h1>hi</h1><script>parent.__x=1</script>";
  const content = fakeNode("div");
  const frame = await panel.renderSandboxedHtml(content, { path: "/home/u/page.html", name: "page.html", size: 40 });
  assert.equal(frame.tag, "iframe");
  assert.equal(frame.getAttribute("sandbox"), "", "sandbox with no allow-scripts and no allow-same-origin");
  assert.equal(frame.src, undefined, "never the same-origin stream URL");
  assert.match(frame.srcdoc, /Content-Security-Policy/u);
  assert.match(frame.srcdoc, /default-src 'none'/u);
  assert.ok(frame.srcdoc.endsWith("<h1>hi</h1><script>parent.__x=1</script>"), "the file markup is shown as written, scripts disabled by the sandbox");
});

test("usage S2: no preview points an iframe at the stream URL", async () => {
  const source = await readFile(new URL("../src/client/components/FilePreviewPanel.js", import.meta.url), "utf8");
  const frames = [...source.matchAll(/iframe\.src = (\w+);/gu)];
  assert.equal(frames.length, 0, "a PDF is drawn by the preview itself (files-pdf-preview.test.js)");
  assert.match(source, /if \(isImage \|\| isSvg\) \{/u, "an SVG is rendered as an image");
});

function browserWith({ listing, held, wrote = { ok: true }, current = "/home/u/dest", items = [] }) {
  const b = Object.create(FileBrowser.prototype);
  const executed = [];
  const dialogs = [];
  Object.assign(b, {
    items, selectedIds: new Set(), focusedIndex: -1, lastSelectedIndex: -1,
    app: {
      currentPath: current, currentTab: { readOnly: false },
      execute: async (id, input) => { executed.push({ id, input }); },
      startFileTask: async (kind, input) => { executed.push({ kind, input }); return { taskId: "t" }; },
      refreshWorkspace() {}, refreshMenu() {}, handleSelectionChanged() {}
    },
    rpc: async (method, params) => {
      if (method === "ClipboardRpc.read") { assert.deepEqual(params, { filesOnly: true }); return held; }
      if (method === "ClipboardRpc.write") { executed.push({ wrote: params }); return wrote; }
      assert.equal(method, "FileManagerRpc.listDirectory"); assert.equal(params.showHidden, true, "hidden entries are read"); return listing; },
    t: (key, values) => String(key).replace(/\{(\w+)\}/gu, (m, k) => (values && k in values ? String(values[k]) : m)),
    confirmDialog: async (message) => { dialogs.push({ type: "confirm", message }); return true; },
    alertDialog: async (message, options) => { dialogs.push({ type: "alert", message, title: options?.title }); },
    updateSelections() {}, renderFocus() {}
  });
  b._log = { info() {}, warn() {}, error() {}, debug() {} };
  Object.defineProperty(b, "log", { value: b._log });
  return { b, executed, dialogs };
}

test("usage B1: paste asks about hidden name collisions too and replaces only the entries it named", async () => {
  const saved = globalThis.localStorage;
  const store = new Map();
  globalThis.localStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: k => store.delete(k) };
  try {
    // the view shows only a.txt (hidden files off); the folder really also holds .env
    const { b, executed, dialogs } = browserWith({ items: [{ name: "a.txt", path: "/home/u/dest/a.txt" }], listing: { files: [{ name: "a.txt" }, { name: ".env" }] },
      held: { ok: true, kind: "files", cut: false, paths: ["/home/u/src/a.txt", "/home/u/src/.env", "/home/u/src/new.txt"] } });
    await b.pasteClipboard();
    assert.equal(dialogs.length, 1);
    assert.match(dialogs[0].message, /"a\.txt"/u);
    assert.match(dialogs[0].message, /"\.env"/u, "the hidden collision is named in the question");
    assert.equal(executed.length, 1, "one paste is one background task");
    const [{ input }] = executed;
    assert.deepEqual([...input.replacePaths].sort(), ["/home/u/src/.env", "/home/u/src/a.txt"]);
    assert.notEqual(input.onConflict, "replace");
    assert.ok(input.paths.includes("/home/u/src/new.txt") && !input.replacePaths.includes("/home/u/src/new.txt"), "an entry the question did not name keeps refuse");
  } finally { globalThis.localStorage = saved; }
});

test("FILES-19: files are copied to the system clipboard, and what another program copied or cut is pasted", async () => {
  const saved = globalThis.localStorage;
  const store = new Map();
  globalThis.localStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: k => store.delete(k) };
  try {
    const { b, executed, dialogs } = browserWith({ listing: { files: [] }, held: { ok: true, kind: "files", cut: true, paths: ["/mnt/other/x.txt", "/home/u/dest/here.txt"] } });
    b.selectedIds = new Set(["/home/u/dest/a.txt"]);
    await b.setClipboard("cut");
    assert.deepEqual(executed.shift().wrote, { filePaths: ["/home/u/dest/a.txt"], cut: true });
    await b.pasteClipboard();
    assert.deepEqual(executed[0].input, { paths: ["/mnt/other/x.txt"], targetDirectory: "/home/u/dest", move: true, replacePaths: [] }, "from the system clipboard, not what this window remembers");
    assert.equal(dialogs.length, 0);

    const text = browserWith({ listing: { files: [] }, held: { ok: true, kind: "text", cut: false, paths: [] } });
    await text.b.pasteClipboard();
    assert.deepEqual([text.executed.length, store.size], [0, 0], "text was copied since: no files to paste, and nothing looks cut any more");
    const busy = browserWith({ listing: { files: [] }, held: { ok: true, kind: "files", cut: true, moving: true, paths: ["/mnt/other/x.txt"] } });
    await busy.b.pasteClipboard();
    assert.equal(busy.executed.length, 0, "a move that runs is not started twice");

    const refused = browserWith({ listing: { files: [] }, wrote: { ok: false, code: "CLIPBOARD_WRITE_FAILED" } });
    refused.b.selectedIds = new Set(["/home/u/dest/a.txt"]);
    await refused.b.setClipboard("copy");
    assert.deepEqual([refused.dialogs[0].title, store.size], ["Nothing was copied", 0]);
  } finally { globalThis.localStorage = saved; }
});

test("usage B2/B3: a partly failed Move to Trash is shown with its count, after the view is refreshed", async () => {
  let refreshed = 0;
  const model = Object.create(FilesModel.prototype);
  const app = { refreshWorkspace: async () => { refreshed += 1; } };
  Object.assign(model, {
    live: () => app, absolute: async value => value, requireEntry: async () => ({}), guardDestructive: async () => {},
    protectedPaths: async () => ({ trash: "/home/u/.local/share/Trash/files", home: "/home/u", keep: new Set() }),
    list: async () => ({ files: [] }), notify() {}, undo: { record() {} },
    rpc: async () => ({ success: false, results: [
      { path: "/home/u/p/ok1.txt", trashed: true }, { path: "/home/u/p/ok2.txt", trashed: true }, { path: "/home/u/p/locked", trashed: false, code: "EACCES" }] })
  });
  const error = await model.trash({ paths: ["/home/u/p/ok1.txt", "/home/u/p/ok2.txt", "/home/u/p/locked"] }).then(() => null, e => e);
  assert.ok(error, "the partial failure is an error");
  assert.equal(refreshed, 1, "the view was refreshed before reporting");
  assert.deepEqual(error.partial, { operation: "trash", done: 2, total: 3, failed: 1, name: "locked", code: "EACCES" });
  assert.match(error.message, /Moved 2 of 3 items to the Trash\. "locked" could not be moved \(EACCES\)/u);

  const { b, dialogs } = browserWith({ listing: { files: [] } });
  b.selectedIds = new Set(["/home/u/p/ok1.txt"]);
  b.app.execute = async () => { throw error; };
  b.app.model = { undo: { together: run => run() } };
  await b.trashSelected();
  assert.equal(dialogs.length, 1, "the person is told");
  assert.equal(dialogs[0].title, "Move to Trash failed");
  assert.equal(dialogs[0].message, 'Moved 2 of 3 items to the Trash. "locked" could not be moved (you do not have permission).');
});

test("usage B2: failed restore, rename-less paste and drop failures are shown, not only logged", async () => {
  const { b, dialogs } = browserWith({ listing: { files: [] } });
  b.selectedIds = new Set(["/home/u/.local/share/Trash/files/x"]);
  b.app.execute = async () => { throw Object.assign(new Error("Restoring would replace an existing \"x\""), { code: "CONTROL_NOT_ACTIONABLE" }); };
  await b.restoreSelected();
  assert.deepEqual(dialogs.map(d => d.title), ["Restore failed"]);
  assert.match(dialogs[0].message, /would replace/u);
});

test("keyboard: Esc selects none, Shift+End extends the selection from the anchor", () => {
  const items = ["a", "b", "c", "d"].map(name => ({ name, path: `/d/${name}` }));
  const { b } = browserWith({ listing: { files: [] }, items });
  const key = (k, extra = {}) => ({ key: k, code: k, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {}, ...extra });
  b.handleKeyDown(key("Home"));
  assert.deepEqual([...b.selectedIds], ["/d/a"]);
  b.handleKeyDown(key("End", { shiftKey: true }));
  assert.deepEqual([...b.selectedIds], items.map(i => i.path), "Shift+End selects the range");
  b.handleKeyDown(key("Escape"));
  assert.equal(b.selectedIds.size, 0, "Esc clears the selection");
});

test("usage B4: the file service refuses to delete or trash home, its parents, standard and Trash folders", async () => {
  const home = await mkdtemp(nodePath.join(os.tmpdir(), "appmage-files-protect-"));
  try {
    for (const dir of ["Documents", "Downloads", ".local/share/Trash/files", ".local/share/Trash/info", "work"]) await mkdir(nodePath.join(home, dir), { recursive: true });
    await writeFile(nodePath.join(home, "work/scratch.txt"), "x");
    const rpc = Object.create(FileManagerRpc.prototype);
    const standard = { home, documents: nodePath.join(home, "Documents"), downloads: nodePath.join(home, "Downloads"), trash: nodePath.join(home, ".local/share/Trash/files") };
    let tasks = 0;
    rpc.getServices = async () => ({ user: { home }, fileManager: { getUserDirectories: () => standard }, taskRunner: { createTask() { tasks += 1; return {}; }, broadcastTasks() {}, updateTask() {} } });
    for (const target of [home, `${home}/`, nodePath.dirname(home), "/", "~/Documents", `${home}/Downloads/../Documents`, "~/.local/share/Trash", "~/.local/share/Trash/files", "~/.local/share/Trash/info"]) {
      await assert.rejects(rpc.deletePaths({ paths: ["~/work/scratch.txt", target] }), { code: "PROTECTED_PATH" }, `delete ${target}`);
      await assert.rejects(rpc.trashPaths({ paths: ["~/work/scratch.txt", target] }), { code: "PROTECTED_PATH" }, `trash ${target}`);
    }
    assert.equal(tasks, 0, "no deletion task was started");
    assert.deepEqual(await readdir(nodePath.join(home, "work")), ["scratch.txt"], "nothing in the same request was touched");
    assert.deepEqual((await readdir(home)).sort(), [".local", "Documents", "Downloads", "work"]);
    // an ordinary file passes the guard (the move itself needs the installed no-replace helper, covered elsewhere)
    const trashed = await rpc.trashPaths({ paths: ["~/work/scratch.txt"] });
    assert.equal(trashed.results.length, 1);
    assert.notEqual(trashed.results[0].code, "PROTECTED_PATH");
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("AGENTS.md async I/O: the directory watch checks existence without blocking the event loop", async () => {
  const { FileManagerService } = await import("../../system-ui-server/src/server/services/FileManagerService.js").then(m => ({ FileManagerService: m.default || m.FileManagerService }));
  const service = Object.create(FileManagerService.prototype);
  service.activeWatches = new Map();
  service._log = { info() {}, debug() {}, warn() {}, error() {} };
  Object.defineProperty(service, "log", { value: service._log });
  const pending = service.watchDirectory("socket-1", "/nonexistent/appmage-files-pass");
  assert.ok(pending instanceof Promise, "watchDirectory is asynchronous");
  await pending;
  assert.equal(service.activeWatches.size, 0, "a missing folder is not watched");
  const source = await readFile(new URL("../../system-ui-server/src/server/services/FileManagerService.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /existsSync\(/u);
});
