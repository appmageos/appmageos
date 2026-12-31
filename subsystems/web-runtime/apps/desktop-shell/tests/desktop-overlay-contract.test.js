import test from "node:test";
import assert from "node:assert/strict";
import { ApplicationContract } from "../../system-ui-server/src/client/core/ApplicationContract.js";
import { OsSystemOverlay } from "../src/client/components/overlays/OsSystemOverlay.js";
import { createCanvasFixture } from "./helpers/desktop-canvas-fixture.js";
import { advanceWidgetTimer, clockWeatherPlace } from "../src/client/DesktopWidgetModel.js";
import { OsDesktopCanvas } from "../src/client/components/desktop/OsDesktopCanvas.js";
import { OsQuickSettings } from "../src/client/components/overlays/OsQuickSettings.js";
import { OsAppLauncher } from "../src/client/components/overlays/OsAppLauncher.js";
import { OsDesktopPanel } from "../src/client/components/panel/OsDesktopPanel.js";

test("shared panel overlay model returns native identity and preserves strict errors", async () => {
  const prior = globalThis.localStorage;
  globalThis.localStorage = { setItem() {} };
  const owner = Object.create(OsDesktopPanel.prototype);
  Object.defineProperty(owner, "log", { value: { error() {} } });
  Object.assign(owner, { panelSettings: { layout: {} }, panelContext: { position: "top" }, panelId: "top", updateAppletHighlights() {} });
  try {
    owner.rpc = async () => ({ success: true, requestId: "request", generation: 3 });
    assert.deepEqual(await owner.openShellOverlay("launcher", { strict: true }), { success: true, requestId: "request", generation: 3, operation: "open", component: "launcher" });
    owner.isOverlayActive = false;
    owner.rpc = async () => { throw Object.assign(new Error("Unavailable"), { code: "UNAVAILABLE" }); };
    await assert.rejects(owner.openShellOverlay("quick", { strict: true }), { code: "UNAVAILABLE" });
    owner.isOverlayActive = false;
    assert.deepEqual(await owner.openShellOverlay("quick"), { success: false, code: "UNAVAILABLE" });
  } finally { globalThis.localStorage = prior; }
});

test("panel semantic toggle verifies exact transient state and rejects host replacement", async () => {
  const host = { surface: "shell:system_overlay", controllerInstanceId: "host", generation: 3 };
  let actual = { activeComponent: "quick", target: { requestId: "r", generation: 7 }, transitioning: false };
  let replaced = false;
  const owner = {
    openShellOverlay: async (_component, options) => { assert.equal(options.strict, true); return { success: true, operation: "open", component: "quick", requestId: "r", generation: 7 }; },
    rpc: async (method, params) => {
      if (method === "UiControllerRpc.resolveTarget") return host;
      assert.equal(method, "UiControllerRpc.executeSemantic");
      assert.deepEqual(params.target, host);
      return { ok: true, results: [{ ok: true, value: { after: { ...host, generation: replaced ? 4 : 3 }, result: { value: actual } } }] };
    }
  };
  const panel = Object.assign(new OsDesktopPanel({ panelId: "fixture" }), owner);
  const contract = panel.initializeCapabilities();
  assert.equal((await contract.execute("desktop.panel.overlay.toggle", { component: "quick" })).verification.passed, true);
  replaced = true;
  await assert.rejects(contract.execute("desktop.panel.overlay.toggle", { component: "quick" }), { code: "STALE_TARGET" });
});

test("panel verification gives a healthy slow read its remaining budget without replaying open", async () => {
  const host = { surface: "shell:system_overlay", controllerInstanceId: "owned-overlay", generation: 3 };
  const panel = new OsDesktopPanel({ panelId: "budget-test" });
  let opens = 0, reads = 0;
  panel.openShellOverlay = async () => { opens++; return { operation: "open", component: "cloudsync", requestId: "owned", generation: 7 }; };
  panel.rpc = async (method, params) => {
    if (method === "UiControllerRpc.resolveTarget") return host;
    assert.deepEqual(params.target, host); reads++;
    assert.ok(params.timeout <= 3000, "Never exceed the existing verification budget");
    return await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { clearTimeout(delivery); reject(Object.assign(new Error("Healthy read was cut short"), { code: "TIMEOUT" })); }, params.timeout);
      const delivery = setTimeout(() => { clearTimeout(timeout); resolve({ ok: true, results: [{ ok: true, value: {
        after: host, result: { value: { activeComponent: "cloudsync", target: { requestId: "owned", generation: 7 }, transitioning: false } }
      } }] }); }, 1100);
    });
  };
  const contract = panel.initializeCapabilities();
  try { assert.equal((await contract.execute("desktop.panel.overlay.toggle", { component: "cloudsync" })).verification.passed, true); }
  finally { contract.destroy(); }
  assert.equal(opens, 1); assert.equal(reads, 1);
});

