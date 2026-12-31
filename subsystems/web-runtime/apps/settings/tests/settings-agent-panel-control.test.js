import test from "node:test";
import assert from "node:assert/strict";
import { OsSettingsApp } from "../src/client/components/OsSettingsApp.js";
import { OsSettingsShell } from "../src/client/components/OsSettingsShell.js";
import { UnsavedWorkGuard } from "../../system-ui-server/src/client/core/UnsavedWorkGuard.js";
import { ownGlobals } from "./helpers/own-globals.js";
import { settingsComponent } from "./helpers/settings-component-fixture.js";

function appWithPanel(phase = "ready") {
  const app = Object.create(OsSettingsApp.prototype);
  const shell = {
    panelsMetadata: [{ id: "wifi" }, { id: "security", adminOnly: true }],
    _settingsLoadId: 0, activeTab: "appearance",
    panelLoadState: { panelId: "appearance", loadId: 0, phase: "ready" },
    isPanelVisible: () => true,
    openPanel(panelId) {
      this.activeTab = panelId;
      setTimeout(() => {
        this._settingsLoadId += 1;
        this.panelLoadState = { panelId, loadId: this._settingsLoadId, phase };
      }, 5);
    }
  };
  app.settingsShell = shell;
  return { app, shell };
}

test("Settings semantic panel navigation waits for exact load and verifies its state", async () => {
  const { app, shell } = appWithPanel();
  const opened = await app.openPanel("wifi");
  assert.deepEqual(opened, { panelId: "wifi", loadId: 1, phase: "ready" });
  assert.equal(app.verifyPanel("wifi", opened).passed, true);
  shell.panelLoadState = { ...opened, phase: "failed" };
  assert.equal(app.verifyPanel("wifi", opened).passed, false);
  await assert.rejects(app.openPanel("missing"), error => error.code === "PANEL_NOT_FOUND");
  await assert.rejects(app.openPanel("../wifi"), error => error.code === "INVALID_PANEL_ID");
});

test("Settings typed panel command uses the real root helper and strict schema", async () => {
  const { shell } = appWithPanel();
  const app = settingsComponent(); app.settingsShell = shell; app.initializeCapabilities(); app.markCapabilitiesReady();
  try {
    const outcome = await app.openSettingsPanel({ panelId: "wifi" });
    assert.equal(outcome.verification.passed, true);
    assert.equal(shell.activeTab, "wifi");
    await assert.rejects(app.openSettingsPanel("wifi"), { code: "INVALID_COMMAND_INPUT" });
    await assert.rejects(app.openSettingsPanel({ panelId: "wifi", extra: true }), { code: "INVALID_COMMAND_INPUT" });
  } finally { app.destroy(); }
});

test("Settings command reports locked panels and fails closed on load failure or changed selection", async () => {
  const locked = appWithPanel("locked");
  assert.equal((await locked.app.openPanel("security")).phase, "locked");
  const failed = appWithPanel("failed");
  await assert.rejects(failed.app.openPanel("wifi"), error => error.code === "PANEL_LOAD_FAILED");
  const changed = appWithPanel();
  changed.shell.openPanel = function () {
    this._settingsLoadId += 1;
    this.activeTab = "security";
    this.panelLoadState = { panelId: "security", loadId: this._settingsLoadId, phase: "ready" };
  };
  await assert.rejects(changed.app.openPanel("wifi"), error => error.code === "STALE_TARGET");
});

