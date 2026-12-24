import test from "node:test";
import assert from "node:assert/strict";
import { ApplicationContract } from "../src/client/core/ApplicationContract.js";
import { UiController } from "../src/client/core/UiController.js";
import { OsAppShellBase } from "../src/client/components/app-shell/OsAppShellBase.js";

const empty = { type: "object", additionalProperties: false };
const feature = execute => ({ id: "test", commands: [{ id: "test.command", description: "Test capability", inputSchema: empty, execute }], states: [] });

test("contract validates schemas and rejects duplicate IDs without replacing handlers", async () => {
  const contract = new ApplicationContract();
  contract.addFeature(feature(() => 42));
  assert.throws(() => contract.addFeature(feature(() => 0)), { code: "DUPLICATE_ID" });
  assert.throws(() => contract.addFeature({ id: "bad", commands: [{ id: "bad.schema", description: "Bad", inputSchema: { type: "string", pattern: "a" }, execute() {} }] }), { code: "INVALID_SCHEMA" });
  assert.equal((await contract.execute("test.command")).result, 42);
  await assert.rejects(contract.execute("test.command", { unknown: 1 }), { code: "INVALID_COMMAND_INPUT" });
  await assert.rejects(contract.execute("test.command", { value: Infinity }), { code: "INVALID_PAYLOAD" });
  await assert.rejects(contract.execute("missing"), { code: "COMMAND_NOT_FOUND" });
});

test("verification failure is not dispatch success; absence remains unsupported", async () => {
  const contract = new ApplicationContract();
  const definition = feature(() => true);
  definition.commands[0].verify = () => ({ passed: false });
  contract.addFeature(definition);
  await assert.rejects(contract.execute("test.command"), { code: "VERIFICATION_FAILED" });
  const unverified = new ApplicationContract(); unverified.addFeature(feature(() => true));
  assert.deepEqual((await unverified.execute("test.command")).verification, { supported: false });
});

test("a command that settles overlap itself neither waits for a stuck command nor holds others back", async () => {
  let settle;
  const contract = new ApplicationContract();
  const definition = feature(() => new Promise(resolve => { settle = resolve; }));
  definition.commands.push({ ...feature(() => "done").commands[0], id: "test.light", overlaps: true });
  contract.addFeature(definition);
  const stuck = contract.execute("test.command");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await contract.execute("test.light")).result, "done");
  await assert.rejects(contract.execute("test.command"), { code: "COMMAND_BUSY" }, "the stuck command still holds its turn");
  settle(null);
  await stuck;
  assert.equal(contract.busy, false);
});

test("timeout retains mutation lease until underlying work actually settles", async () => {
  let settle;
  const contract = new ApplicationContract();
  const definition = feature(() => new Promise(resolve => { settle = resolve; }));
  definition.commands[0].timeoutMs = 5;
  contract.addFeature(definition);
  await assert.rejects(contract.execute("test.command"), { code: "COMMAND_TIMEOUT" });
  await assert.rejects(contract.execute("test.command"), { code: "COMMAND_BUSY" });
  settle(null);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(contract.busy, false);
  const cancelled = new AbortController(); cancelled.abort();
  await assert.rejects(contract.execute("test.command", {}, { signal: cancelled.signal }), { code: "CANCELLED" });
});

test("event journal is bounded, detects missed/incarnation cursors and disposes model subscriptions", () => {
  const contract = new ApplicationContract();
  let notify; let disposed = 0;
  contract.addFeature({ id: "test", states: [{ id: "test.state", description: "Test state", inputSchema: empty,
    read: () => ({ ready: true }), subscribe: listener => { notify = listener; return () => disposed++; } }] });
  for (let index = 0; index < 140; index++) notify();
  assert.equal(contract.journal.length, 128);
  assert.equal(contract.events({ after: 0 }).gap, true);
  assert.equal(contract.events({ after: 139 }).events.length, 1);
  assert.equal(contract.events({ after: 139, incarnation: "old" }).gap, true);
  assert.equal(contract.read("test.state").value.ready, true);
  contract.destroy(); notify();
  assert.equal(disposed, 1); assert.equal(contract.journal.length, 0);
  assert.throws(() => contract.read("test.state"), { code: "CONTRACT_CLOSED" });
});

test("UiController refuses a generation change during command verification", async () => {
  const controller = Object.create(UiController.prototype);
  controller.instanceId = "controller-one";
  controller.generation = 1;
  controller.commands = new Map([["test.command", { run: async () => { controller.generation = 2; return true; }, verify: () => true }]]);
  controller.semanticState = () => ({ controllerInstanceId: controller.instanceId, generation: controller.generation });
  await assert.rejects(controller.executeSemantic({ kind: "command", id: "test.command" }), { code: "STALE_TARGET" });
});

// A click or a page read reported "no semantic verifier" although its result is the proof.
test("a command whose evidence is its result is verified by that result through the UI controller", async () => {
  const contract = new ApplicationContract();
  const definition = feature(() => ({ clicked: "Accept" }));
  definition.commands[0].evidence = "result";
  contract.addFeature(definition);
  const seen = [];
  contract.connectUi({ registerCommand: (descriptor) => { seen.push(descriptor); return () => {}; } });
  const command = seen.find((d) => d.id === "test.command");
  const outcome = await command.run({});
  assert.deepEqual(await command.verify({}, outcome), { passed: true, scope: "command-result" });
  const plain = new ApplicationContract(); plain.addFeature(feature(() => 1));
  const others = []; plain.connectUi({ registerCommand: (d) => { others.push(d); return () => {}; } });
  assert.equal(others.find((d) => d.id === "test.command").verify, undefined, "no declaration, still unsupported");
});

// Run 19: the Assistant got only "does not match the schema" and guessed twice.
test("a schema mismatch names the field and what was wrong", async () => {
  const { validateContractInput } = await import("../src/client/core/ApplicationContract.js");
  const schema = { type: "object", additionalProperties: false, required: ["text"], properties: { text: { type: "string", maxLength: 10 }, target: { type: "string" }, count: { type: "integer", minimum: 1 } } };
  const message = (input) => { try { validateContractInput(input, schema); return "valid"; } catch (error) { return error.message; } };
  assert.match(message({ text: "x", field: "search" }), /input has unknown field field; allowed: text, target, count/u);
  assert.match(message({ target: "search" }), /input is missing required text/u);
  assert.match(message({ text: 5 }), /input\.text must be text, not 5/u);
  assert.match(message({ text: "x", count: 0 }), /input\.count must be at least 1/u);
  assert.equal(message({ text: "red shoes" }), "valid");
});
