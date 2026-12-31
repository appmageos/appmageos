import test from "node:test";
import assert from "node:assert/strict";
import { OsFileManagerApp } from "../src/client/components/OsFileManagerApp.js";
import { FilesModel } from "../src/client/FilesModel.js";
import { filesContract } from "./helpers/files-component-fixture.js";

function filesApp(listDirectory = async () => ({ files: [{ name: "note.txt" }] })) {
  const app = Object.create(OsFileManagerApp.prototype);
  app._tabs = [{ id: "tab-1", path: "/home/user", history: ["/home/user"], historyIndex: 0, selectedItems: [] }];
  app.activeTabId = "tab-1";
  app.t = text => text;
  app._workspaceLoadId = 0;
  app.workspaceLoadState = { tabId: null, directoryPath: null, loadId: 0, phase: "not-ready", entryCount: null };
  app.breadcrumbs = { setPath: () => {} };
  app.sidebar = { setActivePath: () => {} };
  app.browser = { items: [], error: null, setItems(items) { this.items = items; },
    restoreSelection: () => {}, renderError(message) { this.error = message; } };
  app.statusBar = { setStats: () => {} };
  app.backBtn = { disabled: false };
  app.forwardBtn = { disabled: false };
  app.searchInput = { value: "" };
  app.showHidden = false;
  app.terminalPanel = null;
  app.handleSelectionChanged = items => { app.selectedItems = items; };
  app.updateTabs = () => {};
  app.refreshMenu = () => {};
  app.saveLayoutConfig = () => {};
  app.sidebar = { setActivePath: () => {} };
  app.rpc = async (method, params) => method === "FileManagerRpc.listDirectory"
    ? listDirectory(params.directoryPath) : {};
  return app;
}

function contractFor(app) {
  app.destroyed = false;
  const domain = new FilesModel({ app });
  const commands = filesContract(domain);
  app.model = domain;
  return commands;
}

test("Files navigation is a contract command verified by the completed listing of the same live tab/path", async () => {
  const app = filesApp();
  const previousStorage = globalThis.localStorage;
  globalThis.localStorage = { setItem: () => {} };
  try {
    const commands = contractFor(app);
    app.sidebarPane = {};
    const outcome = await commands.execute("files.navigate", { path: "/home/user/Documents" });
    assert.equal(outcome.verification.passed, true);
    assert.deepEqual(outcome.result, { tabId: "tab-1", directoryPath: "/home/user/Documents", loadId: 1, entryCount: 1 });
    assert.equal(app.browser.items[0].name, "note.txt");
    assert.equal(app.workspaceLoadState.phase, "ready");
    app.currentPath = "/home/user/Other";
    assert.equal(commands.commands.get("files.navigate").verify(null, outcome.result).passed, false, "a changed path no longer verifies");
    await assert.rejects(commands.execute("files.navigate", { path: "../Documents" }), error => error.code === "INVALID_COMMAND_INPUT");
    commands.destroy();
  } finally { globalThis.localStorage = previousStorage; }
});

test("Files reports failed listing and keeps the last good folder and history", async () => {
  const app = filesApp(async directoryPath => {
    if (directoryPath === "/home/user/Offline") throw new Error("folder offline");
    return { files: [{ name: `in-${directoryPath.split("/").pop()}` }] };
  });
  const previousStorage = globalThis.localStorage;
  globalThis.localStorage = { setItem: () => {} };
  try {
    const commands = contractFor(app);
    await commands.execute("files.navigate", { path: "/home/user/Documents" });
    assert.deepEqual(app.history, ["/home/user", "/home/user/Documents"]);
    await assert.rejects(commands.execute("files.navigate", { path: "/home/user/Offline" }), error => error.code === "TARGET_NOT_FOUND");
    assert.equal(app.currentPath, "/home/user/Documents", "the tab stays on the last good folder");
    assert.deepEqual(app.history, ["/home/user", "/home/user/Documents"], "no poisoned history entry");
    assert.equal(app.historyIndex, 1);
    assert.equal(app.browser.items[0].name, "in-Documents", "the last good folder is shown again");
    assert.equal(app.rejectedNavigation.path, "/home/user/Offline");
    assert.equal(app.workspaceLoadState.phase, "ready");
    commands.destroy();
  } finally { globalThis.localStorage = previousStorage; }
});

test("a failed Back or Forward step leaves the history index and Forward entries intact", async () => {
  let offline = false;
  const app = filesApp(async directoryPath => {
    if (offline && directoryPath === "/home/user/Documents") throw new Error("gone");
    return { files: [{ name: "x" }] };
  });
  const previousStorage = globalThis.localStorage;
  globalThis.localStorage = { setItem: () => {} };
  try {
    const commands = contractFor(app);
    await commands.execute("files.navigate", { path: "/home/user/Documents" });
    await commands.execute("files.navigate", { path: "/home/user/Pictures" });
    assert.deepEqual(app.history, ["/home/user", "/home/user/Documents", "/home/user/Pictures"]);
    offline = true;
    await assert.rejects(commands.execute("files.history.go", { direction: "back" }), error => error.code === "TARGET_NOT_FOUND");
    assert.equal(app.historyIndex, 2, "the index is not moved by a failed step");
    assert.equal(app.currentPath, "/home/user/Pictures");
    offline = false;
    await commands.execute("files.history.go", { direction: "back" });
    assert.equal(app.historyIndex, 1);
    assert.equal(app.currentPath, "/home/user/Documents");
    assert.equal(app.history.length, 3, "Forward is still available");
    commands.destroy();
  } finally { globalThis.localStorage = previousStorage; }
});

test("a failed navigation never changes another tab even when the active tab moves during the load", async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const app = filesApp(async directoryPath => { if (directoryPath === "/home/user/Slow") { await gate; throw new Error("late failure"); } return { files: [] }; });
  app._tabs.push({ id: "tab-2", path: "/srv", history: ["/srv"], historyIndex: 0, selectedItems: [] });
  const operation = app.navigateDirect("/home/user/Slow");
  app.activeTabId = "tab-2";
  release();
  const state = await operation;
  assert.equal(app._tabs[1].path, "/srv", "the other tab is untouched");
  assert.notEqual(state.phase, "ready");
});

test("Files ignores an older asynchronous listing after a newer directory wins", async () => {
  const pending = new Map();
  const app = filesApp(directoryPath => new Promise(resolve => pending.set(directoryPath, resolve)));
  const first = app.updateWorkspace();
  app.currentPath = "/home/user/New";
  const second = app.updateWorkspace();
  pending.get("/home/user/New")({ files: [{ name: "new.txt" }] });
  assert.equal((await second).phase, "ready");
  pending.get("/home/user")({ files: [{ name: "old.txt" }] });
  assert.equal((await first).phase, "stale");
  assert.equal(app.browser.items[0].name, "new.txt");
  assert.equal(app.workspaceLoadState.directoryPath, "/home/user/New");
});