test("older panel RPC failure cannot roll back a newer overlay", async () => {
  const prior = globalThis.localStorage;
  globalThis.localStorage = { setItem() {} };
  const owner = Object.create(OsDesktopPanel.prototype);
  Object.defineProperty(owner, "log", { value: { error() {} } });
  Object.assign(owner, { panelSettings: { layout: {} }, panelContext: { position: "top" }, panelId: "top", updateAppletHighlights() {} });
  let rejectOld;
  owner.rpc = async (_method, params) => params.component === "quick" ? await new Promise((_resolve, reject) => { rejectOld = reject; }) : { success: true, requestId: "new", generation: 2 };
  try {
    const old = owner.openShellOverlay("quick", { strict: true });
    await owner.openShellOverlay("launcher", { strict: true });
    rejectOld(Object.assign(new Error("Unavailable"), { code: "UNAVAILABLE" }));
    await assert.rejects(old, { code: "UNAVAILABLE" });
    assert.equal(owner.activeOverlayName, "launcher");
    assert.equal(owner.isOverlayActive, true);
  } finally { globalThis.localStorage = prior; }
});

test("widget rendering does not mutate persisted geometry before a user layout operation", () => {
  const owner = createCanvasFixture();
  owner.getDesktopWorkArea = () => ({ left: 0, top: 0, right: 800, bottom: 600 });
  owner.el = () => { throw new Error("owned-render-stop"); };
  const widget = { id: "owned", type: "clock", workspace: "0,0", x: 1400, y: 1000, w: 440, h: 200, custom: { preserved: true } };
  const before = structuredClone(widget);
  assert.throws(() => owner.createWidget(widget), /owned-render-stop/);
  assert.deepEqual(widget, before);
});

test("Calendar and Quick Links render defaults never change stored widget records", async () => {
  // words only: the fixture has no translations
  const owner = createCanvasFixture({ t: value => value });
  const calendar = { id: "owned-calendar", type: "calendar" };
  const before = structuredClone(calendar);
  const handlers = new Map(); let view, saves = 0;
  owner.calendarMarkup = input => { view = input; return "calendar"; };
  owner.saveLayout = () => saves++;
  owner.currentWorkspaceKey = "0,0"; owner.layout = { widgets: [calendar] };
  owner.isOnCurrentWorkspace = () => true;
  let saved;
  owner.flushLayout = async () => { saves++; saved = structuredClone(owner.layout); };
  owner.rpc = async () => saved;
  const contract = owner.initializeCapabilities();
  const elements = new Map();
  const body = { dataset: {}, contains: element => [...elements.values()].includes(element), querySelector: selector => {
    if (!elements.has(selector)) elements.set(selector, { dataset: {}, addEventListener: (_event, handler) => handlers.set(selector, handler), removeEventListener() {} });
    return elements.get(selector);
  }, querySelectorAll: () => [] };
  try {
  owner.renderCalendarWidget(body, calendar, new Date(2026, 0, 15));
  assert.deepEqual(calendar, before); assert.equal(saves, 0);
  assert.equal(view.viewYear, 2026); assert.equal(view.viewMonth, 0); assert.equal(view.selectedDate, "2026-01-15");
  handlers.get("[data-calendar-prev]")({});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calendar.viewMonth, 11); assert.equal(calendar.viewYear, 2025); assert.equal(saves, 1);
  assert.equal(Object.hasOwn(calendar, "selectedDate"), false);
  const links = { id: "owned-links", type: "quicklinks" };
  const linksBefore = structuredClone(links);
  owner.renderQuickLinksWidget({ dataset: {}, querySelectorAll: () => [] }, links);
  assert.deepEqual(links, linksBefore); assert.equal(saves, 1);
  } finally { owner.releaseCommandBindings(body); contract.destroy(); }
});

test("automatic overlap presentation does not save or mutate existing records", () => {
  const owner = createCanvasFixture();
  const card = { dataset: { widgetId: "same" }, style: { left: "40px", top: "40px" } };
  owner.layout = { widgets: [{ id: "same", workspace: "other", x: 1, y: 1 }, { id: "same", workspace: "current", x: 40, y: 40 }], positions: {} };
  const before = structuredClone(owner.layout);
  owner.element = { querySelectorAll: () => [card] };
  owner.findAvailablePoint = () => ({ x: 80, y: 80 });
  let saves = 0; owner.saveLayout = () => saves++;
  owner.resolveWidgetOverlaps();
  assert.deepEqual(owner.layout, before);
  assert.equal(card.style.left, "80px");
  assert.equal(saves, 0);
});

