import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import FileManagerRpc from "../../system-ui-server/src/server/rpc/FileManagerRpc.js";
import TaskRunnerService from "../../system-ui-server/src/server/services/TaskRunnerService.js";
import { OsFileManagerApp } from "../src/client/components/OsFileManagerApp.js";
import { FilesModel, canonicalPath, safeName } from "../src/client/FilesModel.js";
import { filesContract } from "./helpers/files-component-fixture.js";
import { readFilesConfig } from "../src/client/filesConfig.js";

// host tests run the repository copy of the atomic publication helper
process.env.APPMAGE_TEST_ENV = "1";
process.env.APPMAGE_TEST_FILE_ENTRY_HELPER = fileURLToPath(new URL("../../../../../mkosi.extra/usr/lib/appmage/appmage-file-entry.py", import.meta.url));
const read = name => fs.readFileSync(fileURLToPath(new URL(name, new URL("../src/client/components/", import.meta.url))), "utf8");
globalThis.localStorage ??= (() => { const map = new Map(); return { getItem: key => (map.has(key) ? map.get(key) : null), setItem: (key, value) => map.set(key, String(value)), removeItem: key => map.delete(key) }; })();

/** A real FileManagerRpc over a real temporary home directory, with the background task runner replaced by delayed real fs work. */
async function build() {
  const home = await mkdtemp(path.join(os.tmpdir(), "appmage-files-contract-"));
  const documents = path.join(home, "Documents");
  await mkdir(documents, { recursive: true });
  const rpc = Object.create(FileManagerRpc.prototype);
  rpc.appServer = { getService: async () => ({ refreshDriveForPath: async () => {} }) };
  const user = { home, username: "tester" };
  const tasks = [];
  const records = new Map();   // the live task records TaskRunnerRpc.listTasks reports, shared with the code that mutates them
  const taskRunner = {
    transferCompletion: () => null,
    createTask: (type, message, metadata = {}) => { const record = { id: `rpc-task-${records.size + 1}`, type, message, status: "running", metadata: { ...metadata } }; records.set(record.id, record); return record; }, broadcastTasks() {}, updateTask() {}, settleFileTask: TaskRunnerService.prototype.settleFileTask,
    transferCompletions: new Map(),
    // the archive code path runs for real; this environment's tar stands in for bsdtar (same flags used here)
    processService: { shellQuote: value => `'${String(value).replace(/'/g, "'\\''")}'`, buildUserCommand: command => ({ command: command.replace(/^bsdtar /u, "tar "), env: process.env }) },
    async runCopyOrMoveTask(sources, destination, isMove) {
      const record = { id: `copy-task-${records.size + 1}`, type: isMove ? "move" : "copy", status: "running", metadata: {} };
      records.set(record.id, record);
      const work = (async () => {
        await new Promise(resolve => setTimeout(resolve, 30));
        const results = [];
        for (const source of sources) {
          let target = path.join(destination, path.basename(source));
          if (!isMove && path.resolve(source) === path.resolve(target)) {   // the real runner auto-names a same-folder copy
            const ext = path.extname(source);
            target = path.join(destination, `${path.basename(source, ext)} (Copy)${ext}`);
          }
          if (isMove) await rename(source, target); else await cp(source, target, { recursive: true });
          results.push({ source: path.basename(source), target: path.basename(target), state: isMove ? "moved" : "copied", code: null });
        }
        record.metadata = { results };
        record.status = "completed";
      })();
      tasks.push(work);
      return { taskId: record.id };
    }
  };
  rpc.archiveTool = "tar";   // this environment has GNU tar, which accepts the same flags the real bsdtar call uses
  rpc.getServices = async () => ({ user, taskRunner, fileManager: { findArchiveSegment: () => null, getUserDirectories: u => ({ home: u.home, documents: path.join(u.home, "Documents"), downloads: path.join(u.home, "Downloads"), trash: path.join(u.home, ".local/share/Trash/files") }) } });
  const calls = [];
  const app = Object.create(OsFileManagerApp.prototype);
  const browser = { items: [], selectedIds: new Set(), sortBy: "name", sortOrder: "asc", viewMode: "icon", setViewMode(mode) { this.viewMode = mode; }, setItems(items) { this.items = items; }, restoreSelection() {}, renderError() {}, render() {}, updateSelections() {} };
  Object.assign(app, {
    destroyed: false, _tabs: [{ id: "tab-1", path: home, history: [home], historyIndex: 0, selectedItems: [] }], activeTabId: "tab-1", _workspaceLoadId: 0,
    workspaceLoadState: { tabId: null, directoryPath: null, loadId: 0, phase: "not-ready", entryCount: null }, browser, sidebar: { setActivePath() {} }, breadcrumbs: { setPath() {} }, statusBar: { setStats() {} },
    backBtn: { disabled: false }, forwardBtn: { disabled: false }, searchInput: { value: "" }, showHidden: false, viewMode: "icon", previewExpanded: true, sidebarExpanded: true, previewWide: false, activeRightTab: "preview",
    previewPane: { hidden: false }, sidebarPane: { hidden: false }, terminalPanel: null, log: { warn() {}, error() {} }, t: x => x,
    handleSelectionChanged(items) { this.selectedItems = items; }, updateTabs() {}, refreshMenu() {}, saveLayoutConfig() {}, updateToolbarButtons() {}, handleSearchInput() {}, updatePreviewAndProperties() {},
    rpc: async (method, params) => { calls.push([method, params]); if (method === "TaskRunnerRpc.listTasks") return [...records.values()].map(record => ({ ...record })); const name = method.replace("FileManagerRpc.", ""); if (typeof rpc[name] !== "function") throw new Error(`unexpected RPC ${method}`); return rpc[name](params); }
  });
  app.changeViewMode = mode => { app.viewMode = mode; browser.setViewMode(mode); };
  app.toggleHiddenFiles = function () { this.showHidden = !this.showHidden; this.refreshWorkspace(); };
  app.togglePreviewPanel = function () { this.previewExpanded = !this.previewExpanded; this.previewPane.hidden = !this.previewExpanded; };
  app.toggleSidebar = function () { this.sidebarExpanded = !this.sidebarExpanded; this.sidebarPane.hidden = !this.sidebarExpanded; };
  app.toggleWidePreview = function () { this.previewWide = !this.previewWide; };
  app.setRightTab = function (tab) { this.activeRightTab = tab; };
  app.selectTab = function (id) { this.activeTabId = id; };
  app.onTabClosed = function (id) { this._tabs = this._tabs.filter(tab => tab.id !== id); if (this.activeTabId === id) this.activeTabId = this._tabs[0].id; };
  app.newTab = function (start) { const tab = { id: `tab-${this._tabs.length + 1}`, path: start, history: [start], historyIndex: 0, selectedItems: [] }; this._tabs.push(tab); this.activeTabId = tab.id; this.updateWorkspace(); };
  const domain = new FilesModel({ app, isLive: () => app.liveFlag !== false });
  domain.pollMs = 600; domain.transferWaitMs = 20_000; // a busy disk may take seconds; a test that waits in vain sets less
  const commands = filesContract(domain);
  app.model = domain; app.applicationContract = commands;
  await app.updateWorkspace();
  const file = async (name, content = "data", dir = documents) => { const target = path.join(dir, name); await writeFile(target, content); return target; };
  return { home, documents, app, commands, domain, calls, file, tasks, records, cleanup: () => rm(home, { recursive: true, force: true }), run: (id, input = {}) => commands.execute(id, input) };
}
const code = expected => error => error.code === expected;
const anyCode = (...expected) => error => expected.includes(error.code);
const names = async dir => (await readdir(dir)).sort();

