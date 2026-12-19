import test from "node:test";
import assert from "node:assert/strict";
import { SystemMonitorOverlay } from "../src/client/components/overlays/SystemMonitorOverlay.js";
import { SystemMonitorApplet } from "../src/client/components/applets/SystemMonitorApplet.js";
import { monitorPreferences, changeMonitorPreference } from "../src/client/DesktopMonitorModel.js";
import { OsAppShellBase } from "../../system-ui-server/src/client/components/app-shell/OsAppShellBase.js";

const monitorOwner = () => new SystemMonitorOverlay({ appClient: { tx: { t: key => key } } });

test("shared native title retains singleton identity while browser presentation remains clean", () => {
  const previous = { window: globalThis.window, document: globalThis.document };
  const titles = [];
  globalThis.document = {};
  globalThis.window = { location: { search: "?windowInstanceId=singleton-org.appmage.TaskManager" }, AppMageWindow: { setTitle: title => titles.push(title) } };
  try {
    const owner = { config: { appId: "org.appmage.TaskManager" } };
    OsAppShellBase.prototype.setWindowTitle.call(owner, "Tasks");
    assert.equal(document.title, "Tasks");
    assert.equal(titles.at(-1), "Tasks | singleton-org.appmage.TaskManager - AppMageOS - org.appmage.TaskManager");
    window.location.search = "?windowInstanceId=owned-window";
    OsAppShellBase.prototype.setWindowTitle.call(owner, "Renamed");
    assert.equal(document.title, "Renamed | owned-window");
    assert.equal(titles.at(-1), "Renamed | owned-window - AppMageOS - org.appmage.TaskManager");
    window.location.search = "";
    OsAppShellBase.prototype.setWindowTitle.call(owner, "Tasks");
    assert.equal(titles.at(-1), "Tasks - AppMageOS - org.appmage.TaskManager");
  } finally { globalThis.window = previous.window; globalThis.document = previous.document; }
});

test("monitor preference changes are pure, identity-based and reject malformed operations", () => {
  const initial = monitorPreferences({});
  const changed = changeMonitorPreference(initial, { kind: "move", id: "memory", direction: "up" });
  assert.deepEqual(changed.widgets.slice(0, 2).map(item => item.id), ["memory", "cpu"]);
  assert.deepEqual(initial.widgets.slice(0, 2).map(item => item.id), ["cpu", "memory"]);
  assert.equal(changeMonitorPreference(initial, { kind: "icons", enabled: false }).showIcons, false);
  assert.equal(initial.showIcons, true);
  assert.throws(() => changeMonitorPreference(initial, { kind: "move", id: "cpu", direction: "up" }), { code: "CONTROL_NOT_ACTIONABLE" });
  assert.throws(() => changeMonitorPreference(initial, { kind: "visibility", id: "unknown", field: "showApplet", enabled: true }), { code: "TARGET_NOT_FOUND" });
  assert.throws(() => changeMonitorPreference(initial, { kind: "visibility", id: "cpu", field: "label", enabled: true }), { code: "INVALID_COMMAND_INPUT" });
});