test("Clock weather refresh is runtime-only and preserves zero coordinates/configuration", async () => {
  const owner = createCanvasFixture();
  const clock = { id: "owned-clock", type: "clock", showWeather: true, latitude: 0, longitude: 0, location: "Fixture", weather: { temperature: 10 } };
  const before = structuredClone(clock);
  const body = { dataset: {} };
  owner.element = { querySelector: () => body }; owner.layout = { widgets: [clock] };
  Object.defineProperty(owner, "log", { value: { warn() {} } });
  let rendered = 0; owner.renderClockWidget = () => rendered++;
  let requested;
  // The widget reads the OS weather source (WeatherRpc.current), never a weather service itself.
  owner.rpc = async (method, params) => { if (method !== "WeatherRpc.current") throw new Error(`unexpected ${method}`); requested = params; return { ok: true, source: "open-meteo", current: { temperature_2m: 20, apparent_temperature: 19, wind_speed_10m: 4 } }; };
  {
    await owner.refreshRemoteWidgets();
    assert.deepEqual(clock, before); assert.deepEqual(requested, { latitude: 0, longitude: 0 });
    assert.deepEqual(owner.readClockWeather(clock), { temperature: 20, apparent: 19, wind: 4 });
    assert.equal(rendered, 1);
    clock.latitude = 1;
    assert.deepEqual(owner.readClockWeather(clock), before.weather, "Old location's sample must not follow new configuration");
    assert.equal(clockWeatherPlace({ latitude: null, longitude: Infinity }), null, "no place is made up");
  }
});

test("Clock weather rejects removed/configuration-stale and malformed responses", async () => {
  for (const change of ["removed", "changed", "malformed"]) {
    const owner = createCanvasFixture();
    const clock = { id: "owned-clock", type: "clock", showWeather: true, latitude: 1, longitude: 2 };
    owner.layout = { widgets: [clock] }; owner.element = { querySelector: () => ({ dataset: {} }) };
    Object.defineProperty(owner, "log", { value: { warn() {} } });
    let shown = 0; owner.renderClockWidget = () => { shown += 1; };
    let asked = 0;
    owner.rpc = async (method) => { if (method !== "WeatherRpc.current") throw new Error(`unexpected ${method}`); asked += 1; if (change === "removed") owner.layout.widgets = []; if (change === "changed") clock.latitude = 3;
      return { ok: true, current: { temperature_2m: change === "malformed" ? "bad" : 20, apparent_temperature: 19, wind_speed_10m: 4 } }; };
    await owner.refreshRemoteWidgets(); 
    // Another place chosen meanwhile is asked for itself; an unusable answer is told, never shown as weather.
    assert.equal(asked, change === "changed" ? 2 : 1); assert.equal(shown, change === "removed" ? 0 : 1);
    assert.equal(owner._clockWeatherSamples?.get(clock)?.contextKey, change === "changed" ? "3,2" : undefined);
    assert.equal(Boolean(owner._clockWeatherProblems?.get(clock)), change === "malformed");
    assert.equal(Object.hasOwn(clock, "weather"), false);
  }
});