test("contract describes strict bounded core/search commands and states; Open With and mount gaps remain explicit", async () => {
  const fixture = await build();
  try {
    const description = fixture.commands.describe();
    assert.deepEqual(description.commands.map(item => item.id).sort(), ["files.archive.compress", "files.archive.extract", "files.disk.eject", "files.disk.open", "files.entry.create", "files.entry.delete", "files.entry.print", "files.entry.read", "files.entry.rename", "files.entry.restore", "files.entry.transfer", "files.entry.trash",
      "files.hidden.set", "files.history.go", "files.navigate", "files.panels.set", "files.refresh", "files.search.cancel", "files.search.clear", "files.search.inspect", "files.search.start", "files.selection.set", "files.sort.set", "files.tab.close", "files.tab.new", "files.tab.select", "files.task.cancel", "files.terminal.set-open", "files.tree.set-open", "files.view.set"]);
    assert.deepEqual(description.states.map(item => item.id).sort(), ["files.entries", "files.search.results", "files.search.state", "files.state"]);
    for (const item of [...description.commands, ...description.states]) { assert.equal(item.inputSchema.additionalProperties, false, item.id); assert.ok(item.description.length > 20, item.id); }
    assert.ok(!description.commands.some(item => /open-with|mount|empty-trash|association/u.test(item.id)));
    assert.match(description.commands.find(item => item.id === "files.entry.delete").description, /DESTRUCTIVE/u);
  } finally { await fixture.cleanup(); }
});

test("what is read-only is asked of the places a command names, not of the folder the tab shows", async () => {
  const fixture = await build();
  const locked = path.join(fixture.home, "Locked"), other = path.join(fixture.home, "Other");
  try {
    await withArchiveListing(fixture);
    await mkdir(locked); await mkdir(other);
    const inside = await fixture.file("inside.txt", "inside", locked), [a, b, c] = await Promise.all(["a.txt", "b.txt", "c.txt"].map(name => fixture.file(name, name)));
    await chmod(locked, 0o555);
    await fixture.run("files.navigate", { path: locked });
    fixture.app.currentTab.readOnly = true; // as the window's own buttons ask it; navigating does not set it today
    assert.equal(fixture.commands.describe().commands.filter(item => item.enabled === false && /^files\.(entry|archive)\./u.test(item.id)).length, 0, "the open folder switches no command off");

    // the open folder is read-only, the places named are not
    await fixture.run("files.entry.create", { kind: "file", name: "new.txt", parentPath: fixture.documents });
    await fixture.run("files.entry.rename", { path: a, newName: "renamed.txt" });
    await fixture.run("files.entry.transfer", { paths: [b], targetDirectory: other, move: true });
    await fixture.run("files.entry.transfer", { paths: [inside], targetDirectory: other });
    await fixture.run("files.archive.compress", { paths: [inside], archiveName: "in.tar.gz", format: "tar.gz", targetDirectory: other });
    await fixture.run("files.archive.extract", { archivePath: path.join(other, "in.tar.gz"), targetDirectory: fixture.documents });
    await fixture.run("files.entry.delete", { paths: [c] });
    assert.deepEqual(await names(fixture.documents), ["inside.txt", "new.txt", "renamed.txt"]);
    assert.deepEqual(await names(other), ["b.txt", "in.tar.gz", "inside.txt"]);

    // the other way round: a writable folder is open, a place named is read-only. Refused as a whole, before anything is started
    await fixture.run("files.navigate", { path: fixture.documents });
    const free = path.join(fixture.documents, "new.txt"), before = fixture.calls.length;
    for (const [id, input] of [
      ["files.entry.create", { kind: "folder", name: "x", parentPath: locked }],
      ["files.entry.rename", { path: inside, newName: "y.txt" }],
      ["files.entry.transfer", { paths: [free], targetDirectory: locked }],
      ["files.entry.transfer", { paths: [free, inside], targetDirectory: other, move: true, onConflict: "replace" }],
      ["files.archive.compress", { paths: [inside], archiveName: "z.zip", format: "zip" }],
      ["files.archive.extract", { archivePath: path.join(other, "in.tar.gz"), targetDirectory: locked }],
      ["files.entry.trash", { paths: [free, inside] }],
      ["files.entry.delete", { paths: [free, inside] }]
    ]) await assert.rejects(fixture.run(id, input), error => error.reason === "EROFS" && error.message.includes(locked), id);
    assert.deepEqual(fixture.calls.slice(before).map(([method]) => method).filter(method => !/\.(listDirectory|getUserDirectories|getFileDigest)$/u.test(method)), [], "only looked, never started");
    assert.deepEqual(await names(locked), ["inside.txt"]);
    assert.ok((await names(fixture.documents)).includes("new.txt"));
  } finally { await chmod(locked, 0o755).catch(() => {}); await fixture.cleanup(); }
});