test("monitor preference writes publish only after exact persistence readback", async () => {
  const previous = { storage: globalThis.localStorage, window: globalThis.window };
  const events = [];
  globalThis.window = { dispatchEvent: event => events.push(event.type) };
  const owner = monitorOwner();
  owner.t = key => key; owner.renderContent = () => {};
  owner.settings = monitorPreferences({});
  owner.config = { readTransientTarget: () => ({ requestId: "owned", generation: 1 }) };
  owner.active = true; owner.element = { isConnected: true };
  owner.appClient = { socket: { emit: name => events.push(name) } };
  owner.initializeCapabilities();
  const initial = owner.settings;
  try {
    globalThis.localStorage = { setItem: () => { throw new Error("disk full"); } };
    assert.throws(() => owner.applyPreferenceChange({ kind: "icons", enabled: false }), /disk full/);
    assert.equal(owner.settings, initial); assert.deepEqual(events, []);
    globalThis.localStorage = { setItem() {}, getItem: () => null };
    assert.throws(() => owner.applyPreferenceChange({ kind: "icons", enabled: false }), { code: "READBACK_FAILED" });
    assert.equal(owner.settings, initial); assert.deepEqual(events, []);
    let stored;
    globalThis.localStorage = { setItem: (_key, value) => { stored = value; }, getItem: () => stored };
    const target = owner.config.readTransientTarget();
    const result = await owner.applicationContract.execute("desktop.monitor.icons.set", { target, enabled: false });
    assert.equal(result.verification.passed, true); assert.equal(owner.settings.showIcons, false);
    assert.deepEqual(events, ["system-monitor-settings-changed", "system-monitor-settings-changed"]);
    const moved = await owner.applicationContract.execute("desktop.monitor.widget.move", { target, id: "memory", direction: "up" });
    assert.equal(moved.verification.passed, true);
    assert.equal(owner.loadSettings().widgets[0].id, "memory");
    const visible = await owner.applicationContract.execute("desktop.monitor.widget.visibility.set", { target, id: "memory", field: "showGraph", enabled: false });
    assert.equal(visible.verification.passed, true); assert.equal(owner.loadSettings().widgets[0].showGraph, false);
  } finally { owner.applicationContract.destroy(); globalThis.localStorage = previous.storage; globalThis.window = previous.window; }
});

test("shared monitor preferences preserve saved order without accepting presentation injection", () => {
  const saved = { widgets: [{ id: "memory", showApplet: true, showGraph: false }, { id: "cpu", label: "<img>", icon: 'x" onclick="bad', showApplet: false, showGraph: true }], intervalMs: 5000 };
  const before = structuredClone(saved);
  const settings = monitorPreferences(saved, { translate: key => `translated:${key}` });
  assert.deepEqual(settings.widgets.slice(0, 2).map(item => item.id), ["memory", "cpu"]);
  assert.equal(settings.widgets[1].label, "translated:CPU Utilization"); assert.equal(settings.widgets[1].icon, "bi-cpu");
  assert.equal(settings.widgets[1].showApplet, false); assert.equal(settings.intervalMs, 5000);
  assert.deepEqual(saved, before); assert.equal(settings.widgets.length, 6);
});

test("monitor preferences bound intervals and reject malformed flags and widget identities", () => {
  for (const intervalMs of [0, -1, 999, 10001, Infinity, "2000", null]) assert.equal(monitorPreferences({ intervalMs }).intervalMs, 2000);
  for (const value of [null, [], "bad", 42]) assert.equal(monitorPreferences(value).widgets.length, 6);
  const settings = monitorPreferences({ widgets: [null, {}, { id: "cpu", showApplet: "false", showGraph: false }, { id: "cpu", showGraph: true }, { id: "unknown" }] });
  assert.equal(settings.widgets.length, 6); assert.equal(settings.widgets[0].showApplet, true); assert.equal(settings.widgets[0].showGraph, false);
  assert.deepEqual(monitorPreferences({ metrics: ["network", "network", "unknown"] }).metrics, ["network"]);
  const defaults = monitorPreferences({}, { appletDefaults: ["cpu", "memory"] });
  assert.deepEqual(defaults.widgets.filter(item => item.showApplet).map(item => item.id), defaults.metrics);
});

test("production monitor applet and popup share saved identity/order normalization", () => {
  const previous = globalThis.localStorage;
  const saved = JSON.stringify({ widgets: [{ id: "memory", showApplet: true }, { id: "cpu", showApplet: true }], intervalMs: -1 });
  let reads = 0;
  globalThis.localStorage = { getItem: () => { reads++; return saved; }, setItem: () => assert.fail("Read must not mutate preferences") };
  try {
    const popup = Object.create(SystemMonitorOverlay.prototype); popup.t = key => key;
    const applet = Object.create(SystemMonitorApplet.prototype);
    assert.deepEqual(popup.loadSettings().widgets, applet.loadSettings().widgets);
    assert.deepEqual(popup.loadSettings().metrics, applet.loadSettings().metrics);
    assert.equal(applet.loadSettings().intervalMs, 2000); assert.ok(reads > 0);
  } finally { globalThis.localStorage = previous; }
});

