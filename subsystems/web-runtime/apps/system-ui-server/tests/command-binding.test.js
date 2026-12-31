import test from "node:test";
import assert from "node:assert/strict";
import { ComponentBase } from "../src/client/core/ComponentBase.js";
import { DesktopComponentBase } from "../src/client/components/DesktopComponentBase.js";
import { ApplicationContract } from "../src/client/core/ApplicationContract.js";
import { UiController } from "../src/client/core/UiController.js";

const empty = { type: "object", additionalProperties: false };
function element() {
  const events = new Map(), attributes = new Map();
  return { dataset: {}, disabled: false, isConnected: true, events,
    addEventListener: (name, handler) => events.set(name, handler),
    removeEventListener: (name, handler) => { if(events.get(name) === handler) events.delete(name); },
    setAttribute: (name, value) => attributes.set(name, value), getAttribute: name => attributes.get(name), removeAttribute: name => attributes.delete(name) };
}
function component(contract) {
  const controls = new Map();
  return Object.assign(Object.create(ComponentBase.prototype), { config: { applicationContract: contract }, _commandBindings: new Map(), _log: { warn() {} },
    registerAgentControl: (_element, descriptor) => { controls.set(descriptor.id, descriptor); return () => controls.delete(descriptor.id); }, controls });
}
function contract(execute, verify, enabled) {
  const result = new ApplicationContract();
  result.addFeature({ id: "test", commands: [{ id: "test.run", description: "Test", inputSchema: empty, execute, ...(verify ? { verify } : {}), ...(enabled ? { enabled } : {}) }], states: [] });
  return result;
}
const settle = () => new Promise(resolve => setImmediate(resolve));

test("optional human error observers report typed rejection and cannot change semantic success", async () => {
  const failure = Object.assign(new Error("fixture"), { code: "DISPATCH_NOT_CONFIRMED" });
  const shared = contract(() => { throw failure; });
  const owner = component(shared), node = element(), seen = [];
  owner.bindCommand(node, { commandId: "test.run", control: { id: "run", operation: "activate" }, onError: error => seen.push(error.code) });
  node.events.get("click")({ preventDefault() {} }); await settle();
  assert.deepEqual(seen, [failure.code]);
  await assert.rejects(owner.controls.get("run").run({}), { code: failure.code });
  assert.deepEqual(seen, [failure.code], "agent rejection stays explicit, not UI observer success");
  shared.destroy();
});

test("invalid and failing observers do not leave bindings or unhandled failures", async () => {
  const shared = contract(() => { throw Object.assign(new Error("fixture"), { code: "STALE_TARGET" }); });
  const owner = component(shared), node = element(), logs = [];
  owner._log.warn = (_message, metadata) => logs.push(metadata.code);
  assert.throws(() => owner.bindCommand(node, { commandId: "test.run", onError: 7 }), { code: "INVALID_DEFINITION" });
  assert.equal(node.events.size, 0); assert.equal(shared.listeners.size, 0);
  for (const onError of [() => { throw new Error("observer"); }, async () => { throw new Error("observer"); }]) {
    owner.bindCommand(node, { commandId: "test.run", onError });
    node.events.get("click")({ preventDefault() {} }); await settle();
  }
  assert.deepEqual(logs, ["STALE_TARGET", "OBSERVER_FAILED", "STALE_TARGET", "OBSERVER_FAILED"]);
  shared.destroy();
});

test("a control that stands for one of several things adds its own condition to the command's", async () => {
  let ran = 0, command = true, mine = false;
  const shared = contract(() => { ran++; }, undefined, () => command);
  const owner = component(shared), own = element(), plain = element();
  owner.bindCommand(own, { commandId: "test.run", enabled: () => mine });
  owner.bindCommand(plain, { commandId: "test.run" });
  assert.deepEqual([own.disabled, own.getAttribute("aria-disabled"), plain.disabled], [true, "true", false]);
  own.events.get("click")({ preventDefault() {} }); await settle();
  assert.equal(ran, 0, "a grey control does nothing");
  mine = true; for (const listener of shared.listeners) listener();
  assert.equal(own.disabled, false);
  command = false; for (const listener of shared.listeners) listener();
  assert.deepEqual([own.disabled, plain.disabled], [true, true]);
  shared.destroy();
});

