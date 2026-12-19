import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readApp = relative => fs.readFileSync(path.join(appRoot, relative), "utf8");

test("compact surface discovery preserves incarnations and runtime identity without inventories", async () => {
  const { default: Service } = await import("../src/server/services/UiControllerService.js");
  const service = Object.create(Service.prototype);
  service.rawAutomationEnabled = () => false;
  const make = id => ({ surface: "app:media", controllerInstanceId: id, windowInstanceId: id,
    generation: 3, readinessPhase: "ready", currentView: "radio", commands: [{ id: "play" }],
    controls: [{ id: "search" }], tabs: [{ id: "tab" }], menus: { entries: [{ id: "menu" }] } });
  service.clients = new Map([["b", make("b")], ["a", make("a")]]);
  service.externalTargets = new Map([["exp", { ...make("exp"), surface: "experience_overlay",
    sessionId: "session", projectDigest: "digest", entrypoint: "main" }]]);
  const compact = service.surfaces({ detail: "compact" });
  assert.deepEqual(compact.map(item => item.controllerInstanceId), ["a", "b", "exp"]);
  assert.equal(compact[0].generation, 3);
  assert.equal(compact[0].currentView, "radio");
  assert.equal(compact[0].commandCount, 1);
  assert.equal(compact[0].controlCount, 1);
  assert.equal(compact[0].tabCount, 1);
  assert.equal(compact[0].menus.entryCount, 1);
  assert.equal(compact[0].controls, undefined);
  assert.equal(compact[0].commands, undefined);
  assert.equal(compact[2].sessionId, "session");
  assert.equal(compact[2].projectDigest, "digest");
  assert.equal(service.surfaces()[0].controls.length, 1);
  service.clients.clear(); service.externalTargets.clear();
  assert.deepEqual(service.surfaces({ detail: "compact" }), []);
});

test("shared key dispatch supplies xterm legacy codes without inventing Unicode codes", async () => {
  const { UiController } = await import("../src/client/core/UiController.js");
  const prior = { document: globalThis.document, KeyboardEvent: globalThis.KeyboardEvent, getComputedStyle: globalThis.getComputedStyle };
  const events = [];
  const element = { tagName: "TEXTAREA", classList: [], attributes: [], focus() {}, matches: () => false,
    getBoundingClientRect: () => ({ width: 10, height: 10 }), dispatchEvent: event => events.push(event) };
  globalThis.document = { activeElement: element };
  globalThis.getComputedStyle = () => ({ visibility: "visible", display: "block" });
  globalThis.KeyboardEvent = class { constructor(type, init) { this.type = type; Object.assign(this, init); } };
  try {
    const controller = Object.create(UiController.prototype);
    for (const [key, expected] of [["Enter", 13], ["ArrowLeft", 37], ["Escape", 27], ["c", 67], ["F12", 123], ["é", 0]]) {
      events.length = 0;
      await controller.runStep({ action: "key", key, ctrl: key === "c" });
      assert.deepEqual(events.map(event => [event.type, event.keyCode, event.which]), [["keydown", expected, expected], ["keyup", expected, expected]]);
      assert.equal(events[0].cancelable, true);
      assert.equal(events[0].ctrlKey, key === "c");
    }
  } finally { Object.assign(globalThis, prior); }
});

test("shared app tabs expose semantic select/new commands with live verification", async () => {
  const { OsAppShellBase } = await import("../src/client/components/app-shell/OsAppShellBase.js");
  const descriptors = new Map();
  const app = Object.create(OsAppShellBase.prototype);
  app.config = { tabsEnabled: true };
  app.tabs = [{ id: "tab-a" }, { id: "tab-b" }];
  app.activeTabId = "tab-a";
  app.selectTab = id => { app.activeTabId = id; };
  app.uiController = { registerCommand: descriptor => {
    descriptors.set(descriptor.id, descriptor);
    return () => descriptors.delete(descriptor.id);
  } };
  app._agentTabCommandCleanups = [];
  app._addTabCallback = () => { app.tabs.push({ id: "tab-c" }); app.activeTabId = "tab-c"; };

  app.installAgentTabCommands();
  assert.deepEqual([...descriptors.keys()], ["app.tab.pin.set", "app.tabs.close-scope", "app.tab.select", "app.tab.new"]);
  const select = descriptors.get("app.tab.select");
  const selected = select.run("tab-b");
  assert.equal(select.verify("tab-b", selected).passed, true);
  assert.equal(app.activeTabId, "tab-b");
  assert.throws(() => select.run("not-a-tab"), { code: "TAB_NOT_FOUND" });
  const create = descriptors.get("app.tab.new");
  assert.equal(create.disabled(), false);
  const created = await create.run();
  assert.deepEqual(create.verify(null, created), { passed: true, newTabId: "tab-c" });
  for (const cleanup of app._agentTabCommandCleanups) cleanup();
  assert.equal(descriptors.size, 0);
});