test("Launcher grid human bindings use the component executor and remain bounded across rerenders", async () => {
  const owner = new OsAppLauncher({});
  const nodes = [];
  const grid = { classList: { remove() {} }, contains: node => nodes.includes(node), appendChild: node => nodes.push(node) };
  Object.defineProperty(grid, "innerHTML", { set() { nodes.length = 0; } });
  owner.root = { isConnected: true, querySelector: selector => selector === ".os-launcher-grid" ? grid : null };
  Object.assign(owner, { config: {}, active: true, searchQuery: "", activeCategory: "All", _resultRevision: 7,
    selectedIndex: -1, apps: [{ id: "app-a", name: "A" }, { id: "app-b", name: "B" }],
    t: value => value, escapeHtml: value => value, renderAppIcon: () => "" });
  owner.button = () => {
    const handlers = new Map();
    return { dataset: {}, isConnected: true, disabled: false, handlers,
      addEventListener: (event, handler) => handlers.set(event, handler), removeEventListener: event => handlers.delete(event),
      setAttribute() {}, getAttribute() {}, classList: { add() {} } };
  };
  const launched = [];
  owner.handleLaunch = async app => { launched.push(app.id); return { windowInstanceId: "w", mode: "component" }; };
  owner.rpc = async () => [{ appId: "app-a", windowInstanceId: "w" }];
  owner.initializeCapabilities();
  for (let i = 0; i < 100; i++) owner.filterAndRenderApps(owner.root);
  assert.equal(owner._commandBindings.size, 2);
  assert.equal(owner.applicationContract.listeners.size, 2);
  nodes[0].handlers.get("click")({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(launched, ["app-a"]);
  owner.releaseCommandBindings(grid);
  assert.equal(owner._commandBindings.size, 0);
  assert.equal(owner.applicationContract.listeners.size, 0);
});

test("Launcher grid activation locks revision and verifies exact tracked launch identity", async () => {
  let launches = 0;
  const owner = Object.assign(new OsAppLauncher({}), { active: true, root: { isConnected: true }, _resultRevision: 4,
    searchQuery: "", filteredApps: [{ id: "app" }],
    handleLaunch: async (_app, options) => { assert.equal(options.strict, true); launches++; return { success: true, mode: "component", windowInstanceId: "w" }; },
    rpc: async () => [{ appId: "app", windowInstanceId: "w" }] });
  const command = owner.initializeCapabilities().commands.get("desktop.launcher.app.activate");
  const context = { signal: new AbortController().signal };
  await assert.rejects(command.execute({ appId: "app", revision: 3 }, context), { code: "STALE_TARGET" });
  await assert.rejects(command.execute({ appId: "missing", revision: 4 }, context), { code: "TARGET_NOT_FOUND" });
  assert.equal(launches, 0);
  const result = await command.execute({ appId: "app", revision: 4 }, context);
  assert.equal((await command.verify({ appId: "app" }, result)).passed, true);
  owner.rpc = async () => [{ appId: "app", windowInstanceId: "other" }];
  assert.equal((await command.verify({ appId: "app" }, result)).passed, false);
  assert.equal((await command.verify({ appId: "app" }, { windowInstanceId: null })).passed, false);
});

test("Launcher preserves human error handling but propagates strict action failures", async () => {
  const prior = globalThis.window;
  globalThis.window = { webkit: { messageHandlers: { overlay: { postMessage() {} } } } };
  const owner = Object.create(OsAppLauncher.prototype);
  Object.defineProperty(owner, "log", { value: { info() {}, error() {} } });
  try {
    owner.rpc = async () => { throw Object.assign(new Error("backend unavailable"), { code: "UNAVAILABLE" }); };
    assert.deepEqual(await owner.handleLaunch({ id: "app" }), { success: false, code: "UNAVAILABLE" });
    await assert.rejects(owner.handleLaunch({ id: "app" }, { strict: true }), { code: "UNAVAILABLE" });
    await assert.rejects(owner.handleOmniAction({ id: "item" }, "default", { strict: true }), { code: "UNAVAILABLE" });
    owner.rpc = async () => ({ success: false });
    await assert.rejects(owner.handleLaunch({ id: "app" }, { strict: true }), { code: "LAUNCH_FAILED" });
    await assert.rejects(owner.handleOmniAction({ id: "item" }, "default", { strict: true }), { code: "ACTION_FAILED" });
    owner.rpc = async () => ({ action: "provider-specific", value: "owned" });
    assert.deepEqual(await owner.handleOmniAction({ id: "item" }, "default", { strict: true }), { action: "provider-specific", value: "owned" });
  } finally { globalThis.window = prior; }
});

test("launcher retains its popup and exposes typed failure when clipboard permission is denied", async () => {
  const prior = globalThis.window, navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  let closes = 0;
  globalThis.window = { webkit: { messageHandlers: { overlay: { postMessage() { closes++; } } } } };
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { clipboard: { writeText: async () => { throw new Error("owned denial"); } } } });
  const owner = Object.create(OsAppLauncher.prototype);
  const alert = { hidden: true, textContent: "" };
  owner.root = { isConnected: true, querySelector: () => alert }; owner.t = value => value;
  Object.defineProperty(owner, "log", { value: { info() {}, error() {} } });
  owner.rpc = async () => ({ success: true, action: "clipboard-copy", text: "Owned text" });
  try {
    assert.deepEqual(await owner.handleOmniAction({ id: "owned" }), { success: false, code: "CLIPBOARD_DENIED" });
    assert.equal(closes, 0); assert.equal(owner.actionError, "CLIPBOARD_DENIED");
    assert.equal(alert.hidden, false); assert.equal(alert.textContent, "Operation failed");
    await assert.rejects(owner.handleOmniAction({ id: "owned" }, "copy", { strict: true }), { code: "CLIPBOARD_DENIED" });
    owner.rpc = async () => ({ success: false });
    assert.deepEqual(await owner.handleOmniAction({ id: "owned" }), { success: false, code: "ACTION_FAILED" });
    assert.equal(closes, 0);
  } finally {
    globalThis.window = prior;
    if (navigatorDescriptor) Object.defineProperty(globalThis, "navigator", navigatorDescriptor); else delete globalThis.navigator;
  }
});

const launcherOwner = rpc => Object.assign(new OsAppLauncher({}), {
  active: true, apps: [], filteredApps: [], omniResults: [], omniCategories: [], searchQuery: "", activeCategory: "All",
  selectedItemId: null, selectedIndex: -1, _searchGeneration: 0, _resultRevision: 0,
  root: { isConnected: true, querySelector: () => null }, rpc, _log: { error() {} },
  t: String, showSpinner() {}, hideSpinner() {}, filterAndRenderApps() {}, rebuildCategoryTabs() {}, buildCategoryTabs: () => ["All", "Utilities"]
});