test("Settings shell exposes locked and failed internal panel readiness without changing URL routes", async () => {
  const shell = Object.create(OsSettingsShell.prototype);
  shell.activeTab = "security";
  shell._settingsLoadId = 0;
  shell.elevationToken = null;
  shell.panelsMetadata = [{ id: "security", adminOnly: true, label: "Security" }];
  shell.setPanelLoading = () => {};
  shell.t = value => value;
  shell.escapeHtml = value => value;
  const container = { cloneNode: () => container, replaceWith() {}, addEventListener() {}, innerHTML: "", querySelector: () => null };
  const root = { querySelector: selector => selector === ".settings-content" ? container : null };
  await shell.loadTabSettings(root);
  assert.deepEqual(shell.panelLoadState, { panelId: "security", loadId: 1, phase: "locked" });
  assert.match(container.innerHTML, /Locked/u);

  shell.activeTab = "wifi";
  shell.panelsMetadata = [{ id: "wifi", adminOnly: false, fileName: "WifiPanel.js" }];
  shell.rpc = async () => { throw new Error("offline"); };
  shell.log = { warn: () => {} };
  await shell.loadTabSettings(root);
  assert.deepEqual(shell.panelLoadState, { panelId: "wifi", loadId: 2, phase: "failed" });
  assert.match(container.innerHTML, /couldn(?:'|&#0?39;)t be opened/u);
  assert.doesNotMatch(container.innerHTML, /offline/u, "no raw error");
});

test("a page that doesn't apply to this computer is opened with its reason, not reported as slow", async () => {
  const { app, shell } = appWithPanel("unavailable");
  shell.panelsMetadata.push({ id: "bluetooth", availability: { available: false, reason: "no-adapter" } });
  const wait = shell.openPanel;
  shell.openPanel = function (id) { wait.call(this, id); setTimeout(() => { this.panelLoadState.reason = "no-adapter"; }, 5); };
  const opened = await app.openPanel("bluetooth");
  assert.deepEqual([opened.phase, opened.reason], ["unavailable", "no-adapter"]);
  assert.equal(app.verifyPanel("bluetooth", opened).passed, true);
  const component = settingsComponent();
  shell.destroy = () => {}; component.settingsShell = shell; component.initializeCapabilities(); component.markCapabilitiesReady();
  try {
    const { panels } = await component.readSettingsPanels();
    assert.deepEqual(panels.filter(panel => panel.available === false).map(({ id, reason }) => ({ id, reason })), [{ id: "bluetooth", reason: "no-adapter" }]);
  } finally { component.destroy(); }
});

test("the command for back opens the page once and says what it shows", async () => {
  const { shell } = appWithPanel();
  let opened = 0;
  const open = shell.openPanel;
  Object.assign(shell, { panelHistory: ["wifi"], goBack: OsSettingsShell.prototype.goBack, openPanel(id) { opened += 1; return open.call(this, id); }, destroy() {} });
  const app = settingsComponent(); app.settingsShell = shell; app.initializeCapabilities(); app.markCapabilitiesReady();
  try {
    const outcome = await app.goBack({});
    assert.deepEqual([outcome.verification.passed, outcome.result?.phase ?? outcome.value?.phase, opened], [true, "ready", 1]);
  } finally { app.destroy(); }
});

test("a list of pages that can't be read is said, and Try again reads it", async () => {
  const shell = Object.create(OsSettingsShell.prototype);
  let answers = 0, retry;
  const container = { cloneNode: () => container, replaceWith() {}, addEventListener() {}, innerHTML: "", setAttribute() {}, classList: { toggle() {} }, querySelector: selector => (selector === "[data-settings-retry]" ? { addEventListener: (_type, run) => { retry = run; } } : null) };
  const root = { querySelector: selector => (selector === ".settings-content" ? container : null), querySelectorAll: () => [] };
  Object.assign(shell, { activeTab: "wifi", _settingsLoadId: 0, panelsMetadata: [], config: {}, settings: {}, t: value => value, log: { warn() {} },
    rpc: async method => { assert.equal(method, "OSConfigurationRpc.getSettingsPanels"); if (!answers++) throw new Error("socket closed"); return [{ id: "wifi", label: "Wi-Fi", availability: { available: false, reason: "no-adapter" } }]; } });
  await shell.readPanelList();
  await shell.loadTabSettings(root);
  assert.equal(shell.panelLoadState.phase, "failed");
  assert.match(container.innerHTML, /couldn(?:'|&#0?39;)t be opened/u);
  assert.doesNotMatch(container.innerHTML, /Loading settings|socket closed/u);
  await retry();
  assert.deepEqual([shell.activeTab, shell.panelLoadState.phase], ["wifi", "unavailable"]);
});

/** The Settings window with PAGE open, closed the way every window is: through the shared guard, which the native side asks and waits for. */
function closing(page, rpc = async () => ({}), answer = "cancel") {
  const shell = Object.create(OsSettingsShell.prototype), told = [], status = [], alerts = [];
  Object.assign(shell, { activeTab: "x", panelsMetadata: [], config: {}, t: value => value, showStatus: (text, kind) => { if (kind === "error") status.push(text); }, log: { warn() {} }, breadcrumb: () => ["Settings", "X"], rpc, activePanelInstance: page });
  const app = Object.assign(Object.create(OsSettingsApp.prototype), { settingsShell: shell, config: {}, _agentCommandCleanups: [], terminalPanels: () => [], _alert: async text => { alerts.push(text); }, askUnsaved: async () => { told.push("asked"); return answer; } });
  Object.defineProperties(app, { t: { value: text => text }, log: { value: { warn() {}, error() {} } } });
  return { shell, told, status, alerts, close: () => new UnsavedWorkGuard(app).confirmClose() };
}

test("a change made just before the window closes is stored before the window may go", async () => {
  const stored = [], page = { async save() { await new Promise(resolve => setTimeout(resolve, 400)); stored.push("page"); return true; } };
  const { shell, told, close } = closing(page);
  shell.changeSaver.changed();
  assert.equal(await close(), true);
  assert.deepEqual([stored, told, shell.changeSaver.unsaved], [["page"], [], false]);
  // A save that is under way is waited for too.
  shell.changeSaver.changed();
  void shell.changeSaver.flush();
  assert.equal(await close(), true);
  assert.equal(stored.length, 2);
});

test("a save that doesn't end asks the person, and the window stays", async () => {
  const { shell, told, close } = closing({ save: () => new Promise(() => {}) });
  shell.changeSaver.changed();
  assert.equal(await close(), false);
  assert.deepEqual(told, ["asked"]);
});

test("a display change is not made while the window closes, and one that nobody answered is taken back", async () => {
  const { default: DisplayPanel } = await import("../src/client/components/panels/DisplayPanel.js");
  const calls = [], page = Object.assign(Object.create(DisplayPanel.prototype), { initialDisplaySettings: { monitors: ["before"] }, revertSeconds: 15, t: text => text });
  const first = closing(page, async (method, params) => { calls.push(params?.settings?.monitors?.[0] ?? method); return {}; });
  first.shell.settings = { monitors: ["after"] };
  first.shell.changeSaver.changed();
  assert.equal(await first.close(), true);
  assert.deepEqual(calls, []);

  const node = () => ({ style: {}, addEventListener() {}, focus() {}, remove() {}, querySelector: () => node(), set innerHTML(_v) {} });
  const putBack = ownGlobals({ document: { createElement: node, body: { appendChild() {} }, addEventListener() {}, removeEventListener() {}, querySelector: () => null } });
  first.shell.changeSaver.staysOpen();
  try {
    void first.shell.changeSaver.saveNow(page);
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.deepEqual(calls, ["after"], "the question is open");
    assert.equal(await first.close(), true);
    assert.deepEqual([calls, first.told], [["after", "before"], []]);
  } finally { putBack(); }
});

test("a save that fails while the window closes keeps it open, with its message", async () => {
  const { shell, told, status, alerts, close } = closing({ async save() { throw new Error("EIO"); } });
  shell.changeSaver.changed();
  assert.equal(await close(), false);
  assert.deepEqual([told, status.length], [[], 1]);
  assert.deepEqual(alerts, status, "said in a dialog too: the window may be minimised");
  assert.doesNotMatch(status[0], /EIO/u);
  assert.equal(await close(), true, "nothing is left: the next close goes through");
});

/** The Display page with a changed resolution; SAVE answers its saves, by the name of the settings sent. */
async function display(save, answer) {
  const { default: DisplayPanel } = await import("../src/client/components/panels/DisplayPanel.js");
  const calls = [], questions = [];
  const page = Object.assign(Object.create(DisplayPanel.prototype), { initialDisplaySettings: { monitors: ["before"] }, revertSeconds: 15, t: text => text });
  const window = closing(page, async (_method, params) => { const sent = params.settings.monitors[0]; calls.push(sent); await save(sent); return {}; }, answer);
  Object.defineProperty(page, "log", { value: { warn() {} } });
  window.shell.settings = { monitors: ["after"] };
  const node = () => ({ style: {}, addEventListener() {}, focus() {}, remove() {}, querySelector: () => node(), set innerHTML(_v) {} });
  const putBack = ownGlobals({ document: { createElement: node, body: { appendChild: item => questions.push(item) }, addEventListener() {}, removeEventListener() {}, querySelector: () => null } });
  return { ...window, page, calls, questions, putBack };
}
const later = ms => new Promise(resolve => setTimeout(resolve, ms));

test("a display change whose save is under way at the close is taken back when that save is through", async () => {
  const at = await display(sent => later(sent === "after" ? 200 : 0));
  try {
    void at.shell.changeSaver.saveNow(at.page);
    await later(5);
    assert.equal(await at.close(), true);
    assert.deepEqual([at.calls, at.told], [["after", "before"], []]);
  } finally { at.putBack(); }
});

test("Don't Save also takes a display change back", async () => {
  const at = await display(sent => later(sent === "after" ? 3300 : 0), "discard");
  try {
    void at.shell.changeSaver.saveNow(at.page);
    await later(5);
    assert.equal(await at.close(), true);
    assert.deepEqual([at.told, at.calls], [["asked"], ["after", "before"]]);
  } finally { at.putBack(); }
});

test("a display change that can't be taken back keeps the window open and says so", async () => {
  const at = await display(async sent => { if (sent === "before") throw new Error("socket closed"); });
  try {
    void at.shell.changeSaver.saveNow(at.page);
    await later(5);
    assert.equal(await at.close(), false);
    assert.deepEqual([at.told, at.status.length], [[], 1]);
    assert.match(at.status[0], /Revert failed|Try again/u);
    assert.doesNotMatch(at.status[0], /socket closed/u);
    assert.deepEqual(at.alerts, at.status);
  } finally { at.putBack(); }
});

test("after Don't Save a save that then fails closes the window: nothing was stored, as asked", async () => {
  const at = await display(async sent => { if (sent === "after") { await later(3300); throw new Error("timeout"); } }, "discard");
  try {
    void at.shell.changeSaver.saveNow(at.page);
    await later(5);
    assert.equal(await at.close(), true);
    assert.deepEqual([at.told, at.alerts, at.calls], [["asked"], [], ["after", "before"]], "sent back: it may have been made after all");
  } finally { at.putBack(); }
});

test("a close that is called off asks about the next display change as always", async () => {
  const at = await display(sent => later(sent === "after" ? 3300 : 0));
  try {
    void at.shell.changeSaver.saveNow(at.page);
    await later(5);
    assert.equal(await at.close(), false);       // the person chose Cancel in the question
    await later(400);
    assert.deepEqual([at.calls, at.questions.length], [["after"], 1], "the question to keep it is there");
    await at.page.takeBackUnanswered();
  } finally { at.putBack(); }
});

test("a window that is taken away saves first and drops its page after", async () => {
  const order = [], { shell } = closing({ async save() { order.push("save"); return true; }, destroy() { order.push("gone"); } });
  const parent = Object.getPrototypeOf(OsSettingsShell.prototype), base = parent.destroy;
  parent.destroy = () => {};
  try { shell.changeSaver.changed(); shell.destroy(); await new Promise(resolve => setTimeout(resolve, 20)); } finally { parent.destroy = base; }
  assert.deepEqual(order, ["save", "gone"]);
});

test("a save that takes longer than the wait after Save is called unfinished, not failed", async () => {
  const { shell } = closing({ save: () => later(80) });
  void shell.changeSaver.saveNow();
  await assert.rejects(shell.changeSaver.saveBeforeClosing({ waitMs: 10 }), error => error.code === "STILL_SAVING" && /still being saved/u.test(error.forPerson));
  await later(100);
  assert.equal(await shell.changeSaver.saveBeforeClosing(), true);
});