test("path and name validation rejects traversal, control characters and separators at the domain boundary", () => {
  for (const bad of ["relative/a", "/a/../b", "/a/./b", "/a//b", "/a\u0000b", `/${"d".repeat(4100)}`]) assert.throws(() => canonicalPath(bad), code("INVALID_COMMAND_INPUT"), bad.slice(0, 20));
  assert.equal(canonicalPath("/home/u/"), "/home/u");
  assert.equal(canonicalPath("~/Documents", { allowTilde: true }), "~/Documents");
  assert.throws(() => canonicalPath("~/../etc", { allowTilde: true }), code("INVALID_COMMAND_INPUT"));
  for (const bad of ["", ".", "..", "a/b", "line\nbreak", "x".repeat(256)]) assert.throws(() => safeName(bad), code("INVALID_COMMAND_INPUT"));
  assert.equal(safeName("équipe.txt"), "équipe.txt");
});

test("navigation, history and refresh are verified against the completed listing of the same tab", async () => {
  const fixture = await build();
  try {
    await fixture.file("note.txt");
    const navigated = await fixture.run("files.navigate", { path: fixture.documents });
    assert.deepEqual([navigated.verification.passed, navigated.result.entryCount], [true, 1]);
    assert.equal(fixture.commands.read("files.state", {}).value.path, fixture.documents);
    await assert.rejects(fixture.run("files.navigate", { path: "../etc" }), code("INVALID_COMMAND_INPUT"));
    await assert.rejects(fixture.run("files.navigate", { path: path.join(fixture.home, "missing") }), code("TARGET_NOT_FOUND"));
    fixture.app.currentPath = fixture.documents;
    await fixture.run("files.history.go", { direction: "up" });
    assert.equal(fixture.app.currentPath, fixture.home);
    const refreshed = await fixture.run("files.refresh");
    assert.equal(refreshed.verification.passed, true);
    await assert.rejects(fixture.run("files.history.go", { direction: "sideways" }), code("INVALID_COMMAND_INPUT"));
  } finally { await fixture.cleanup(); }
});

test("view, sort, hidden files and panels change real state and are checked independently", async () => {
  const fixture = await build();
  try {
    await fixture.file(".secret"); await fixture.file("shown.txt");
    await fixture.app.updateWorkspace();
    await fixture.run("files.navigate", { path: fixture.documents });
    assert.equal(fixture.app.workspaceLoadState.entryCount, 1, "hidden files are not listed");
    assert.equal((await fixture.run("files.hidden.set", { show: true })).verification.passed, true);
    assert.equal(fixture.app.workspaceLoadState.entryCount, 2);
    assert.equal((await fixture.run("files.hidden.set", { show: false })).verification.passed, true);
    assert.equal((await fixture.run("files.view.set", { mode: "tree" })).verification.passed, true);
    await assert.rejects(fixture.run("files.view.set", { mode: "cover" }), code("INVALID_COMMAND_INPUT"));
    assert.equal((await fixture.run("files.sort.set", { by: "size", order: "desc" })).verification.passed, true);
    await assert.rejects(fixture.run("files.sort.set", { by: "color", order: "asc" }), code("INVALID_COMMAND_INPUT"));
    assert.equal((await fixture.run("files.panels.set", { preview: false, sidebar: false, widePreview: true, rightTab: "properties" })).verification.passed, true);
    assert.deepEqual(fixture.commands.read("files.state", {}).value.panels, { preview: false, sidebar: false, widePreview: true, rightTab: "properties" });
    await assert.rejects(fixture.run("files.panels.set", {}), code("INVALID_COMMAND_INPUT"));
  } finally { await fixture.cleanup(); }
});

