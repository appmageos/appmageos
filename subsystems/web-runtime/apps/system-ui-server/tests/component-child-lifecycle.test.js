import test from "node:test";
import assert from "node:assert/strict";
import { ComponentBase } from "../src/client/core/ComponentBase.js";
import { state } from "../src/client/core/ComponentCapabilities.js";
import { UiController } from "../src/client/core/UiController.js";

class Child extends ComponentBase {
  value = 1;
  releases = 0;
  read = state({id:"child.state", description:"Read child state"}, function () { return {value:this.value}; });
  destroy() { this.releases++; super.destroy(); }
}

function controller() {
  const ui = Object.create(UiController.prototype);
  ui.commands = new Map(); ui.controls = new Map(); ui.register = () => {};
  ui.instanceId = "fixture"; ui.generation = 1;
  ui.semanticState = () => ({controllerInstanceId:"fixture", generation:1, readinessPhase:"ready"});
  return ui;
}

test("owned children retain exact scopes, reject ambiguity and unregister on parent disposal", async () => {
  const parent = new ComponentBase({}); parent.uiController = controller();
  const first = new Child({}), second = new Child({}); second.value = 2;
  const pending = parent.initializeChild(first);
  assert.equal(parent.initializeChild(first), pending);
  await pending; await parent.initializeChild(second);
  assert.notEqual(first._componentCapabilityInstanceId, second._componentCapabilityInstanceId);
  await assert.rejects(parent.uiController.executeSemantic({kind:"command", id:"app.state.read", value:{id:"child.state"}}), {code:"AMBIGUOUS_TARGET"});
  const response = await parent.uiController.executeSemantic({kind:"command", id:"app.state.read",
    componentInstanceId:second._componentCapabilityInstanceId, value:{id:"child.state"}});
  assert.deepEqual(response.result.value, {value:2});
  await parent.releaseChild(first);
  assert.equal(first.releases, 1);
  assert.throws(() => first.read(), {code:"CONTRACT_CLOSED"});
  assert.deepEqual(second.read(), {value:2});
  parent.destroy();
  assert.equal(second.releases, 1);
  assert.equal(parent.uiController.commands.size, 0);
});

test("ownership rejects cycles, multiple parents and foreign application/controller contexts", async () => {
  const parent = new ComponentBase({}), child = new Child({});
  await parent.initializeChild(child);
  assert.throws(() => child.initializeChild(parent), {code:"INVALID_COMPONENT_CONTEXT"});
  assert.throws(() => new ComponentBase({}).initializeChild(child), {code:"INVALID_COMPONENT_CONTEXT"});
  assert.throws(() => parent.initializeChild(parent), {code:"INVALID_COMPONENT_CONTEXT"});
  const other = new Child({appClient:{}}); parent.appClient = {};
  assert.throws(() => parent.initializeChild(other), {code:"INVALID_COMPONENT_CONTEXT"});
  const foreign = new Child({}); foreign.uiController = {}; parent.uiController = {};
  assert.throws(() => parent.initializeChild(foreign), {code:"INVALID_COMPONENT_CONTEXT"});
  parent.destroy();
});

test("initialization failure releases helpers once and never marks the child ready", async () => {
  class Failing extends Child { async initialize() { throw new Error("failed initialization"); } }
  const parent = new ComponentBase({}); parent.uiController = controller();
  const child = new Failing({});
  await assert.rejects(parent.initializeChild(child), /failed initialization/);
  assert.equal(child.releases, 1);
  assert.equal(child._componentCapabilityReady, false);
  assert.equal(parent.uiController.commands.size, 0);
  assert.equal(parent._ownedChildren.size, 0);
  parent.destroy(); assert.equal(child.releases, 1);
});

test("parent closing during asynchronous child initialization revokes its incarnation", async () => {
  let finish;
  class Loading extends Child { initialize() { return new Promise(resolve => {finish=resolve;}); } }
  const parent = new ComponentBase({}); parent.uiController = controller();
  const child = new Loading({});
  const pending = parent.initializeChild(child);
  await Promise.resolve();
  assert.equal(child._componentCapabilityReady, false);
  parent.destroy(); finish();
  await assert.rejects(pending, {code:"CONTRACT_CLOSED"});
  assert.equal(child.releases, 1);
  assert.equal(parent.uiController.commands.size, 0);
});

test("child session event listeners are stable across initialization and removed on disposal", async () => {
  const listeners = new Map();
  const local = {on(name,fn) {if (!listeners.has(name)) listeners.set(name,new Set());listeners.get(name).add(fn);},
    off(name,fn) {listeners.get(name)?.delete(fn);}};
  const client = {events:{local}, isLoggedIn:()=>false};
  const parent = new ComponentBase({appClient:client});
  const child = new Child({appClient:client});
  await parent.initializeChild(child); await child.initialize();
  assert.equal(listeners.get("USER_LOGGED_IN").size,1);
  assert.equal(listeners.get("SERVER_CONNECTED").size,1);
  await parent.releaseChild(child);
  assert.equal(listeners.get("USER_LOGGED_IN").size,0);
  assert.equal(listeners.get("SERVER_CONNECTED").size,0);
  await assert.rejects(child.initialize(),{code:"CONTRACT_CLOSED"});
});
