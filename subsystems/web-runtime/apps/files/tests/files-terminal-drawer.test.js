import test from "node:test";
import assert from "node:assert/strict";
import { OsFileManagerApp } from "../src/client/components/OsFileManagerApp.js";
import { FilesModel } from "../src/client/FilesModel.js";
import { filesContract } from "./helpers/files-component-fixture.js";

// The embedded drawer is one serialised, window-owned shell and never types into a running pty.
function drawerApp({ create } = {}) {
  const app = Object.create(OsFileManagerApp.prototype);
  const emitted = [];
  const created = [];
  const sessionList = [];
  Object.assign(app, {
    _tabs: [{ id: "tab-1", path: "/home/user", history: ["/home/user"], historyIndex: 0, selectedItems: [] }], activeTabId: "tab-1",
    destroyed: false, config: { instanceId: "files-1" }, terminalExpanded: false, terminalHeight: 260, terminalPanel: null,
    bottomDrawer: { dataset: { collapsed: "true" }, style: {} }, terminalHost: {}, el: () => ({}), saveLayoutConfig() {},
    log: { warn() {}, error() {} }, t: value => value,
    appClient: { socket: { emit: (...args) => emitted.push(args) } },
    createManagedComponent: async (name, host, options) => {
      created.push({ name, options });
      if (create) return create({ name, options, app });
      const panel = { sessions: [{ id: "s1" }], destroyed: 0, _destroyed: false, destroy() { this.destroyed += 1; this._destroyed = true; }, surfaceComponent: { streamToken: "tok" } };
      return panel;
    },
    rpc: async method => (method === "TerminalRpc.listSessions" ? sessionList : {})
  });
  app.model = new FilesModel({ app, isLive: () => !app.destroyed });
  return { app, emitted, created, sessionList };
}

test("the drawer mounts exactly one embedded panel, never adopting the Terminal app's sessions", async () => {
  const { app, created } = drawerApp();
  const [first, second, third] = await Promise.all([app.toggleTerminal(true), app.toggleTerminal(true), app.toggleTerminal(false)]);
  assert.deepEqual([first, second, third], [{ open: true }, { open: true }, { open: false }]);
  assert.equal(created.length, 1, "one panel, however many toggles");
  assert.equal(created[0].options.embedded, true, "embedded: one shell of its own, terminate on close, no adoption");
  assert.equal(created[0].options.cwd, "/home/user", "the launch folder is the folder shown when the drawer first opens");
  assert.equal(app.terminalPanel.destroyed, 0, "hiding keeps the shell for the life of the window");
  assert.equal(app.bottomDrawer.dataset.collapsed, "true");
  assert.deepEqual(await app.toggleTerminal(), { open: true }, "no argument toggles");
});

test("a failed panel leaves the drawer closed with no panel and a typed error", async () => {
  const { app } = drawerApp({ create: async () => { throw new Error("pty down"); } });
  await assert.rejects(app.toggleTerminal(true), { code: "TERMINAL_UNAVAILABLE" });
  assert.equal(app.terminalPanel, null);
  assert.equal(app.terminalExpanded, false);
  assert.equal(app.bottomDrawer.dataset.collapsed, "true");
  assert.deepEqual(app.model.terminalState(), { open: false, ready: false, sessionCount: 0, followsFolder: false, height: 260 });
});

test("a panel finishing after the window was destroyed is destroyed at once and never adopted", async () => {
  let release;
  let late;
  const { app } = drawerApp({ create: () => new Promise(resolve => { release = () => { late = { sessions: [{ id: "late" }], destroyed: 0, destroy() { this.destroyed += 1; } }; resolve(late); }; }) });
  const pending = app.toggleTerminal(true);
  await new Promise(resolve => setImmediate(resolve));
  app.destroyed = true;
  release();
  await assert.rejects(pending, { code: "STALE_TARGET" });
  assert.equal(late.destroyed, 1);
  assert.equal(app.terminalPanel, null);
  await assert.rejects(app.toggleTerminal(true), { code: "STALE_TARGET" });
});