test("tabs and selection use exact ids and exact current-folder paths", async () => {
  const fixture = await build();
  try {
    const a = await fixture.file("a.txt"); const b = await fixture.file("b.txt");
    await fixture.run("files.navigate", { path: fixture.documents });
    const created = await fixture.run("files.tab.new", { path: fixture.home });
    assert.equal(created.verification.passed, true);
    const count = fixture.app._tabs.length;
    await assert.rejects(fixture.run("files.tab.new", { path: path.join(fixture.home, "not-there") }));
    assert.equal(fixture.app._tabs.length, count, "a folder that isn't there gets no tab");
    assert.equal((await fixture.run("files.tab.select", { tabId: "tab-1" })).verification.passed, true);
    await assert.rejects(fixture.run("files.tab.select", { tabId: "ghost" }), code("TARGET_NOT_FOUND"));
    assert.equal((await fixture.run("files.tab.close", { tabId: created.result.tabId })).verification.passed, true);
    await assert.rejects(fixture.run("files.tab.close", { tabId: "tab-1" }), anyCode("CONTROL_NOT_ACTIONABLE"), "the last tab stays");
    await fixture.app.updateWorkspace();
    assert.equal((await fixture.run("files.selection.set", { paths: [a] })).verification.passed, true);
    assert.equal(fixture.commands.read("files.state", {}).value.selection.count, 1);
    assert.equal((await fixture.run("files.selection.set", { all: true })).result.count, 2);
    assert.equal((await fixture.run("files.selection.set", { all: false })).result.count, 0);
    await assert.rejects(fixture.run("files.selection.set", { paths: [path.join(fixture.home, "elsewhere.txt")] }), code("TARGET_NOT_FOUND"));
    await assert.rejects(fixture.run("files.selection.set", { paths: [b], all: true }), code("INVALID_COMMAND_INPUT"));
    const rows = fixture.commands.read("files.entries", {}).value;
    assert.deepEqual([rows.total, rows.rows.map(row => row.name).sort()], [2, ["a.txt", "b.txt"]]);
  } finally { await fixture.cleanup(); }
});

test("create never replaces; rename verifies the old name gone and the same digest; conflicts need an explicit policy", async () => {
  const fixture = await build();
  try {
    await fixture.run("files.navigate", { path: fixture.documents });
    const folder = await fixture.run("files.entry.create", { kind: "folder", name: "Projects" });
    assert.deepEqual([folder.verification.passed, (await stat(folder.result.path)).isDirectory()], [true, true]);
    const empty = await fixture.run("files.entry.create", { kind: "file", name: "draft.txt" });
    assert.equal(empty.verification.passed, true);
    await writeFile(empty.result.path, "keep me");
    await assert.rejects(fixture.run("files.entry.create", { kind: "file", name: "draft.txt" }), code("CONTROL_NOT_ACTIONABLE"));
    assert.equal(await readFile(empty.result.path, "utf8"), "keep me", "an existing file is never truncated");
    for (const bad of ["", "a/b", "..", "x".repeat(256)]) await assert.rejects(fixture.run("files.entry.create", { kind: "file", name: bad }), anyCode("INVALID_COMMAND_INPUT"));
    const renamed = await fixture.run("files.entry.rename", { path: empty.result.path, newName: "final.txt" });
    assert.deepEqual([renamed.verification.passed, await names(fixture.documents)], [true, ["Projects", "final.txt"]]);
    assert.equal(await readFile(path.join(fixture.documents, "final.txt"), "utf8"), "keep me");
    await writeFile(path.join(fixture.documents, "other.txt"), "other");
    await assert.rejects(fixture.run("files.entry.rename", { path: path.join(fixture.documents, "final.txt"), newName: "other.txt" }), code("CONTROL_NOT_ACTIONABLE"));
    assert.equal(await readFile(path.join(fixture.documents, "other.txt"), "utf8"), "other", "a refused rename replaced nothing");
    const replaced = await fixture.run("files.entry.rename", { path: path.join(fixture.documents, "final.txt"), newName: "other.txt", onConflict: "replace" });
    assert.equal(replaced.verification.passed, true);
    assert.equal(await readFile(path.join(fixture.documents, "other.txt"), "utf8"), "keep me");
    await assert.rejects(fixture.run("files.entry.rename", { path: path.join(fixture.documents, "ghost.txt"), newName: "x.txt" }), code("TARGET_NOT_FOUND"));
    await assert.rejects(fixture.run("files.entry.rename", { path: path.join(fixture.documents, "other.txt"), newName: "other.txt" }), code("INVALID_COMMAND_INPUT"));
  } finally { await fixture.cleanup(); }
});

