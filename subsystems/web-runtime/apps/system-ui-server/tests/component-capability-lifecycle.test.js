import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { ComponentBase } from "../src/client/core/ComponentBase.js";
import { OsAppShellBase } from "../src/client/components/app-shell/OsAppShellBase.js";
import { command, state } from "../src/client/core/ComponentCapabilities.js";
import { UiController } from "../src/client/core/UiController.js";
import UiControllerService from "../src/server/services/UiControllerService.js";

class Counter extends ComponentBase {
  value = 0;
  setValue = command({ id: "counter.set", description: "Set counter", inputSchema: { type: "integer", minimum: 0, maximum: 100 },
    verify(value) { return this.value === value; }
  }, function (value) { this.value = value; return { value }; });
  readValue = state({ id: "counter.state", description: "Read counter" }, function () { return { value: this.value }; });
}

function controller() {
  const value = Object.create(UiController.prototype);
  Object.assign(value, { instanceId: "controller", generation: 1, appId: "org.example.Counter",
    commands: new Map(), controls: new Map(), readinessPhase: "ready" });
  value.runtimeContext = () => ({ controllerInstanceId: value.instanceId, generation: value.generation, readinessPhase: value.readinessPhase });
  value.register = () => {};
  return value;
}

test("app shells use the managed component engine, not the removed manual attachment API", async () => {
  assert.equal(OsAppShellBase.prototype.attachApplicationContract, undefined);
  const component = new Counter({ appClient: {} });
  await component.initialize();
  const engine = component.applicationContract;
  assert.ok(engine);
  assert.equal(component.initializeCapabilities(), engine);
  assert.equal((await component.setValue(12)).verification.passed, true);
  component.destroy();
});

test("retired initialization cannot revive auth flags or session subscriptions after either async boundary", async () => {
  for (const phase of ["authorization", "post-login"]) {
    let entered, unblock;
    const started = new Promise(resolve => { entered = resolve; });
    const pending = new Promise(resolve => { unblock = resolve; });
    const events = new EventEmitter(), live = controller();
    const client = { isLoggedIn: () => true, events: { local: events }, sessionTokenHandler: {
      hasPermission: async () => { if (phase === "authorization") { entered(); await pending; } return true; }
    } };
    class DeferredCounter extends Counter {
      async initAfterLogin() { if (phase === "post-login") { entered(); await pending; } }
    }
    const parent = new ComponentBase({ appClient: client }); parent.uiController = live;
    const child = new DeferredCounter({ appClient: client });
    const initializing = parent.initializeChild(child);
    const rejected = assert.rejects(initializing, { code: "CONTRACT_CLOSED" });
    await started; await parent.releaseChild(child);
    unblock(); await rejected;
    assert.equal(child.isAuthInitialized, false, phase);
    assert.equal(child._componentCapabilityReady, false, phase);
    assert.equal(events.listenerCount("SERVER_CONNECTED"), 0, phase);
    assert.equal(events.listenerCount("USER_LOGGED_IN"), 0, phase);
    assert.equal(live.commands.size, 0, phase);
    parent.destroy();
  }
});

test("ComponentBase registers after construction, gates readiness and disposes its scope", async () => {
  const live = controller();
  const component = new Counter({ appClient: {} });
  component.uiController = live;
  component.initializeCapabilities();
  const instanceId = component._componentCapabilityInstanceId;
  await assert.rejects(live.executeSemantic({ kind: "command", id: "counter.set", componentInstanceId: instanceId, value: 3 }), { code: "TARGET_NOT_READY" });
  await component.initialize();
  const response = await live.executeSemantic({ kind: "command", id: "counter.set", componentInstanceId: instanceId, value: 3 });
  assert.equal(response.verification.passed, true);
  assert.equal(component.value, 3);
  component.initializeCapabilities();
  assert.equal(live.commands.size, 3); // one mutation + state/events adapters
  component.destroy();
  assert.equal(live.commands.size, 0);
  assert.throws(() => component.setValue(4), { code: "CONTRACT_CLOSED" });
});