test("shared tab metadata is additive and absent without declared tabs", async () => {
  const { OsAppShellBase } = await import("../src/client/components/app-shell/OsAppShellBase.js");
  const app = Object.create(OsAppShellBase.prototype);
  app.config = { tabsEnabled: false };
  app.uiController = { registerCommand: () => { throw new Error("unexpected tab command"); } };
  app._agentTabCommandCleanups = [];
  app.installAgentTabCommands();
  assert.deepEqual(app._agentTabCommandCleanups, []);
});

test("menu refresh replaces only menu commands and preserves app-owned semantic commands", async () => {
  const { OsAppShellBase } = await import("../src/client/components/app-shell/OsAppShellBase.js");
  const commands = new Map();
  const app = Object.create(OsAppShellBase.prototype);
  app.uiController = { commands, registerCommand: descriptor => {
    if (commands.has(descriptor.id)) throw new Error(`duplicate ${descriptor.id}`);
    commands.set(descriptor.id, descriptor);
    return () => commands.delete(descriptor.id);
  } };
  app._agentCommandCleanups = [app.uiController.registerCommand({ id: "office.writer.find-text", run() {} })];
  app._agentMenuCommandCleanups = [];
  app._agentMenuEntries = new Map();
  app._agentMenuRevision = 0;
  app.renderMenu = () => {};
  app.setMenuModel([{ id: "office.menu.first", labelKey: "First", action() {} }]);
  assert.deepEqual([...commands.keys()], ["office.writer.find-text", "office.menu.first"]);
  app.setMenuModel([{ id: "office.menu.second", labelKey: "Second", action() {} }]);
  assert.deepEqual([...commands.keys()], ["office.writer.find-text", "office.menu.second"]);
  let privateCallbackResult = null;
  commands.set("office.writer.find-text", { id: "office.writer.find-text", run: () => ({ safe: true }) });
  app.setMenuModel([{ id: "office.writer.find-text", labelKey: "Find", action: () => ({ attachmentToken: "secret" }) },
    { id: "office.menu.second", labelKey: "Second", action: () => { privateCallbackResult = { attachmentToken: "secret" }; return privateCallbackResult; } }]);
  assert.equal(commands.get("office.writer.find-text").run().safe, true, "component-owned command remains authoritative for a shared menu ID");
  assert.deepEqual(await commands.get("office.menu.second").run(), { dispatched: true }, "menu callback results are not exposed");
  assert.deepEqual(privateCallbackResult, { attachmentToken: "secret" });
  for (const cleanup of [...app._agentCommandCleanups, ...app._agentMenuCommandCleanups]) cleanup();
  assert.equal(commands.size, 0);
});