test("copy and move run as background tasks and are confirmed by destination content and, for moves, the source being gone", async () => {
  const fixture = await build();
  try {
    const source = await fixture.file("report.txt", "quarterly numbers");
    const target = path.join(fixture.home, "Archive");
    await mkdir(target);
    const copied = await fixture.run("files.entry.transfer", { paths: [source], targetDirectory: target });
    assert.equal(copied.verification.passed, true);
    assert.deepEqual([await readFile(path.join(target, "report.txt"), "utf8"), await readFile(source, "utf8")], ["quarterly numbers", "quarterly numbers"]);
    await assert.rejects(fixture.run("files.entry.transfer", { paths: [source], targetDirectory: target }), code("CONTROL_NOT_ACTIONABLE"), "name collisions are refused by default");
    await writeFile(source, "revised numbers");
    const replaced = await fixture.run("files.entry.transfer", { paths: [source], targetDirectory: target, onConflict: "replace" });
    assert.equal(replaced.verification.passed, true);
    assert.equal(await readFile(path.join(target, "report.txt"), "utf8"), "revised numbers");
    const moved = await fixture.run("files.entry.transfer", { paths: [source], targetDirectory: path.join(fixture.home, "Archive"), move: true, onConflict: "replace" });
    assert.equal(moved.verification.passed, true);
    assert.deepEqual(await names(fixture.documents), [], "the moved source is gone");
    const same = await fixture.file("same.txt", "duplicate me");
    const duplicated = await fixture.run("files.entry.transfer", { paths: [same], targetDirectory: fixture.documents });
    assert.equal(duplicated.verification.passed, true);
    assert.ok((await names(fixture.documents)).some(name => name.startsWith("same (Copy")), "a same-folder copy is auto-named");
    await assert.rejects(fixture.run("files.entry.transfer", { paths: [same], targetDirectory: fixture.documents, move: true }), code("INVALID_COMMAND_INPUT"));
    await assert.rejects(fixture.run("files.entry.transfer", { paths: [fixture.documents], targetDirectory: path.join(fixture.documents, "inside") }), anyCode("TARGET_NOT_FOUND", "INVALID_COMMAND_INPUT"));
    await assert.rejects(fixture.run("files.entry.transfer", { paths: [path.join(fixture.home, "ghost")], targetDirectory: target }), code("TARGET_NOT_FOUND"));
    await assert.rejects(fixture.run("files.entry.transfer", { paths: Array.from({ length: 51 }, (_, i) => `/x${i}`), targetDirectory: target }), code("INVALID_COMMAND_INPUT"));
  } finally { await fixture.cleanup(); }
});

test("a transfer the task runner silently dropped fails verification instead of being acknowledged", async () => {
  const fixture = await build();
  try {
    const source = await fixture.file("lost.txt", "x");
    const target = path.join(fixture.home, "Out"); await mkdir(target);
    const original = fixture.app.rpc;
    fixture.app.rpc = async (method, params) => (method === "FileManagerRpc.copyOrMove" ? { success: true } : original(method, params));
    await assert.rejects(fixture.run("files.entry.transfer", { paths: [source], targetDirectory: target }), code("VERIFICATION_FAILED"));
  } finally { await fixture.cleanup(); }
});

test("trash and restore round-trip with content intact; restore refuses to replace an occupied original", async () => {
  const fixture = await build();
  try {
    const keep = await fixture.file("keep.txt", "precious");
    const trashDir = path.join(fixture.home, ".local/share/Trash/files");
    const trashed = await fixture.run("files.entry.trash", { paths: [keep] });
    assert.equal(trashed.verification.passed, true);
    assert.deepEqual([await names(fixture.documents), await names(trashDir)], [[], ["keep.txt"]]);
    await writeFile(keep, "squatter");
    await assert.rejects(fixture.run("files.entry.restore", { paths: [path.join(trashDir, "keep.txt")] }), code("CONTROL_NOT_ACTIONABLE"));
    assert.equal(await readFile(keep, "utf8"), "squatter", "a refused restore replaced nothing");
    await rm(keep);
    const restored = await fixture.run("files.entry.restore", { paths: [path.join(trashDir, "keep.txt")] });
    assert.equal(restored.verification.passed, true);
    assert.equal(await readFile(keep, "utf8"), "precious");
    assert.deepEqual(await names(trashDir), []);
    await assert.rejects(fixture.run("files.entry.restore", { paths: [keep] }), code("INVALID_COMMAND_INPUT"));
    await assert.rejects(fixture.run("files.entry.trash", { paths: [path.join(trashDir, "x")] }), anyCode("TARGET_NOT_FOUND", "INVALID_COMMAND_INPUT"));
  } finally { await fixture.cleanup(); }
});

test("permanent delete is exact, confirmed, and refuses the home folder, standard folders and the Trash itself", async () => {
  const fixture = await build();
  try {
    const doomed = await fixture.file("doomed.txt");
    const bystander = await fixture.file("bystander.txt");
    const deleted = await fixture.run("files.entry.delete", { paths: [doomed] });
    assert.equal(deleted.verification.passed, true);
    assert.deepEqual(await names(fixture.documents), ["bystander.txt"]);
    for (const protectedPath of [fixture.home, fixture.documents, path.dirname(fixture.home), "/", path.join(fixture.home, ".local/share/Trash")]) {
      await mkdir(protectedPath, { recursive: true }).catch(() => {});
      await assert.rejects(fixture.run("files.entry.delete", { paths: [protectedPath] }), anyCode("CONTROL_NOT_ACTIONABLE", "TARGET_NOT_FOUND"), protectedPath);
    }
    await assert.rejects(fixture.run("files.entry.trash", { paths: [fixture.documents] }), code("CONTROL_NOT_ACTIONABLE"));
    assert.equal(await readFile(bystander, "utf8"), "data", "unrelated files were not touched");
    await assert.rejects(fixture.run("files.entry.delete", { paths: [path.join(fixture.documents, "ghost")] }), code("TARGET_NOT_FOUND"));
  } finally { await fixture.cleanup(); }
});