function widgetLifecycleOwner() {
  let saved;
  const owner = Object.assign(createCanvasFixture(), {
    layout: { widgets: [{ id: "original", type: "clock", workspace: "0,0" }] },
    currentWorkspaceKey: "0,0", installedWidgetTypes: new Set(["clock"]),
    applicationContract: new ApplicationContract(),
    commitWidget(type, _keep, id) { this.layout.widgets.push({ id, type, workspace: this.currentWorkspaceKey }); return Promise.resolve(); },
    removeWidgetById(id) { this.layout.widgets = this.layout.widgets.filter(item => item.id !== id); return Promise.resolve(); },
    rpc: async (method, input) => {
      if (method.endsWith("saveSettings")) { saved = structuredClone(input.settings); return true; }
      return structuredClone(saved);
    }
  });
  return owner;
}

test("widget lifecycle uses exact workspace/identity and persisted membership verification", async () => {
  const owner = widgetLifecycleOwner();
  owner.initializeCapabilities();
  const result = await owner.applicationContract.execute("desktop.widget.create", { type: "clock", workspace: "0,0", widgetId: "created" });
  assert.equal(result.result.widgetId, "created"); assert.equal(result.verification.passed, true);
  const removed = await owner.applicationContract.execute("desktop.widget.remove", { widgetId: "created", workspace: "0,0" });
  assert.equal(removed.verification.passed, true);
  assert.equal(owner.layout.widgets[0].id, "original");
  await assert.rejects(owner.createWorkspaceWidget({ type: "clock", workspace: "0,0", widgetId: "original" }), { code: "TARGET_ALREADY_EXISTS" });
  await assert.rejects(owner.createWorkspaceWidget({ type: "clock", workspace: "0,0", widgetId: "../bad" }), { code: "INVALID_COMMAND_INPUT" });
  await assert.rejects(owner.createWorkspaceWidget({ type: "clock", workspace: "1,0" }), { code: "STALE_TARGET" });
  await assert.rejects(owner.createWorkspaceWidget({ type: "timer", workspace: "0,0" }), { code: "CONTROL_NOT_ACTIONABLE" });
  await assert.rejects(owner.removeWorkspaceWidget({ widgetId: "missing", workspace: "0,0" }), { code: "TARGET_NOT_FOUND" });
});

test("widget lifecycle does not turn persistence errors or false readback into success", async () => {
  const owner = widgetLifecycleOwner();
  owner.initializeCapabilities();
  owner.rpc = async () => { throw new Error("layout save failed"); };
  await assert.rejects(owner.applicationContract.execute("desktop.widget.create", { type: "clock", workspace: "0,0", widgetId: "created" }), /layout save failed/);
  assert.equal(owner.layout.widgets.some(item => item.id === "original"), true);
  owner.rpc = async () => ({ widgets: [] });
  assert.equal((await owner.verifyWidgetMembership("created", true)).passed, false);
});

test("launcher owns an independent component scope through the actual single-config construction path", () => {
  const contract = new ApplicationContract();
  const owner = new OsAppLauncher({ applicationContract: contract });
  owner.initializeCapabilities();
  assert.notEqual(owner.applicationContract, contract);
  assert.equal(owner.applicationContract.commands.has("desktop.launcher.search.set"), true);
  assert.equal(owner.applicationContract.commands.has("desktop.launcher.category.select"), true);
  assert.equal(contract.commands.size, 0);
});

test("launcher fields verify settled searches, expose bounded metadata and reject query failures", async () => {
  const owner = launcherOwner(async () => ({ results: [{ id: "r1", title: "Terminal", providerId: "apps", private: [], payload: { token: "secret" } }], categories: [] }));
  owner.initializeCapabilities();
  const outcome = await owner.applicationContract.execute("desktop.launcher.search.set", { query: " Terminal " });
  assert.equal(outcome.verification.passed, true);
  const state = owner.applicationContract.read("desktop.launcher.state").value;
  assert.equal(state.query, "terminal"); assert.equal(state.results[0].id, "r1");
  assert.equal(JSON.stringify(state).includes("secret"), false);
  await owner.applicationContract.execute("desktop.launcher.category.select", { category: "Utilities" });
  await assert.rejects(owner.applicationContract.execute("desktop.launcher.category.select", { category: "invented" }), { code: "TARGET_NOT_FOUND" });
  owner.rpc = async () => { throw new Error("query unavailable"); };
  await assert.rejects(owner.applicationContract.execute("desktop.launcher.search.set", { query: "bad" }), /query unavailable/);
  assert.equal(owner.isSearching, false); assert.equal(owner.searchError, "QUERY_FAILED");
});

