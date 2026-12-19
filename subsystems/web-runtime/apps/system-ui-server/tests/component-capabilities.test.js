import test from "node:test";
import assert from "node:assert/strict";
import { ApplicationContract } from "../src/client/core/ApplicationContract.js";
import { command, state, mountComponentCapabilities } from "../src/client/core/ComponentCapabilities.js";

class Counter {
  value = 0;
  setValue = command({ id: "counter.set", description: "Set counter",
    inputSchema: { type: "integer", minimum: 0, maximum: 100 },
    verify(value) { return this.value === value; }
  }, function (value) { this.value = value; return { value }; });
  readState = state({ id: "counter.state", description: "Read counter" }, function () { return { value: this.value }; });
}

test("direct component call and agent engine dispatch share execution and verification", async () => {
  const component = new Counter();
  const contract = new ApplicationContract();
  mountComponentCapabilities(component, contract);
  const direct = await component.setValue(7);
  assert.deepEqual(direct.result, { value: 7 });
  assert.equal(direct.verification.passed, true);
  assert.deepEqual(component.readState(), { value: 7 });
  await contract.execute("counter.set", 9);
  assert.deepEqual(contract.read("counter.state").value, { value: 9 });
});

test("invalid direct input and availability cannot bypass the engine", async () => {
  const component = new Counter();
  mountComponentCapabilities(component, new ApplicationContract());
  await assert.rejects(component.setValue(101), { code: "INVALID_COMMAND_INPUT" });
  assert.equal(component.value, 0);
  const unavailable = { allowed: false, set: command({ id: "value.set", description: "Set value",
    inputSchema: { type: "boolean" }, enabled() { return this.allowed; }
  }, function (value) { this.value = value; }) };
  mountComponentCapabilities(unavailable, new ApplicationContract());
  await assert.rejects(unavailable.set(true), { code: "CONTROL_NOT_ACTIONABLE" });
  assert.equal(unavailable.value, undefined);
});

test("unmounted, wrong-owner and destroyed calls fail explicitly", async () => {
  const component = new Counter();
  assert.throws(() => component.setValue(1), { code: "COMMAND_NOT_REGISTERED" });
  const contract = new ApplicationContract();
  const cleanup = mountComponentCapabilities(component, contract);
  assert.throws(() => component.setValue.call({}, 1), { code: "COMMAND_NOT_REGISTERED" });
  cleanup(); cleanup();
  assert.throws(() => component.setValue(1), { code: "CONTRACT_CLOSED" });
  assert.equal(contract.commands.size, 0);
  assert.equal(contract.states.size, 0);
  const another = new Counter();
  const otherContract = new ApplicationContract();
  mountComponentCapabilities(another, otherContract);
  otherContract.destroy();
  assert.throws(() => another.readState(), { code: "CONTRACT_CLOSED" });
});

test("helper fields are found after full construction without evaluating unrelated getters", () => {
  const component = new Counter();
  Object.defineProperty(component, "unsafe", { enumerable: true, get() { throw new Error("Must not run"); } });
  component.otherMethod = () => 42;
  const contract = new ApplicationContract();
  mountComponentCapabilities(component, contract);
  assert.equal(contract.commands.size, 1);
  assert.equal(contract.states.size, 1);
  assert.equal(contract.describe().commands[0].verification, true);
});

test("duplicate IDs fail before mount and separate scopes can reuse semantic IDs", async () => {
  const invalid = new Counter();
  invalid.duplicate = state({ id: "counter.set", description: "Duplicate" }, function () { return 0; });
  const empty = new ApplicationContract();
  assert.throws(() => mountComponentCapabilities(invalid, empty), { code: "DUPLICATE_ID" });
  assert.equal(empty.commands.size, 0);
  const first = new Counter(), second = new Counter();
  const firstScope = new ApplicationContract(), secondScope = new ApplicationContract();
  mountComponentCapabilities(first, firstScope);
  mountComponentCapabilities(second, secondScope);
  await first.setValue(1); await second.setValue(2);
  assert.equal(first.value, 1); assert.equal(second.value, 2);
  assert.throws(() => mountComponentCapabilities(new Counter(), firstScope), { code: "DUPLICATE_ID" });
});

test("metadata accessors and unknown fields reject without invoking code", () => {
  let getterCalls = 0;
  const metadata = { id: "value.set", description: "Set", inputSchema: { type: "boolean" } };
  Object.defineProperty(metadata, "verify", { get() { getterCalls++; throw new Error("Must not run"); } });
  assert.throws(() => command(metadata, function () {}), { code: "INVALID_DEFINITION" });
  assert.equal(getterCalls, 0);
  assert.throws(() => command({ id: "value.set", description: "Set", inputSchema: { type: "boolean" }, unexpected: true }, function () {}), { code: "INVALID_DEFINITION" });
  assert.throws(() => command({ id: "value.set", description: "Set" }, function () {}), { code: "INVALID_SCHEMA" });
  assert.throws(() => state({ id: "value.state", description: "State", subscribe: true }, function () {}), { code: "INVALID_DEFINITION" });
});