test("shared live menu tokens honor groups, actionability, and model revision", async () => {
  const { OsAppShellBase } = await import("../src/client/components/app-shell/OsAppShellBase.js");
  const commands = new Map();
  const app = Object.create(OsAppShellBase.prototype);
  app.uiController = { registerCommand: descriptor => {
    commands.set(descriptor.id, descriptor);
    return () => commands.delete(descriptor.id);
  }, register() {} };
  app._agentCommandCleanups = [];
  app._agentMenuCommandCleanups = [];
  app._agentMenuEntries = new Map();
  app._agentMenuRevision = 0;
  app.menuModel = [];
  app.renderMenu = () => {};
  let invoked = 0;
  app.installAgentMenuCommand();
  app.setMenuModel([{ labelKey: "File", items: [
    { labelKey: "New", action: () => { invoked += 1; } },
    { labelKey: "Disabled", disabled: true, action: () => { invoked += 100; } }
  ] }, { labelKey: "Hidden", visible: false, children: [
    { labelKey: "Hidden action", action: () => { invoked += 100; } }
  ] }]);
  const state = app.agentMenuState();
  assert.equal(state.entries.length, 3);
  const newEntry = state.entries.find(entry => entry.name === "New");
  assert.deepEqual(newEntry.path, ["File", "New"]);
  assert.equal(newEntry.enabled, true);
  assert.equal(state.entries.find(entry => entry.name === "Hidden action").visible, false);
  const invoke = commands.get("app.menu.invoke");
  assert.equal(invoke.verify, undefined);
  assert.deepEqual(await invoke.run(newEntry.token), { menuEntryId: newEntry.token, menuRevision: state.revision, dispatched: true });
  assert.equal(invoked, 1);
  await assert.rejects(invoke.run(state.entries.find(entry => entry.name === "Disabled").token), { code: "CONTROL_NOT_ACTIONABLE" });
  await assert.rejects(invoke.run(state.entries.find(entry => entry.name === "Hidden action").token), { code: "CONTROL_NOT_ACTIONABLE" });
  app.setMenuModel([{ labelKey: "Different", action: () => { invoked += 1; } }]);
  await assert.rejects(invoke.run(newEntry.token), { code: "STALE_MENU_ITEM" });
  assert.equal(invoked, 1);
  for (const cleanup of [...app._agentCommandCleanups, ...app._agentMenuCommandCleanups]) cleanup();
});

test("non-app shell controllers become ready only with ApplicationClient readiness", async () => {
  const { installUiController } = await import("../src/client/core/UiController.js");
  const priorWindow = globalThis.window;
  const priorDocument = globalThis.document;
  const fakeWindow = { location: { pathname: "/desktop", search: "" } };
  globalThis.window = fakeWindow;
  globalThis.document = { title: "AppMageOS", readyState: "complete" };
  // ApplicationClient.onReady keeps every callback; page timings and caret follow also
  // register one, so the fake must too (keeping only the last one lost the controller's).
  const readyCallbacks = [];
  try {
    const controller = installUiController({ socket: { connected: false, on() {}, emit() {} }, onReady: callback => { readyCallbacks.push(callback); } });
    assert.equal(controller.readinessPhase, "loading");
    assert.equal(globalThis.document.readyState, "complete");
    for (const callback of readyCallbacks) callback();
    assert.equal(controller.readinessPhase, "ready");
    await Promise.resolve(); // Coalesced registration must finish before removing its DOM.
    clearInterval(controller.registrationTimer);
  } finally {
    if (priorWindow === undefined) delete globalThis.window; else globalThis.window = priorWindow;
    if (priorDocument === undefined) delete globalThis.document; else globalThis.document = priorDocument;
  }
});

test("feature composition publishes one complete registration instead of flooding the native bridge", async () => {
  const { UiController } = await import("../src/client/core/UiController.js");
  const previousWindow = globalThis.window; const previousDocument = globalThis.document;
  globalThis.window = { location: { pathname: "/media", search: "?windowInstanceId=w1" } };
  globalThis.document = { title: "Media", readyState: "complete" };
  const emitted = [];
  const controller = new UiController({ socket: { connected: false, on() {}, emit: (event, value) => emitted.push({ event, value }) } });
  try {
    controller.initialize();
    for (let index = 0; index < 60; index++) controller.registerCommand({ id: `test.${index}`, run() {} });
    controller.setReadinessPhase("ready");
    assert.equal(emitted.length, 0);
    await Promise.resolve();
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].value.semantic.commands.length, 60);
    assert.equal(emitted[0].value.readinessPhase, "ready");
  } finally {
    clearInterval(controller.registrationTimer);
    if (previousWindow === undefined) delete globalThis.window; else globalThis.window = previousWindow;
    if (previousDocument === undefined) delete globalThis.document; else globalThis.document = previousDocument;
  }
});

// UiController.js only runs inside a real browser DOM (document, window,
// crypto.randomUUID) -- these are source-pattern regression tests, same
// convention as installer-regressions.test.js, not a jsdom-executed unit
// test. What's asserted here is the actual contract a batch caller relies
// on, not just that certain strings exist.