test("same-query replacement and dismissed launcher search cannot publish late results", async () => {
  let release;
  const owner = launcherOwner(async () => new Promise(resolve => { release = resolve; }));
  const pending = owner.onSearchInput("same", { strict: true });
  owner._searchGeneration++; owner.omniResults = [{ id: "current" }];
  release({ results: [{ id: "stale" }] });
  await assert.rejects(pending, { code: "STALE_TARGET" });
  assert.equal(owner.omniResults[0].id, "current");
  const dismissed = owner.onSearchInput("other", { strict: true });
  owner.active = false; release({ results: [{ id: "stale-again" }] });
  await assert.rejects(dismissed, { code: "STALE_TARGET" });
  assert.equal(owner.omniResults[0].id, "current");
});

test("launcher streamed results reject another query or a dismissed surface", async () => {
  let asked;
  const owner = launcherOwner(async (_method, params) => { asked = params; return { results: [], pending: ["files"], failed: [] }; });
  await owner.onSearchInput("current");
  const revision = owner._resultRevision;
  owner.handleStreamUpdate({ searchId: "another", query: "previous", items: [{ id: "old" }] });
  assert.equal(owner.omniResults.length, 0);
  owner.handleStreamUpdate({ searchId: asked.searchId, query: "current", items: [{ id: "new", private: [] }] });
  assert.equal(owner.omniResults[0].id, "new");
  assert.equal(owner._resultRevision, revision + 1);
  owner.active = false;
  owner.handleStreamUpdate({ searchId: asked.searchId, query: "current", items: [{ id: "after-dismiss" }] });
  assert.equal(owner.omniResults.length, 1);
  owner._run.cancel();
});

test("Quick Settings async navigation rejects a scan after dismissal", async () => {
  let release;
  const owner = Object.assign(Object.create(OsQuickSettings.prototype), { active: true,
    resetToMainView() { this._quickViewGeneration = (this._quickViewGeneration || 0) + 1; },
    showWifiView: async assertCurrent => { await new Promise(resolve => { release = resolve; }); assertCurrent(); }
  });
  const pending = owner.selectQuickView("wifi");
  owner.active = false; owner.resetToMainView(); release();
  await assert.rejects(pending, { code: "STALE_TARGET" });
});