test("input schema is snapshotted and getters are never evaluated", async () => {
  const schema = { type: "integer", minimum: 0, maximum: 10 };
  const component = { set: command({ id: "value.set", description: "Set", inputSchema: schema }, function (value) { this.value = value; }) };
  schema.maximum = 100;
  mountComponentCapabilities(component, new ApplicationContract());
  await assert.rejects(component.set(50), { code: "INVALID_COMMAND_INPUT" });
  let calls = 0;
  const accessor = { type: "string" };
  Object.defineProperty(accessor, "maxLength", { enumerable: true, get() { calls++; return 20; } });
  assert.throws(() => command({ id: "value.set", description: "Set", inputSchema: accessor }, function () {}), { code: "INVALID_SCHEMA" });
  assert.equal(calls, 0);
});

test("component disposal during an unverified async command cannot report success", async () => {
  let finish;
  const component = { run: command({ id: "value.run", description: "Run", inputSchema: { type: "object", additionalProperties: false } },
    function () { return new Promise(resolve => { finish = resolve; }); }) };
  const contract = new ApplicationContract();
  const cleanup = mountComponentCapabilities(component, contract);
  const pending = component.run();
  await Promise.resolve();
  cleanup(); finish(true);
  await assert.rejects(pending, { code: "CONTRACT_CLOSED" });
});

test("verification failure remains semantic failure and absence is unverified", async () => {
  const component = { set: command({ id: "value.set", description: "Set", inputSchema: { type: "boolean" },
    verify() { return false; }
  }, function () { return true; }) };
  mountComponentCapabilities(component, new ApplicationContract());
  await assert.rejects(component.set(true), { code: "VERIFICATION_FAILED" });
  const unverified = { set: command({ id: "value.set", description: "Set", inputSchema: { type: "boolean" } }, function () {}) };
  mountComponentCapabilities(unverified, new ApplicationContract());
  assert.deepEqual((await unverified.set(true)).verification, { supported: false });
});

test("state subscriptions share the bounded journal and clean up once", () => {
  let notify, disposed = 0;
  const component = { value: 1, read: state({ id: "value.state", description: "State",
    subscribe(listener) { notify = listener; return () => { disposed++; }; }
  }, function () { return { value: this.value }; }) };
  const contract = new ApplicationContract();
  const cleanup = mountComponentCapabilities(component, contract);
  component.value = 2; notify();
  assert.equal(contract.events().events[0].stateId, "value.state");
  assert.deepEqual(component.read(), { value: 2 });
  cleanup(); notify(); contract.destroy();
  assert.equal(disposed, 1);
});

test("failed state subscription rolls back only this mount", () => {
  const contract = new ApplicationContract();
  contract.addFeature({ id: "existing", commands: [{ id: "existing.run", description: "Existing",
    inputSchema: { type: "object", additionalProperties: false }, execute() {} }], states: [] });
  let disposed = 0;
  const broken = {
    first: state({ id: "value.first", description: "First", subscribe() { return () => { disposed++; }; } }, function () { return 1; }),
    second: state({ id: "value.second", description: "Second", subscribe() { throw new Error("Subscription failed"); } }, function () { return 2; })
  };
  assert.throws(() => mountComponentCapabilities(broken, contract), /Subscription failed/);
  assert.deepEqual([...contract.commands.keys()], ["existing.run"]);
  assert.equal(contract.states.size, 0);
  assert.equal(disposed, 1);
});

test("input-bearing state queries and cooperative command cancellation retain engine validation", async () => {
  const component = { read: state({ id: "value.query", description: "Query", inputSchema: { type: "integer", minimum: 0 } }, function (value) { return { value }; }),
    run: command({ id: "value.run", description: "Run", inputSchema: { type: "object", additionalProperties: false } }, function (_input, { signal }) { return { cancelled: signal.aborted }; }) };
  mountComponentCapabilities(component, new ApplicationContract());
  assert.deepEqual(component.read(3), { value: 3 });
  assert.throws(() => component.read(-1), { code: "INVALID_COMMAND_INPUT" });
  const abort = new AbortController(); abort.abort();
  await assert.rejects(component.run({}, { signal: abort.signal }), { code: "CANCELLED" });
});

// Catalogue-only metadata on app commands: intents, evidence, agent: false.
test("command catalogue metadata is accepted when well formed and refused otherwise", async () => {
  const { command: define } = await import("../src/client/core/ComponentCapabilities.js");
  const run = () => {};
  assert.doesNotThrow(() => define({ id: "x.play", description: "Play", inputSchema: { type: "object" }, intents: ["play it"], evidence: "event" }, run));
  assert.doesNotThrow(() => define({ id: "x.toggle", description: "Toggle", inputSchema: { type: "object" }, agent: false }, run));
  for (const bad of [{ intents: "play" }, { intents: [""] }, { evidence: "maybe" }, { agent: true }]) {
    assert.throws(() => define({ id: "x.bad", description: "Bad", inputSchema: { type: "object" }, ...bad }, run), /INVALID_DEFINITION|intents|evidence|agent/u, JSON.stringify(bad));
  }
});