test("entry.read returns metadata and a digest for bounded files, never content", async () => {
  const fixture = await build();
  try {
    const file = await fixture.file("data.bin", "abc");
    const info = (await fixture.run("files.entry.read", { path: file, digest: true })).result;
    assert.deepEqual([info.isDir, info.size, info.sha256], [false, 3, "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"]);
    assert.ok(!JSON.stringify(info).includes("abc"));
    assert.equal((await fixture.run("files.entry.read", { path: fixture.documents })).result.isDir, true);
    await assert.rejects(fixture.run("files.entry.read", { path: path.join(fixture.documents, "ghost") }), code("TARGET_NOT_FOUND"));
  } finally { await fixture.cleanup(); }
});

test("a replaced window fails structurally and state is bounded and secret-free", async () => {
  const fixture = await build();
  try {
    for (let i = 0; i < 150; i++) await fixture.file(`f${i}.txt`, "x");
    await fixture.run("files.navigate", { path: fixture.documents });
    const page = fixture.commands.read("files.entries", {}).value;
    assert.deepEqual([page.total, page.returned, page.truncated], [150, 100, true]);
    assert.throws(() => fixture.commands.read("files.entries", { limit: 101 }), code("INVALID_COMMAND_INPUT"));
    assert.ok(!JSON.stringify(fixture.commands.read("files.state", {})).includes("f1.txt"), "state lists no file names");
    fixture.app.liveFlag = false;
    await assert.rejects(fixture.run("files.refresh"), anyCode("STALE_TARGET", "CONTROL_NOT_ACTIONABLE"));
    assert.equal(fixture.commands.read("files.state", {}).value.ready, false);
    fixture.app.liveFlag = true; fixture.app.browser = null;
    await assert.rejects(fixture.run("files.refresh"), anyCode("TARGET_NOT_READY", "CONTROL_NOT_ACTIONABLE"));
  } finally { await fixture.cleanup(); }
});

test("persisted layout is untrusted: corrupt JSON, wrong types, malformed tabs and blocked storage fall back", () => {
  const store = value => ({ getItem: () => value });
  for (const raw of ["{broken", "null", "[]", JSON.stringify("text"), JSON.stringify({ tabs: "nope" }), JSON.stringify({ tabs: [null, 5, { id: 1, path: "/a" }, { id: "t", path: 7 }] })]) {
    const config = readFilesConfig(store(raw));
    assert.deepEqual([config.tabs.length, config.viewMode, config.sidebarWidth], [0, "icon", null], raw); // null: proportional default
  }
  const good = readFilesConfig(store(JSON.stringify({ viewMode: "grid", columnsSetByUser: true, sidebarWidth: 99999, previewWidth: 500, tabs: [{ id: "t1", path: "/home/u", customTitle: "x".repeat(300) }, { id: "t2", path: "/tmp" }], activeTabId: "t2" })));
  assert.deepEqual([good.viewMode, good.sidebarWidth, good.previewWidth, good.tabs.length, good.activeTabId, good.tabs[0].customTitle.length], ["grid", null, 500, 2, "t2", 128]);
  assert.equal(readFilesConfig({ getItem() { throw new Error("blocked"); } }).viewMode, "icon");
  assert.equal(readFilesConfig(undefined).tabs.length, 0);
});