test("Quick Settings human navigation binds semantic IDs to the same verified command", async () => {
  let view = "main";
  let descriptor;
  const events = new Map();
  const attrs = new Map();
  const element = { dataset: {}, title: "Session & Power", isConnected: true, disabled: false,
    addEventListener: (name, callback) => events.set(name, callback),
    removeEventListener: (name, callback) => { if (events.get(name) === callback) events.delete(name); },
    setAttribute: (name, value) => attrs.set(name, value), getAttribute: name => attrs.get(name) };
  const owner = Object.assign(new OsQuickSettings({}), { active: true, container: { isConnected: true },
    showPowerView() {}, t: value => value, _commandBindings: new Map(),
    registerAgentControl(_element, value) { descriptor = value; return () => {}; },
    readAgentView: () => ({ active: true, view }), selectQuickView: async selected => { view = selected; } });
  owner.initializeCapabilities();
  owner.bindQuickNavigation(element, "power");
  assert.equal(descriptor.id, "desktop.quick.view.power");
  events.get("click")({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(view, "power");
  events.get("click")({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(view, "main");
  owner.releaseCommandBindings({ contains: node => node === element });
  assert.equal(events.size, 0); assert.equal(owner.applicationContract.listeners.size, 0);
});

test("Quick Settings navigation shares one executor and verifies views without power actions", async () => {
  let view = "main";
  const owner = Object.assign(new OsQuickSettings({}), { active: true, container: { isConnected: true }, readAgentView: () => ({ active: owner.active, view }),
    resetToMainView: () => { view = "main"; }, showPowerView: () => { view = "power"; } });
  const contract = owner.initializeCapabilities();
  owner.selectQuickView = async selected => { view = selected; };
  const outcome = await contract.execute("desktop.quick.view.select", { view: "power" });
  assert.equal(outcome.verification.passed, true);
  assert.equal(contract.read("desktop.quick.state").value.view, "power");
  await contract.execute("desktop.quick.view.select", { view: "main" });
  assert.equal(view, "main");
  await assert.rejects(contract.execute("desktop.quick.view.select", { view: "shutdown" }));
  owner.active = false;
  await assert.rejects(contract.execute("desktop.quick.view.select", { view: "power" }), { code: "CONTROL_NOT_ACTIONABLE" });
});

test("timer progression consumes elapsed seconds, never UI refresh count", () => {
  const widget = { timerDuration: 300, timerRemaining: 300, timerRunning: true, _lastTick: 1000 };
  for (const now of [1000, 1100, 1500, 1999]) assert.equal(advanceWidgetTimer(widget, now), false);
  assert.equal(widget.timerRemaining, 300);
  assert.equal(advanceWidgetTimer(widget, 4500), true);
  assert.equal(widget.timerRemaining, 297);
  assert.equal(advanceWidgetTimer(widget, 4999), false);
  assert.equal(advanceWidgetTimer(widget, 301000), true);
  assert.equal(widget.timerRemaining, 0); assert.equal(widget.timerRunning, false);
});

test("timer commands validate exact workspace and values before mutating, then verify real model", async () => {
  const widget = { id: "t1", type: "timer", workspace: "0,0", timerDuration: 300, timerRemaining: 250, timerRunning: false };
  const owner = Object.assign(createCanvasFixture(), { layout: { widgets: [widget] }, workspaceLocalization: true, currentWorkspaceKey: "0,0", saveLayout() {}, rpc: async () => ({ id: "alarm" }), t: value => value });
  owner.initializeCapabilities();
  const target = { widgetId: "t1", workspace: "0,0" };
  const run = (id, input) => owner.applicationContract.execute(`desktop.widget.timer.${id}`, input);
  await assert.rejects(run("duration.set", { ...target, value: 61 }), { code: "INVALID_COMMAND_INPUT" });
  assert.equal(widget.timerDuration, 300);
  const outcome = await run("duration.set", { ...target, value: 600 });
  assert.equal(outcome.verification.passed, true); assert.equal(widget.timerRemaining, 600);
  await run("running.set", { ...target, value: true }); assert.equal(widget.timerRunning, true);
  await run("reset", target); assert.equal(widget.timerRunning, false);
  owner.currentWorkspaceKey = "1,0";
  await assert.rejects(run("running.set", { ...target, value: true }), { code: "STALE_TARGET" });
  assert.equal(widget.timerRunning, false);
});

test("actual timer buttons/slider use the shared commands and dispose replaced bindings", async () => {
  const widget = { id: "timer-ui", type: "timer", workspace: "0,0", timerDuration: 300, timerRemaining: 300, timerRunning: false };
  const errors = [];
  const owner = Object.assign(createCanvasFixture(), { layout: { widgets: [widget] }, workspaceLocalization: true,
    currentWorkspaceKey: "0,0", _commandBindings: new Map(), _log: { warn: (...args) => errors.push(args) }, saveLayout() {}, rpc: async () => ({ id: "alarm", now: Date.now(), countdowns: [{ id: "alarm", dueAt: Date.now() + 300_000 }] }), t: value => value });
  let nodes = new Map();
  const node = () => { const attrs = new Map(); return { dataset: {}, isConnected: true, disabled: false, value: "300", events: new Map(),
    addEventListener(name, listener) { this.events.set(name, listener); }, removeEventListener(name, listener) { if (this.events.get(name) === listener) this.events.delete(name); },
    setAttribute: (key, value) => attrs.set(key, value), getAttribute: key => attrs.get(key) }; };
  const body = { dataset: {}, contains: element => [...nodes.values()].includes(element), querySelector: selector => nodes.get(selector),
    set innerHTML(_html) { nodes = new Map(["[data-timer-start]", "[data-timer-reset]", "input[type=range]"].map(selector => [selector, node()])); } };
  owner.initializeCapabilities();
  owner.renderTimerWidget(body, widget);
  nodes.get("[data-timer-start]").events.get("click")({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(widget.timerRunning, true); assert.equal(widget.timerRemaining, 300);
  const slider = nodes.get("input[type=range]"); slider.value = "600";
  slider.events.get("input")({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(widget.timerDuration, 600); assert.equal(widget.timerRunning, false);
  for (let index = 0; index < 100; index++) { delete body.dataset.renderedTimer; owner.renderTimerWidget(body, widget); }
  assert.equal(owner._commandBindings.size, 3);
  assert.equal(owner.applicationContract.listeners.size, 3);
  assert.deepEqual(errors, []);
});

test("timer scheduler uses timerRunning and bounds handle bookkeeping across reschedules", () => {
  const owner = Object.assign(createCanvasFixture(), {
    timers: [], layout: { widgets: [{ type: "timer", timerRunning: true }] },
    isOnCurrentWorkspace: () => true, refreshWidgets() {}
  });
  try {
    for (let index = 0; index < 100; index++) owner.scheduleWidgetRefresh({});
    assert.equal(owner.timers.length, 1);
    assert.ok(owner._widgetInterval);
    assert.equal(owner._widgetTimeout, null);
    owner.layout.widgets[0].timerRunning = false;
    owner.scheduleWidgetRefresh({});
    assert.equal(owner._widgetInterval, null);
    assert.ok(owner._widgetTimeout);
    assert.equal(owner.timers.length, 1);
  } finally {
    clearInterval(owner._widgetInterval); clearTimeout(owner._widgetTimeout);
  }
});

test("widget discovery separates catalog/installation/workspace and excludes private text", () => {
  const owner = createCanvasFixture({ currentWorkspaceKey: "0,0", installedWidgetTypes: new Set(["notes"]),
    layout: { widgets: [{ id: "note1", type: "notes", workspace: "1,0", text: "private", x: 20, y: 30, w: 240, h: 190 }] },
    isOnCurrentWorkspace: widget => widget.workspace === "0,0" });
  const contract = owner.initializeCapabilities();
  const state = contract.read("desktop.widgets.state").value;
  assert.deepEqual(state.catalog.filter(item => ["notes", "timer"].includes(item.type)), [{ type: "notes", installed: true, favorite: false }, { type: "timer", installed: false, favorite: false }]);
  assert.equal(state.widgets[0].visibleOnWorkspace, false);
  assert.equal(JSON.stringify(state).includes("private"), false);
});

test("panel discovery exposes runtime applet and dock identity without private titles", () => {
  const owner = { panelId: "top-a", currentWorkspaceKey: "0,0", activeWindowId: "w1", panelContext: { position: "top", orientation: "horizontal" },
    applets: new Map([["dock", { element: { isConnected: true }, dockComponent: { pinnedApps: [{ id: "org.appmage.Media", title: "private" }] } }]]),
    lastWindowStates: [{ id: "w1", title: "private" }] };
  const panel = Object.assign(new OsDesktopPanel({ panelId: "fixture" }), owner);
  const contract = panel.initializeCapabilities();
  const state = contract.read("desktop.panel.state").value;
  assert.equal(state.panelId, "top-a");
  assert.deepEqual(state.applets[0].dock.pinnedAppIds, ["org.appmage.Media"]);
  assert.equal(JSON.stringify(state).includes("private"), false);
});

test("overlay discovery is bounded and excludes private transient props", async () => {
  const owner = Object.assign(new OsSystemOverlay({}), { activeOverlay: "launcher", activeTransient: { requestId: "a", generation: 2, props: { password: "secret" } }, containers: { quick: {}, launcher: {} }, instances: { launcher: {} } });
  const contract = owner.initializeCapabilities();
  const { value: state } = contract.read("desktop.overlay.state", {});
  assert.equal(JSON.stringify(state).includes("secret"), false);
  assert.deepEqual(state.target, { requestId: "a", generation: 2 });
  assert.deepEqual(state.components.map(item => item.id), ["launcher", "quick"]);
});

test("dismissal rejects replacements and verifies actual UI closure", async () => {
  let calls = 0;
  const owner = Object.assign(new OsSystemOverlay({}), { activeOverlay: "quick", activeTransient: { requestId: "a", generation: 2 }, closeActiveSurface: async () => { calls++; owner.activeOverlay = null; owner.activeTransient = null; } });
  const contract = owner.initializeCapabilities();
  await assert.rejects(contract.execute("desktop.overlay.dismiss", { requestId: "a", generation: 1 }), { code: "STALE_TARGET" });
  assert.equal(calls, 0);
  const outcome = await contract.execute("desktop.overlay.dismiss", { requestId: "a", generation: 2 });
  assert.equal(outcome.verification.passed, true);
  assert.equal(outcome.result.verificationScope, "ui");
});

test("pending native UI transition cannot dismiss a replacement incarnation", async () => {
  let release;
  const owner = { activeOverlay: "launcher", activeTransient: { requestId: "a", generation: 1 },
    _transitioning: new Promise(resolve => { release = resolve; }), log: { warn() {}, debug() {} } };
  const operation = OsSystemOverlay.prototype.closeActiveSurface.call(owner, { requestId: "a", generation: 1 });
  owner.activeTransient = { requestId: "b", generation: 2 };
  owner._transitioning = null; release();
  await assert.rejects(operation, { code: "STALE_TARGET" });
  assert.equal(owner.activeOverlay, "launcher");
});

test("launcher confirms the exact background launch task independently of window readiness", async () => {
  const task = { id: "task1", metadata: { launchTargetId: "desktop1" }, status: "running" };
  const owner = Object.assign(new OsAppLauncher({}), { active: true, root: { isConnected: true }, _resultRevision: 1,
    searchQuery: "", filteredApps: [{ id: "desktop1" }],
    handleLaunch: async app => ({ success: true, id: app.id, taskId: task.id, mode: "provider" }),
    rpc: async method => { assert.equal(method, "TaskRunnerRpc.listTasks"); return [task]; } });
  const command = owner.initializeCapabilities().commands.get("desktop.launcher.app.activate");
  const input = { appId: "desktop1", revision: 1 };
  const result = await command.execute(input, { signal: new AbortController().signal });
  assert.deepEqual(await command.verify(input, result), { passed: true, scope: "task-admitted", taskId: task.id });
  task.metadata.launchTargetId = "another";
  assert.equal((await command.verify(input, result)).passed, false);
  task.metadata.launchTargetId = input.appId;
  task.status = "failed";
  assert.equal((await command.verify(input, result)).passed, false);
});