test("production monitor tab rendering binds shared commands and releases rerendered nodes", async () => {
  const element = () => ({ isConnected: true, dataset: {}, disabled: false, children: [], listeners: new Map(),
    appendChild(child) { this.children.push(child); }, replaceChildren() { this.children = []; },
    contains(child) { return this === child || this.children.some(item => item.contains(child)); },
    getAttribute() { return null; }, setAttribute() {},
    addEventListener(name, callback) { this.listeners.set(name, callback); }, removeEventListener(name) { this.listeners.delete(name); },
    querySelector() { if (!this.queryChild) { this.queryChild = element(); this.children.push(this.queryChild); } return this.queryChild; } });
  const owner = monitorOwner();
  const target = { requestId: "owned", generation: 1 };
  owner.config = { readTransientTarget: () => target };
  owner.active = true; owner.activeTab = "performance"; owner.element = element();
  owner.t = key => key; owner.el = () => element();
  owner.renderPerformanceTab = () => {}; owner.renderCustomizeTab = () => {};
  owner.initializeCapabilities();
  try {
    for (let index = 0; index < 100; index++) owner.renderContent();
    assert.equal(owner._commandBindings.size, 3, "Old tabs/header must not accumulate subscriptions");
    const tab = owner.element.children[1].children.find(item => item.dataset.monitorView === "customize");
    assert.equal(tab.dataset.command, "desktop.monitor.view.select");
    tab.listeners.get("click")({ preventDefault() {} });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(owner.activeTab, "customize");
    assert.equal(tab.listeners.has("click"), false, "Detached tab binding must be removed");
    assert.equal(owner._commandBindings.size, 3);
    let launched = 0, closed = 0;
    owner.rpc = async method => method.endsWith("launchApp")
      ? (launched++, { success: true, windowInstanceId: "shared-task" })
      : [{ appId: "org.appmage.TaskManager", windowInstanceId: "shared-task", id: 42, nativeIncarnation: "native-1" }];
    owner.config.requestClose = async expected => { assert.equal(expected.requestId, target.requestId); closed++; owner.active = false; };
    const launchButton = owner.element.children[0].querySelector("#btn-launch-taskmgr");
    assert.equal(launchButton.dataset.command, "desktop.monitor.task-manager.open");
    launchButton.listeners.get("click")({ preventDefault() {} });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(launched, 1); assert.equal(closed, 1, "Mounted human button must use the shared verified launch executor");
  } finally { owner.releaseCommandBindings(); owner.applicationContract.destroy(); }
});

test("monitor Task Manager launch observes exact window before scoped dismissal and verifies native incarnation", async () => {
  let target = { requestId: "owned", generation: 1 };
  const win = { appId: "org.appmage.TaskManager", windowInstanceId: "shared-task", id: 42, nativeIncarnation: "native-1" };
  let windows = [win], closes = 0, launches = 0;
  const owner = Object.assign(monitorOwner(), { active: true, element: { isConnected: true }, config: {
    readTransientTarget: () => target,
    requestClose: async expected => { assert.deepEqual({ requestId: expected.requestId, generation: expected.generation }, target); closes++; owner.active = false; }
  }, rpc: async method => {
    if (method === "DesktopAppRegistryRpc.launchApp") { launches++; return { success: true, windowInstanceId: win.windowInstanceId }; }
    return windows;
  } });
  const contract = owner.initializeCapabilities();
  try {
    const result = await contract.execute("desktop.monitor.task-manager.open", { target });
    assert.equal(result.verification.passed, true); assert.equal(closes, 1); assert.equal(launches, 1);
    const command = contract.commands.get("desktop.monitor.task-manager.open");
    windows = [{ ...win, nativeIncarnation: "replacement" }];
    await assert.rejects(command.verify({}, result.result), { code: "STALE_TARGET" });
    windows = [win, { ...win }];
    await assert.rejects(command.verify({}, result.result), { code: "AMBIGUOUS_TARGET" });
    windows = []; assert.equal((await command.verify({}, result.result)).passed, false);
    owner.active = true; windows = [win];
    owner.rpc = async method => { if (method.endsWith("launchApp")) { target = { requestId: "replacement", generation: 2 }; return { success: true, windowInstanceId: win.windowInstanceId }; } return windows; };
    await assert.rejects(contract.execute("desktop.monitor.task-manager.open", { target: { requestId: "owned", generation: 1 } }), { code: "STALE_TARGET" });
    assert.equal(closes, 1, "A replacement popup must not be dismissed");
    owner.rpc = async () => ({ success: false });
    await assert.rejects(contract.execute("desktop.monitor.task-manager.open", { target }), { code: "VERIFICATION_FAILED" });
    assert.equal(closes, 1, "A failed launch must not dismiss the popup");
    const cancelled = new AbortController(); cancelled.abort();
    await assert.rejects(contract.execute("desktop.monitor.task-manager.open", { target }, { signal: cancelled.signal }), { code: "CANCELLED" });
    assert.equal(closes, 1, "Cancellation must not dismiss any popup");
  } finally { contract.destroy(); }
});