test("human actions run the same commands: every UI-bound id exists, navigation entry points use the command, browser mutators are gone", async () => {
  const fixture = await build();
  try {
    const ids = new Set(fixture.commands.describe().commands.map(item => item.id));
    const sources = ["OsFileManagerApp.js", "FileBrowser.js"].map(read);
    const bound = new Set(sources.flatMap(source => [...source.matchAll(/(?:run|execute|commandId:)\(?\s*"(files\.[a-z.-]+)"/gu)].map(match => match[1])));
    assert.ok(bound.size >= 14, `expected broad coverage, got ${[...bound].join(",")}`);
    for (const id of bound) assert.ok(ids.has(id), `${id} is used by the UI but absent from the contract`);
    assert.ok(!/rpc\("FileManagerRpc\.(createDirectory|createFile|renameOrMove|copyOrMove|trashPaths|restorePaths|deletePaths)"/u.test(sources[1]), "the browser no longer calls mutating RPCs directly");
    const calls = [];
    const app = Object.create(OsFileManagerApp.prototype);
    app.run = app.execute = (id, input) => { calls.push([id, input]); return Promise.resolve(); };
    app._tabs = [{ id: "t", path: "/b", history: ["/a", "/b"], historyIndex: 1 }]; app.activeTabId = "t";
    OsFileManagerApp.prototype.navigateTo.call(app, "/home/u/../u/docs");
    OsFileManagerApp.prototype.navigateHistory.call(app, -1);
    OsFileManagerApp.prototype.navigateUp.call(app);
    OsFileManagerApp.prototype.closeTab.call(app, "t");
    assert.deepEqual(calls.map(([id]) => id), ["files.navigate", "files.history.go", "files.history.go", "files.tab.close"]);
    assert.equal(calls[0][1].path, "/home/u/docs", "the address bar normalizes before the canonical-path command");
  } finally { await fixture.cleanup(); }
});

test("Verification reads the exact owning task: failed, cancelled, partial and cleanup-failed outcomes are refused", async () => {
  const fixture = await build();
  try {
    const source = await fixture.file("a.txt", "payload");
    const target = path.join(fixture.home, "Out"); await mkdir(target);
    const original = fixture.app.rpc;
    const outcomes = {
      failed: { status: "failed", error: "1 of 1 items were not copied (TARGET_EXISTS)", metadata: { results: [{ source: "a.txt", state: "failed", code: "TARGET_EXISTS" }] } },
      cancelled: { status: "cancelled", metadata: { results: [{ source: "a.txt", state: "cancelled", code: "CANCELLED" }] } },
      partial: { status: "completed", metadata: { results: [{ source: "a.txt", state: "copied" }, { source: "b.txt", state: "copied-source-kept", code: "SOURCE_CHANGED" }] } },
      cleanup: { status: "completed", metadata: { results: [{ source: "a.txt", state: "copied", cleanup: { ok: false, code: "EBUSY" } }] } },
      noResults: { status: "completed", metadata: {} }
    };
    for (const [name, outcome] of Object.entries(outcomes)) {
      // the destination content is correct in every case; only the exact task result differs
      fixture.app.rpc = async (method, params) => {
        if (method === "TaskRunnerRpc.listTasks") return [{ id: "task-under-test", type: "copy", ...outcome }];
        if (method === "FileManagerRpc.copyOrMove") { await cp(source, path.join(target, "a.txt")); return { success: true, taskId: "task-under-test" }; }
        return original(method, params);
      };
      await rm(path.join(target, "a.txt"), { force: true });
      await assert.rejects(fixture.run("files.entry.transfer", { paths: [source], targetDirectory: target }), code("VERIFICATION_FAILED"), name);
    }
    // a task that is still going on is neither a success nor a failure: the answer says so, with its id
    fixture.domain.transferWaitMs = 300;
    fixture.app.rpc = async (method, params) => {
      if (method === "TaskRunnerRpc.listTasks") return [{ id: "task-under-test", type: "copy", status: "running" }];
      if (method === "FileManagerRpc.copyOrMove") { await cp(source, path.join(target, "a.txt")); return { success: true, taskId: "task-under-test" }; }
      return original(method, params);
    };
    await rm(path.join(target, "a.txt"), { force: true });
    const running = await fixture.run("files.entry.transfer", { paths: [source], targetDirectory: target });
    assert.deepEqual([running.result.state, running.result.finished, running.result.taskId], ["running", false, "task-under-test"]);
    assert.equal(running.verification.evidence.finished, false);
    // an unrelated finished task with the right shape does not stand in for this one
    fixture.app.rpc = async (method, params) => {
      if (method === "TaskRunnerRpc.listTasks") return [{ id: "someone-elses-task", status: "completed", metadata: { results: [{ source: "a.txt", state: "copied" }] } }];
      if (method === "FileManagerRpc.copyOrMove") { await cp(source, path.join(target, "a.txt")); return { success: true, taskId: "task-under-test" }; }
      return original(method, params);
    };
    await rm(path.join(target, "a.txt"), { force: true });
    await assert.rejects(fixture.run("files.entry.transfer", { paths: [source], targetDirectory: target }), code("VERIFICATION_FAILED"));
  } finally { await fixture.cleanup(); }
});

test("Permanent delete is verified from the owning task, and a failed or partial delete is not success", async () => {
  const fixture = await build();
  try {
    const a = await fixture.file("one.txt", "1");
    const b = await fixture.file("two.txt", "2");
    // real path: deletePaths records a per-path outcome that the verification reads
    const deleted = await fixture.run("files.entry.delete", { paths: [a] });
    assert.equal(deleted.verification.passed, true);
    const record = fixture.records.get(deleted.result.taskId);
    assert.equal(record.status, "completed");
    assert.deepEqual(record.metadata.results.map(item => item.state), ["deleted"]);
    // a task that reports a failed path refuses verification even though a listing may later look right
    const original = fixture.app.rpc;
    fixture.app.rpc = async (method, params) => {
      if (method === "FileManagerRpc.deletePaths") { await rm(b); return { success: true, taskId: "t-del" }; }
      if (method === "TaskRunnerRpc.listTasks") return [{ id: "t-del", status: "failed", error: "1 of 2 items were not deleted (EBUSY)", metadata: { results: [{ path: "two.txt", state: "failed", code: "EBUSY" }] } }];
      return original(method, params);
    };
    const c = await fixture.file("three.txt", "3");
    await assert.rejects(fixture.run("files.entry.delete", { paths: [c] }), code("VERIFICATION_FAILED"));
  } finally { await fixture.cleanup(); }
});

// ---- archives: the real archive code path with this environment's tar standing in for bsdtar ------------------------------------
import { execFileSync } from "node:child_process";

function listArchive(archive) {
  return execFileSync("tar", ["-tf", archive], { encoding: "utf8" }).split("\n").filter(Boolean).map(name => ({ name: name.replace(/\/$/u, ""), isDir: name.endsWith("/") }));
}
async function withArchiveListing(fixture) {
  const original = fixture.app.rpc;
  fixture.app.rpc = async (method, params) => {
    if (method === "FileManagerRpc.listDirectory" && /\.(zip|tar\.gz|tar\.xz)$/u.test(params.directoryPath)) return { files: listArchive(params.directoryPath) };
    return original(method, params);
  };
  return original;
}

test("Archives: compress creates a new archive atomically, refuses an existing one and verifies the owning task and listing", async () => {
  const fixture = await build();
  try {
    await withArchiveListing(fixture);
    const a = await fixture.file("one.txt", "alpha");
    const b = await fixture.file("two.txt", "beta");
    const done = await fixture.run("files.archive.compress", { paths: [a, b], archiveName: "bundle.tar.gz", format: "tar.gz" });
    assert.equal(done.verification.passed, true);
    const archive = path.join(fixture.documents, "bundle.tar.gz");
    assert.deepEqual(listArchive(archive).map(item => item.name).sort(), ["one.txt", "two.txt"]);
    assert.deepEqual((await names(fixture.documents)).filter(name => name.startsWith(".")), [], "no temporary archive is left");
    const record = fixture.records.get(done.result.taskId);
    assert.deepEqual(record.metadata.results.map(item => [item.path, item.state]), [["bundle.tar.gz", "created"]]);
    // an existing archive is refused and untouched; replace is explicit
    const before = await readFile(archive);
    await assert.rejects(fixture.run("files.archive.compress", { paths: [a], archiveName: "bundle.tar.gz", format: "tar.gz" }), code("CONTROL_NOT_ACTIONABLE"));
    assert.deepEqual(await readFile(archive), before);
    // name/format mismatch, mixed folders and the archive inside itself are refused before anything runs
    await assert.rejects(fixture.run("files.archive.compress", { paths: [a], archiveName: "x.zip", format: "tar.gz" }), code("INVALID_COMMAND_INPUT"));
    await assert.rejects(fixture.run("files.archive.compress", { paths: [a], archiveName: "../x.tar.gz", format: "tar.gz" }), code("INVALID_COMMAND_INPUT"));
    const other = await fixture.file("elsewhere.txt", "z", fixture.home);
    await assert.rejects(fixture.run("files.archive.compress", { paths: [a, other], archiveName: "mixed.tar.gz", format: "tar.gz" }), code("INVALID_COMMAND_INPUT"));
    await assert.rejects(fixture.run("files.archive.compress", { paths: [path.join(fixture.documents, "ghost.txt")], archiveName: "g.tar.gz", format: "tar.gz" }), code("TARGET_NOT_FOUND"));
    // A home-relative path ("~/Documents/...") is the same file.
    const tilde = await fixture.run("files.archive.compress", { paths: ["~/Documents/one.txt"], archiveName: "tilde.tar.gz", format: "tar.gz" });
    assert.equal(tilde.verification.passed, true);
  } finally { await fixture.cleanup(); }
});

test("Archives: extract publishes top-level entries with the policy, refuses collisions per entry and leaves no staging", async () => {
  const fixture = await build();
  try {
    await withArchiveListing(fixture);
    const dir = path.join(fixture.documents, "pack");
    await mkdir(path.join(dir, "inner"), { recursive: true });
    await writeFile(path.join(dir, "inner", "x.txt"), "x");
    await writeFile(path.join(dir, "top.txt"), "top");
    const archive = path.join(fixture.documents, "pack.tar.gz");
    execFileSync("tar", ["-czf", archive, "-C", dir, "inner", "top.txt"]);
    const target = path.join(fixture.home, "Out"); await mkdir(target);
    const done = await fixture.run("files.archive.extract", { archivePath: archive, targetDirectory: target });
    assert.equal(done.verification.passed, true);
    assert.equal(await readFile(path.join(target, "inner", "x.txt"), "utf8"), "x");
    assert.equal(await readFile(path.join(target, "top.txt"), "utf8"), "top");
    assert.deepEqual((await readdir(target)).filter(name => name.startsWith(".")), [], "staging removed");
    assert.deepEqual(fixture.records.get(done.result.taskId).metadata.results.map(item => item.state).sort(), ["extracted", "extracted"]);
    // a collision on one entry fails verification, leaves the existing file and still publishes nothing destructive
    await writeFile(path.join(target, "top.txt"), "mine, do not replace");
    await rm(path.join(target, "inner"), { recursive: true });
    await assert.rejects(fixture.run("files.archive.extract", { archivePath: archive, targetDirectory: target }), code("VERIFICATION_FAILED"));
    assert.equal(await readFile(path.join(target, "top.txt"), "utf8"), "mine, do not replace");
    // a folder is not an archive, and a missing archive is refused up front
    await assert.rejects(fixture.run("files.archive.extract", { archivePath: dir }), code("INVALID_COMMAND_INPUT"));
    await assert.rejects(fixture.run("files.archive.extract", { archivePath: path.join(fixture.documents, "nope.zip") }), code("TARGET_NOT_FOUND"));
  } finally { await fixture.cleanup(); }
});

test("Archives: a corrupt archive fails with its task and a cancelled task is not a success", async () => {
  const fixture = await build();
  try {
    await withArchiveListing(fixture);
    const bad = await fixture.file("broken.tar.gz", "this is not an archive");
    const original = fixture.app.rpc;
    // listing of a broken archive fails at the owning listing; the command is refused before a task exists
    await assert.rejects(fixture.run("files.archive.extract", { archivePath: bad }), code("CONTROL_NOT_ACTIONABLE"));
    const good = path.join(fixture.documents, "good.tar.gz");
    await fixture.file("a.txt", "a");
    execFileSync("tar", ["-czf", good, "-C", fixture.documents, "a.txt"]);
    fixture.app.rpc = async (method, params) => {
      if (method === "FileManagerRpc.extractArchive") return { success: true, taskId: "cancelled-task" };
      if (method === "TaskRunnerRpc.listTasks") return [{ id: "cancelled-task", status: "cancelled", metadata: { results: [{ path: "good.tar.gz", state: "cancelled", code: "CANCELLED" }] } }];
      return original(method, params);
    };
    await assert.rejects(fixture.run("files.archive.extract", { archivePath: good, targetDirectory: path.join(fixture.home, "Out2") }), anyCode("VERIFICATION_FAILED", "TARGET_NOT_FOUND"));
  } finally { await fixture.cleanup(); }
});