test("repeated components require exact scope and preserve independence", async () => {
  const live = controller();
  const first = new Counter({ appClient: {}, tabId: "first" }), second = new Counter({ appClient: {}, tabId: "second" });
  for (const component of [first, second]) { component.uiController = live; await component.initialize(); }
  await assert.rejects(live.executeSemantic({ kind: "command", id: "counter.set", value: 7 }), { code: "AMBIGUOUS_TARGET" });
  await live.executeSemantic({ kind: "command", id: "counter.set", componentInstanceId: second._componentCapabilityInstanceId, value: 7 });
  assert.equal(first.value, 0); assert.equal(second.value, 7);
  const metadata = live.semanticState().commands.filter(item => item.id === "counter.set");
  assert.deepEqual(metadata.map(item => item.tabId), ["first", "second"]);
  first.destroy();
  assert.equal(live.commands.size, 3);
  await live.executeSemantic({ kind: "command", id: "counter.set", value: 8 });
  assert.equal(second.value, 8);
  second.destroy();
});

test("same-controller component replacement during execution fails STALE_TARGET", async () => {
  const live = controller();
  let finish;
  const remove = live.registerCommand({ id: "document.save", componentInstanceId: "old", run: () => new Promise(resolve => { finish = resolve; }) });
  const response = live.executeSemantic({ kind: "command", id: "document.save", componentInstanceId: "old" });
  remove();
  live.registerCommand({ id: "document.save", componentInstanceId: "new", run: () => ({}) });
  finish({ saved: true });
  await assert.rejects(response, { code: "STALE_TARGET" });
});

test("backend target resolution retains component scope and refuses semantic ambiguity", () => {
  const service = Object.create(UiControllerService.prototype);
  const target = { surface: "app:counter", windowInstanceId: "window", controllerInstanceId: "controller", generation: 1,
    readinessPhase: "ready", commands: [{ id: "counter.set", componentInstanceId: "first" }, { id: "counter.set", componentInstanceId: "second" }] };
  service.clients = new Map([["socket", target]]);
  service.externalTargets = new Map();
  service.generations = new Map([["app:counter\0window", { controllerInstanceId: "controller", generation: 1 }]]);
  assert.throws(() => service.resolveTarget({ commandId: "counter.set" }), { code: "AMBIGUOUS_TARGET" });
  assert.equal(service.resolveTarget({ commandId: "counter.set", componentInstanceId: "second" }), target);
  assert.throws(() => service.resolveTarget({ commandId: "counter.set", componentInstanceId: "missing" }), { code: "TARGET_NOT_FOUND" });
  target.commands[1].readinessPhase = "loading";
  assert.throws(() => service.resolveTarget({ commandId: "counter.set", componentInstanceId: "second" }), { code: "TARGET_NOT_READY" });
});

test("object button binding invokes the same command and keeps i18n metadata", async () => {
  const priorDocument = globalThis.document;
  class Element extends EventTarget {
    dataset = {};
    attributes = new Map();
    isConnected = true;
    setAttribute(key, value) { this.attributes.set(key, value); }
    getAttribute(key) { return this.attributes.get(key); }
    append(...children) { this.children = children; }
  }
  globalThis.document = { createElement: () => new Element() };
  try {
    const component = new Counter({ appClient: { tx: { t: key => `translated:${key}` } } });
    await component.initialize();
    const button = component.button({ labelKey: "Reset", commandId: "counter.set", input: 0 });
    await component.setValue(9);
    button.dispatchEvent(new Event("click", { cancelable: true }));
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(component.value, 0);
    assert.equal(button.textContent, "translated:Reset");
    assert.equal(button.getAttribute("data-i18n"), "Reset");
    component.destroy();
    button.dispatchEvent(new Event("click"));
    assert.equal(component.value, 0);
  } finally { globalThis.document = priorDocument; }
});