test("navigation never writes into the drawer's pty (failed on the cd injection)", async () => {
  const { app, emitted } = drawerApp();
  await app.toggleTerminal(true);
  Object.assign(app, {
    _workspaceLoadId: 0, workspaceLoadState: { tabId: null, directoryPath: null, loadId: 0, phase: "not-ready", entryCount: null },
    breadcrumbs: { setPath() {} }, sidebar: { setActivePath() {} }, browser: { items: [], setItems() {}, restoreSelection() {}, renderError() {} },
    statusBar: { setStats() {} }, backBtn: {}, forwardBtn: {}, searchInput: { value: "" }, showHidden: false, sidebarPane: {},
    handleSelectionChanged() {}, updateTabs() {}, refreshMenu() {}
  });
  app.rpc = async method => (method === "FileManagerRpc.listDirectory" ? { files: [] } : {});
  const previous = globalThis.localStorage;
  globalThis.localStorage = { setItem() {} };
  try {
    const commands = filesContract(app.model);
    await commands.execute("files.navigate", { path: "/home/user/Documents" });
    commands.destroy();
  } finally { globalThis.localStorage = previous; }
  assert.deepEqual(emitted, [], "no terminal:input is emitted by a navigation");
});

test("files.terminal.set-open is verified by bounded state and the owning PTY service listing", async () => {
  const { app, sessionList } = drawerApp();
  const previous = globalThis.localStorage;
  globalThis.localStorage = { setItem() {} };
  try {
    app._tabs = [{ id: "tab-1", path: "/home/user" }]; app.activeTabId = "tab-1"; app.currentPath = "/home/user"; app.history = ["/home/user"]; app.historyIndex = 0;
    app.workspaceLoadState = { phase: "ready", loadId: 1, entryCount: 0 };
    const commands = filesContract(app.model);
    Object.defineProperty(app.model, "ready", { get: () => true, configurable: true });
    // the service lists the drawer's shell as exited: opening is not verified
    sessionList.push({ id: "s1", exited: true });
    await assert.rejects(commands.execute("files.terminal.set-open", { open: true }), /Verification failed/u);
    sessionList.length = 0; sessionList.push({ id: "s1", exited: false });
    const opened = await commands.execute("files.terminal.set-open", { open: true });
    assert.equal(opened.verification.passed, true);
    assert.deepEqual(opened.verification.evidence.terminal, { open: true, ready: true, sessionCount: 1, followsFolder: false, height: 260 });
    assert.deepEqual((opened.result ?? opened).sessionIds, ["s1"], "who opens it can type into it and read it (TerminalRpc)");
    assert.equal(JSON.stringify(app.model.snapshot()).includes("s1"), false, "the window's state names no shell");
    assert.deepEqual(app.model.snapshot().terminal, { open: true, ready: true, sessionCount: 1, followsFolder: false, height: 260 });
    const closed = await commands.execute("files.terminal.set-open", { open: false });
    assert.equal(closed.verification.passed, true);
    await assert.rejects(commands.execute("files.terminal.set-open", { open: "yes" }), { code: "INVALID_COMMAND_INPUT" });
    commands.destroy();
  } finally { globalThis.localStorage = previous; }
});

test("the view menu and the status bar link run files.terminal.set-open through the app's executor, never a direct toggle", async () => {
  const { app } = drawerApp();
  // view menu: the Embedded Terminal checkbox is a contract command item carrying the inverse of the current state
  let model = null;
  Object.assign(app, { setMenuModel: value => { model = value; }, viewMode: "icon", showHidden: false });
  try { app.refreshMenu(); } catch { /* unrelated menu pieces may need a fuller window; the model is captured before they run */ }
  assert.ok(model, "the menu model was built");
  const entry = model.flatMap(item => [item, ...(item.children || [])]).find(item => item.labelKey === "Embedded Terminal");
  assert.ok(entry, "the Embedded Terminal menu item exists");
  assert.equal(entry.commandId, "files.terminal.set-open");
  assert.equal("action" in entry, false, "no independent direct toggle action");
  assert.deepEqual(entry.commandInput(), { open: true });
  app.terminalExpanded = true;
  assert.deepEqual(entry.commandInput(), { open: false });
  // status bar link: its click handler runs the command through app.run
  const { FileStatusBar } = await import("../src/client/components/FileStatusBar.js");
  const bar = Object.create(FileStatusBar.prototype);
  const runs = [];
  const handlers = {};
  const node = () => ({ innerHTML: "", className: "", appendChild() {}, append() {}, setAttribute() {}, replaceChildren() {}, addEventListener: (type, fn) => { handlers[type] = fn; } });
  Object.assign(bar, {
    app: { terminalExpanded: false, run: async (id, input) => { runs.push([id, input]); }, toggleTerminal() { throw new Error("direct toggle"); } },
    items: [], selected: [], tasks: [], lastTask: null, space: null, container: node(), t: value => value, el: node
  });
  FileStatusBar.prototype.render.call(bar);
  await handlers.click();
  assert.deepEqual(runs, [["files.terminal.set-open", { open: true }]]);
});