test("monitor navigation uses exact popup identity and verifies shared internal view", async () => {
  const owner = monitorOwner();
  let target = { requestId: "owned", generation: 1 };
  owner.config = { readTransientTarget: () => target };
  owner.active = true; owner.element = { isConnected: true }; owner.activeTab = "performance";
  let renders = 0; owner.renderContent = () => { renders++; };
  owner.initializeCapabilities();
  try {
    const result = await owner.applicationContract.execute("desktop.monitor.view.select", { target, view: "customize" });
    assert.equal(result.verification.passed, true); assert.equal(owner.activeTab, "customize"); assert.equal(renders, 1);
    await assert.rejects(owner.applicationContract.execute("desktop.monitor.view.select", { target: { ...target, generation: 2 }, view: "performance" }), { code: "STALE_TARGET" });
    await assert.rejects(owner.applicationContract.execute("desktop.monitor.view.select", { target, view: "unknown" }), { code: "INVALID_COMMAND_INPUT" });
    owner.active = false;
    await assert.rejects(owner.applicationContract.execute("desktop.monitor.view.select", { target, view: "performance" }), { code: "CONTROL_NOT_ACTIONABLE" });
  } finally { owner.applicationContract.destroy(); }
});

test("monitor state excludes arbitrary snapshot and stored widget fields", () => {
  const owner = Object.assign(monitorOwner(), { active: true, element: { isConnected: true }, config: { readTransientTarget: () => ({ requestId: "owned", generation: 1 }) }, activeTab: "performance",
    lastSnapshot: { summary: { cpuUsage: 3, memory: { usedBytes: 10, totalBytes: 20 }, secret: "private" }, processes: [{ name: "private" }] },
    settings: { widgets: [{ id: "cpu", showApplet: true, showGraph: true, label: "private" }, { id: "unknown", label: "private" }], secret: "private" } });
  owner.initializeCapabilities();
  const state = owner.monitorState();
  assert.equal(JSON.stringify(state).includes("private"), false);
  assert.equal(state.cpuUsage, 3); assert.deepEqual(state.widgets, [{ id: "cpu", showApplet: true, showGraph: true }]);
  owner.lastSnapshot.summary.cpuUsage = Infinity;
  assert.equal(owner.monitorState().cpuUsage, null);
});

test("late subscription replies cannot revive an inactive or replaced monitor", async () => {
  const owner = Object.create(SystemMonitorOverlay.prototype);
  owner.active = true; owner._subscriptionGeneration = 1; owner.settings = { intervalMs: 2000 };
  let resolve, snapshots = 0;
  owner.rpc = () => new Promise(done => { resolve = done; });
  owner.onSnapshot = () => { snapshots++; };
  owner.subscribe(); owner._subscriptionGeneration = 2;
  resolve({ summary: {} }); await new Promise(done => setImmediate(done));
  assert.equal(snapshots, 0);
  owner.subscribe(); owner.active = false;
  resolve({ summary: {} }); await new Promise(done => setImmediate(done));
  assert.equal(snapshots, 0);
});