test("dynamic region replacement releases only its owned bindings and subscriptions", () => {
  const shared = contract(() => {});
  const owner = component(shared), inside = element(), outside = element();
  owner.bindCommand(outside, { commandId: "test.run" });
  for (let iteration = 0; iteration < 100; iteration++) {
    owner.bindCommand(inside, { commandId: "test.run" });
    const root = { contains: node => node === inside };
    assert.equal(owner.releaseCommandBindings(root), 1);
    assert.equal(owner._commandBindings.size, 1);
    assert.equal(shared.listeners.size, 1);
  }
  assert.equal(outside.events.has("click"), true);
  assert.equal(shared.destroyed, false);
});

test("stale control cleanup cannot remove a replacement on the same element", () => {
  const controller = Object.assign(Object.create(UiController.prototype), { controls: new Map(), register() {} });
  const node = element();
  const first = controller.registerControl(node, { id: "save", operation: "activate" });
  assert.equal(first(), true);
  const second = controller.registerControl(node, { id: "save", operation: "activate" });
  assert.equal(first(), false);
  assert.equal(controller.controls.has("save"), true);
  assert.equal(second(), true);
  assert.equal(node.getAttribute("data-agent-control"), undefined);
});

test("human and semantic bindings share one executor and awaited verifier", async () => {
  let calls = 0, complete = false;
  const shared = contract(async () => { await settle(); calls++; complete = true; return { saved: true }; }, () => complete);
  const owner = component(shared), node = element();
  owner.bindCommand(node, { commandId: "test.run", control: { id: "save", operation: "activate" } });
  node.events.get("click")({ preventDefault() {} });
  await settle(); await settle();
  assert.equal(calls, 1);
  const control = owner.controls.get("save");
  complete = false;
  const outcome = await control.run({});
  assert.equal(calls, 2);
  assert.equal(outcome.result.saved, true);
  assert.equal((await control.verifier({}, outcome)).passed, true);
  assert.equal(control.commandId, "test.run");
});

test("rebinding, stale disposal and delegation do not duplicate execution", async () => {
  let calls = 0;
  const shared = contract(() => { calls++; });
  const owner = component(shared), node = element();
  const old = owner.bindCommand(node, { commandId: "test.run" });
  const current = owner.bindCommand(node, { commandId: "test.run" });
  old();
  const root = element(); root.contains = () => true;
  shared.bind(root, { onError: error => { throw error; } });
  const event = { target: { closest: () => node }, preventDefault() {} };
  node.events.get("click")(event); root.events.get("click")(event);
  await settle(); assert.equal(calls, 1);
  current();
  assert.equal(node.events.has("click"), false);
  assert.equal(node.dataset.agentCommandBound, undefined);
  assert.equal(shared.destroyed, false);
});

test("availability, scope and unsupported verification remain truthful", async () => {
  let enabled = false, first = 0, second = 0;
  const a = contract(() => first++, null, () => enabled), b = contract(() => second++);
  const owner = component(a), node = element();
  owner.bindCommand(node, { commandId: "test.run", control: { id: "run", operation: "activate" } });
  assert.equal(node.disabled, true);
  await assert.rejects(owner.controls.get("run").run({}), { code: "CONTROL_NOT_ACTIONABLE" });
  enabled = true; a.notify("test");
  assert.equal(node.disabled, false);
  const outcome = await owner.controls.get("run").run({});
  assert.equal(outcome.verification.supported, false);
  assert.equal(owner.controls.get("run").verifier, undefined);
  const other = component(b); other.bindCommand(element(), { commandId: "test.run", control: { id: "run", operation: "activate" } });
  await other.controls.get("run").run({});
  assert.equal(first, 1); assert.equal(second, 1);
  node.isConnected = false;
  await assert.rejects(owner.controls.get("run").run({}), { code: "TARGET_NOT_READY" });
  assert.throws(() => owner.bindCommand(element(), { commandId: "missing" }), { code: "COMMAND_NOT_FOUND" });
});

test("button command objects and legacy callbacks each bind only once", () => {
  const owner = Object.create(DesktopComponentBase.prototype);
  const node = element(); owner.el = () => node;
  let binding; owner.bindCommand = (_node, value) => { binding = value; };
  const descriptor = { commandId: "save" };
  owner.button("save", "Save", descriptor);
  assert.equal(binding, descriptor);
  assert.equal(node.events.size, 0);
  const callback = () => {};
  owner.button("save", "Save", callback);
  assert.equal(node.events.get("click"), callback);
});