test("a batch records every step's own outcome instead of aborting and discarding results on the first failure", () => {
  const source = readApp("src/client/core/UiController.js");
  const handler = source.match(/socket\.on(?:\?\.)?\("ui-controller:command"[\s\S]*?\n {4}\}\);/)?.[0] || "";
  // Regression, confirmed live 2026-08-24: a single failing step threw,
  // was caught by one outer try/catch around the whole loop, and the
  // batch aborted with only a single generic error string -- the failing
  // step (and everything queued after it) never appeared in `results`
  // at all, making it impossible to tell what actually happened without
  // re-running with fewer steps to bisect by hand.
  assert.doesNotMatch(handler, /^\s*try\s*\{\s*for \(const \[index, step\]/m);
  assert.match(handler, /results\.push\(\{ index, action: step\.action, ok: true/);
  assert.match(handler, /results\.push\(\{ index, action: step\.action, ok: false/);
  // optional steps continue the batch past their own failure.
  assert.match(handler, /if \(!step\.optional\) \{ ok = false; break; \}/);
  // retries/retryDelayMs let a flaky step (racing a still-in-flight
  // render/response) succeed without a separate preceding wait step.
  assert.match(handler, /step\.retries/);
  assert.match(handler, /step\.retryDelayMs/);
  // Every step outcome carries a real duration, not just a boolean.
  assert.match(handler, /durationMs: Date\.now\(\) - startedAt/);
});

test("a step-level failure still resolves the RPC call (never throws away partial results)", () => {
  const source = readApp("src/server/services/UiControllerService.js");
  const runBatch = source.match(/async runBatch\([\s\S]*?\n {2}\}/)?.[0] || "";
  // Regression: rejecting on result.ok === false discarded `results`
  // entirely, leaving only a single generic "UI batch failed" string --
  // a step failure is a normal, expected outcome of a batch, not a
  // transport error, so it must resolve with the full results array
  // rather than reject and lose everything that succeeded before it.
  assert.doesNotMatch(runBatch, /if \(result\.ok\) resolve/);
  assert.match(runBatch, /resolve: result => \{/);
  // Genuine transport failures (timeout, no connected surface) still
  // reject -- those aren't step outcomes at all.
  assert.match(runBatch, /reject\(this\.targetError\("TIMEOUT", `UI batch timed out on \$\{surface\}/);
  assert.match(runBatch, /throw new Error\(`UI surface is not connected: \$\{surface\}`\)/);
});

test("a surface lookup retries briefly instead of failing immediately, and prefers the most recently updated match", () => {
  const source = readApp("src/server/services/UiControllerService.js");
  const findClient = source.match(/async findConnectedClient\([\s\S]*?\n {2}\}/)?.[0] || "";
  // Regression, confirmed live 2026-08-21: "UI surface is not connected"
  // fired even right after a `surfaces()` listing had just shown the
  // exact same instanceId present -- socket.io's own connection (a
  // separate layer from whatever transport the CLI used to make the
  // call) can flap under host load, deleting the registration on
  // disconnect and re-adding it moments later on reconnect. Retrying
  // briefly is far more useful than failing a whole batch/eval outright
  // on a timing gap the caller has no way to work around.
  assert.match(findClient, /retries = 6/);
  assert.match(findClient, /retryDelayMs = 400/);
  assert.match(findClient, /await new Promise\(resolve => setTimeout\(resolve, retryDelayMs\)\)/);
  // A bare surface NAME (not a specific instanceId) can match more than
  // one lingering registration (e.g. after a page reload that never
  // cleanly disconnected its old socket) -- must prefer the most
  // recently updated one, not whichever the Map happened to iterate to
  // first.
  assert.match(findClient, /matches\.sort\(\(left, right\) => right\.updatedAt - left\.updatedAt\)/);

  const runBatch = source.match(/async runBatch\([\s\S]*?\n {2}\}/)?.[0] || "";
  assert.match(runBatch, /await this\.findConnectedClient\(surface\)/);
});

test("the CLI sets a nonzero exit code on batch/eval failure without hiding the results", () => {
  const source = readApp("src/bin/os-cfg.js");
  // The actions live in os-cfg.js's action table; their names and flags come from the CliGroup spec.
  const batchCmd = source.match(/'ui batch': positional\([\s\S]*?\n {2}\}\),/)?.[0] || "";
  const evalCmd = source.match(/'ui eval': positional\([\s\S]*?\n {2}\}\),/)?.[0] || "";
  assert.ok(batchCmd && evalCmd, "ui batch and ui eval actions found");
  assert.match(batchCmd, /(?:console\.log|print)\(JSON\.stringify\(result, null, 2\)\)/);
  assert.match(batchCmd, /if \(!result\.ok\) process\.exitCode = 1;/);
  // eval: a failed step, and a run that failed before its step ran, both exit nonzero.
  assert.match(evalCmd, /if \(step && !step\.ok\) \{[\s\S]*?process\.exitCode = 1;/);
  assert.match(evalCmd, /if \(!step && !result\?\.ok\) process\.exitCode = 1;/);
});

test("semantic target resolution rejects ambiguity, stale generations, unreadiness, and missing capabilities", async () => {
  const { default: UiControllerService } = await import("../src/server/services/UiControllerService.js");
  const service = Object.create(UiControllerService.prototype);
  service.clients = new Map([
    ["one", { appId: "org.appmage.Settings", surface: "app:settings", windowInstanceId: "w1", controllerInstanceId: "c1", generation: 2, currentView: "wifi", readinessPhase: "ready", controls: [{ id: "wifi.enabled" }], commands: [] }],
    ["two", { appId: "org.appmage.Settings", surface: "app:settings", windowInstanceId: "w2", controllerInstanceId: "c2", generation: 1, currentView: "about", readinessPhase: "loading", controls: [], commands: [{ id: "settings.close" }] }],
  ]);
  service.externalTargets = new Map();
  service.generations = new Map([
    ["app:settings\0w1", { controllerInstanceId: "c1", generation: 2 }],
    ["app:settings\0w2", { controllerInstanceId: "c2", generation: 1 }],
  ]);

  assert.throws(() => service.resolveTarget({ appId: "org.appmage.Settings" }), error => error.code === "AMBIGUOUS_TARGET");
  assert.throws(() => service.resolveTarget({ windowInstanceId: "w1", generation: 1 }), error => error.code === "STALE_TARGET");
  assert.throws(() => service.resolveTarget({ windowInstanceId: "w2" }), error => error.code === "TARGET_NOT_READY");
  assert.throws(() => service.resolveTarget({ appId: "org.appmage.Settings", controlId: "missing" }), error => error.code === "TARGET_NOT_FOUND");
  assert.equal(service.resolveTarget({ appId: "org.appmage.Settings", view: "wifi", controlId: "wifi.enabled" }).controllerInstanceId, "c1");

  service.generations.set("app:settings\0w1", { controllerInstanceId: "c3", generation: 3 });
  assert.throws(() => service.resolveTarget({ controllerInstanceId: "c1", generation: 2 }), error => error.code === "STALE_TARGET");
});

test("controller generations stay stable for lease refresh and increment on runtime replacement", async () => {
  const { default: UiControllerService } = await import("../src/server/services/UiControllerService.js");
  const service = Object.create(UiControllerService.prototype);
  service.clients = new Map();
  service.externalTargets = new Map();
  service.generations = new Map();
  const acknowledgements = [];
  const socket = { id: "socket", emit: (_event, value) => acknowledgements.push(value) };
  assert.equal(service.registerClient(socket, { surface: "app:terminal", windowInstanceId: "window", controllerInstanceId: "controller-1", semantic: {} }).generation, 1);
  assert.equal(service.registerClient(socket, { surface: "app:terminal", windowInstanceId: "window", controllerInstanceId: "controller-1", semantic: {} }).generation, 1);
  assert.equal(service.registerClient(socket, { surface: "app:terminal", windowInstanceId: "window", controllerInstanceId: "controller-2", semantic: {} }).generation, 2);
  assert.deepEqual(acknowledgements.map(item => item.generation), [1, 1, 2]);
  service.clients.delete("socket");
  const nextSocket = { id: "next", emit() {} };
  service.registerClient(nextSocket, { surface: "app:terminal", appId: "org.appmage.Terminal", windowInstanceId: "window", controllerInstanceId: "controller-3", readinessPhase: "ready", semantic: {} });
  assert.throws(() => service.resolveTarget({ surface: "app:terminal", appId: "org.appmage.Terminal", windowInstanceId: "window", controllerInstanceId: "controller-2", generation: 2 }), error => error.code === "STALE_TARGET");
  assert.throws(() => service.resolveTarget({ surface: "app:terminal", appId: "org.appmage.Terminal", windowInstanceId: "other", controllerInstanceId: "controller-2", generation: 2 }), error => error.code === "TARGET_NOT_FOUND");
});

test("structured non-DOM surfaces share deterministic discovery without becoming semantic DOM targets", async () => {
  const { default: UiControllerService } = await import("../src/server/services/UiControllerService.js");
  const service = Object.create(UiControllerService.prototype);
  service.clients = new Map();
  service.externalTargets = new Map();
  service.generations = new Map();
  const handle = service.registerExternalTarget({ surface: "experience_overlay", surfaceKind: "experience", windowInstanceId: "session-1", controllerInstanceId: "experience:session-1:1", readinessPhase: "loading", sessionId: "session-1", entrypoint: "main" });
  assert.equal(service.resolveTarget({ surface: "experience_overlay", windowInstanceId: "session-1", requireReady: false }).sessionId, "session-1");
  assert.throws(() => service.resolveTarget({ surface: "experience_overlay" }), error => error.code === "TARGET_NOT_READY");
  handle.update({ readinessPhase: "ready" });
  assert.equal(service.describeTarget({ surface: "experience_overlay" }).surfaceKind, "experience");
  assert.equal(handle.unregister(), true);
  assert.throws(() => service.resolveTarget({ surface: "experience_overlay" }), error => error.code === "TARGET_NOT_FOUND");
});

test("installed-image policy permits exact semantic control but refuses raw selector batches", async () => {
  const { default: UiControllerService } = await import("../src/server/services/UiControllerService.js");
  const service = Object.create(UiControllerService.prototype);
  service.clients = new Map();
  service.externalTargets = new Map();
  service.generations = new Map();
  service.pending = new Map();
  service.rawAutomationEnabled = () => false;
  const audit = [];
  service.log = { event: (_level, event, _message, fields) => audit.push({ event, fields }) };
  const listeners = [];
  service.appServer = { io: { on: (event, handler) => listeners.push({ event, handler }) } };
  service.setup();
  assert.equal(listeners[0].event, "connection");
  const socket = { id: "socket", emit(event, payload) {
    if (event === "ui-controller:command") queueMicrotask(() => service.pending.get(payload.requestId).resolve({ ok: true, generation: 1, results: [{ ok: true, value: { verification: { supported: true, passed: true } } }] }));
  } };
  service.registerClient(socket, { surface: "app:settings", appId: "org.appmage.Settings", windowInstanceId: "w1", controllerInstanceId: "c1", readinessPhase: "ready", semantic: { controls: [{ id: "wifi.enabled" }] } });
  assert.equal(service.surfaces().length, 1);
  assert.equal(service.surfaces()[0].semantic, undefined, "normalized live state must not be emitted twice");
  assert.deepEqual(service.surfaces()[0].controls, [{ id: "wifi.enabled" }]);
  const compact = service.describeCompactTarget({ appId: "org.appmage.Settings" });
  assert.deepEqual(compact.menus, { revision: 0, coverage: "not-detected", entryCount: 0 });
  assert.equal(compact.capabilities, undefined, "compact resolution excludes diagnostic selector capabilities");
  const withMenus = service.describeCompactTarget({ appId: "org.appmage.Settings" }, { includeMenus: true });
  assert.deepEqual(withMenus.menus.entries, []);
  assert.deepEqual(service.surfaces()[0].capabilities, ["semantic"]);
  assert.equal(service.surfaces()[0].rawAutomation, false);
  assert.equal(service.resolveTarget({ appId: "org.appmage.Settings", controlId: "wifi.enabled" }).generation, 1);
  const outcome = await service.executeSemantic({ appId: "org.appmage.Settings", windowInstanceId: "w1", controllerInstanceId: "c1", generation: 1 }, { kind: "control", id: "wifi.enabled", operation: "set", value: "sensitive-marker" });
  assert.equal(outcome.results[0].value.verification.passed, true);
  assert.deepEqual(audit.map(record => record.event), ["ui.semantic.request", "ui.semantic.result"]);
  assert.doesNotMatch(JSON.stringify(audit), /sensitive-marker/u);
  await assert.rejects(service.runBatch("app:settings", [{ action: "eval", script: "1+1" }]), error => error.code === "RAW_UI_DISABLED");
});

test("semantic default state excludes arbitrary DOM values and attributes", async () => {
  const { UiController } = await import("../src/client/core/UiController.js");
  const oldDocument = globalThis.document;
  const oldComputedStyle = globalThis.getComputedStyle;
  globalThis.document = { activeElement: null };
  globalThis.getComputedStyle = () => ({ visibility: "visible", display: "block", position: "static" });
  try {
    const controller = Object.create(UiController.prototype);
    const element = { tagName: "INPUT", id: "token", classList: [], textContent: "private text", value: "private value", checked: false, disabled: false,
      attributes: [{ name: "data-secret", value: "private attribute" }], getAttribute: () => null,
      getBoundingClientRect: () => ({ x: 0, y: 0, width: 20, height: 20 }) };
    const result = controller.controlState(["demo.safe", { element, descriptor: { id: "demo.safe", operation: "set" } }]);
    assert.deepEqual(result.state, { visible: true, disabled: false, checked: false });
    assert.doesNotMatch(JSON.stringify(result), /private|data-secret/u);
  } finally {
    if (oldDocument === undefined) delete globalThis.document; else globalThis.document = oldDocument;
    if (oldComputedStyle === undefined) delete globalThis.getComputedStyle; else globalThis.getComputedStyle = oldComputedStyle;
  }
});

test("semantic execution fails STALE_TARGET when generation changes before verification returns", async () => {
  const { default: UiControllerService } = await import("../src/server/services/UiControllerService.js");
  const service = Object.create(UiControllerService.prototype);
  service.clients = new Map();
  service.externalTargets = new Map();
  service.generations = new Map();
  service.pending = new Map();
  service.enabled = () => true;
  const socket = { id: "socket", emit(event, payload) {
    if (event === "ui-controller:command") {
      service.registerClient(socket, { surface: "app:settings", windowInstanceId: "window", controllerInstanceId: "controller-2", readinessPhase: "ready", semantic: {} });
      service.pending.get(payload.requestId).resolve({ ok: true, generation: 1, results: [] });
    }
  } };
  service.registerClient(socket, { surface: "app:settings", appId: "org.appmage.Settings", windowInstanceId: "window", controllerInstanceId: "controller-1", readinessPhase: "ready", semantic: { controls: [{ id: "wifi.enabled" }] } });
  await assert.rejects(service.executeSemantic({ controllerInstanceId: "controller-1", generation: 1 }, { kind: "control", id: "wifi.enabled", operation: "set", value: true }), error => error.code === "STALE_TARGET");
});

test("shared semantic control and command contracts preserve duplicate detection and verification", () => {
  const controller = readApp("src/client/core/UiController.js");
  const component = readApp("src/client/core/ComponentBase.js");
  const shell = readApp("src/client/components/app-shell/OsAppShellBase.js");
  assert.match(controller, /Duplicate agent control id/);
  assert.match(controller, /Duplicate agent command id/);
  assert.match(controller, /verification: verification === null/);
  assert.match(component, /registerAgentControl\(element, descriptor = \{\}\)/);
  assert.match(component, /unregisterAgentControl\(id\)/);
  assert.match(shell, /registerCommand\(\{/);
});

test("component control registration rejects two live elements but permits detached re-render replacement", async () => {
  const { ComponentBase } = await import("../src/client/core/ComponentBase.js");
  const component = Object.create(ComponentBase.prototype);
  component._agentControlCleanups = new Map();
  component._agentControlElements = new Map();
  const element = (connected) => ({ isConnected: connected, attributes: new Map(),
    setAttribute(name, value) { this.attributes.set(name, value); },
    removeAttribute(name) { this.attributes.delete(name); } });
  const first = element(true);
  const second = element(true);
  component.registerAgentControl(first, { id: "wifi.enabled" });
  assert.throws(() => component.registerAgentControl(second, { id: "wifi.enabled" }), /Duplicate connected agent control id/u);
  assert.equal(first.attributes.get("data-agent-control"), "wifi.enabled");
  component.registerAgentControl(first, { id: "wifi.enabled" });
  first.isConnected = false;
  const cleanup = component.registerAgentControl(second, { id: "wifi.enabled" });
  assert.equal(first.attributes.has("data-agent-control"), false);
  assert.equal(second.attributes.get("data-agent-control"), "wifi.enabled");
  cleanup();
  assert.equal(component._agentControlElements.has("wifi.enabled"), false);
});

test("live semantic controls disappear and cannot dispatch after view change or detach", async () => {
  const { UiController } = await import("../src/client/core/UiController.js");
  const controller = Object.create(UiController.prototype);
  controller.runtimeContext = () => ({ currentView: controller.currentView });
  controller.commands = new Map();
  controller.controls = new Map();
  let dispatches = 0;
  const element = { isConnected: true };
  controller.controls.set("wifi.enabled", { element, descriptor: {
    id: "wifi.enabled", view: "wifi", operation: "set", valueSchema: { type: "boolean" },
    stateReader: () => ({ value: false, enabled: true }),
    run: () => { dispatches += 1; }, verifier: () => ({ passed: true })
  } });
  controller.currentView = "wifi";
  assert.deepEqual(controller.semanticState().controls.map(control => control.id), ["wifi.enabled"]);
  controller.currentView = "audio";
  assert.deepEqual(controller.semanticState().controls, []);
  await assert.rejects(controller.executeSemantic({ kind: "control", id: "wifi.enabled", operation: "set", value: true }), { code: "CONTROL_NOT_FOUND" });
  controller.currentView = "wifi";
  element.isConnected = false;
  assert.deepEqual(controller.semanticState().controls, []);
  await assert.rejects(controller.executeSemantic({ kind: "control", id: "wifi.enabled", operation: "set", value: true }), { code: "CONTROL_NOT_FOUND" });
  assert.equal(dispatches, 0);
});

test("type with charDelayMs types one character at a time (recordings and live demos)", async () => {
  const { UiController } = await import("../src/client/core/UiController.js");
  const prior = { InputEvent: globalThis.InputEvent, Event: globalThis.Event, getComputedStyle: globalThis.getComputedStyle, document: globalThis.document };
  const seen = [];
  const element = { tagName: "INPUT", value: "old", classList: [], attributes: [], focus() {}, matches: () => false,
    getBoundingClientRect: () => ({ width: 10, height: 10 }), dispatchEvent: e => { if (e.type === "input") seen.push(element.value); } };
  globalThis.InputEvent = class { constructor(type, init) { this.type = type; Object.assign(this, init); } };
  globalThis.Event = class { constructor(type) { this.type = type; } };
  globalThis.getComputedStyle = () => ({ visibility: "visible", display: "block" });
  globalThis.document = { activeElement: element, querySelector: () => element, querySelectorAll: () => [element] };
  try {
    const controller = Object.create(UiController.prototype);
    controller.waitFor = async () => element;
    await controller.runStep({ action: "type", selector: "input", value: "calc", charDelayMs: 1 });
    assert.deepEqual(seen, ["", "c", "ca", "cal", "calc"]);
    seen.length = 0;
    await controller.runStep({ action: "type", selector: "input", value: "xy" });
    assert.deepEqual(seen, ["xy"], "without charDelayMs the value is set at once, as before");
  } finally { Object.assign(globalThis, prior); }
});

test("typing into a password field never returns the password in step results", async () => {
  const { UiController } = await import("../src/client/core/UiController.js");
  const prior = { InputEvent: globalThis.InputEvent, Event: globalThis.Event, getComputedStyle: globalThis.getComputedStyle, document: globalThis.document };
  const field = (type) => ({ tagName: "INPUT", type, value: "", classList: [], attributes: [], focus() {}, matches: () => false,
    getBoundingClientRect: () => ({ width: 10, height: 10 }), dispatchEvent() {} });
  globalThis.InputEvent = class { constructor(type, init) { this.type = type; Object.assign(this, init); } };
  globalThis.Event = class { constructor(type) { this.type = type; } };
  globalThis.getComputedStyle = () => ({ visibility: "visible", display: "block" });
  try {
    for (const [type, expected] of [["password", "***"], ["text", "hunter2"]]) {
      const element = field(type);
      globalThis.document = { activeElement: element, querySelector: () => element, querySelectorAll: () => [element] };
      const controller = Object.create(UiController.prototype);
      controller.waitFor = async () => element;
      const state = await controller.runStep({ action: "type", selector: "input", value: "hunter2" });
      assert.equal(element.value, "hunter2", "the field itself receives the text");
      assert.equal(state.value, expected);
      assert.ok(type !== "password" || !JSON.stringify(state).includes("hunter2"));
    }
  } finally { Object.assign(globalThis, prior); }
});
