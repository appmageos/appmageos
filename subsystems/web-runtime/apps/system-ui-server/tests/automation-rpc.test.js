import test from "node:test";
import assert from "node:assert/strict";
import AutomationRpc from "../src/server/rpc/AutomationRpc.js.transpiled.mjs";

function rpcWith(service, execution = {}) {
  return new AutomationRpc(null, {
    getService: async name => {
      if (name === "AutomationCatalogService") return service;
      if (name === "AutomationExecutionService") return execution;
      assert.fail(`Unexpected service: ${name}`);
    }
  });
}

test("AutomationRpc returns stable discovery envelopes", async () => {
  const rpc = rpcWith({
    capabilities: () => ({ discovery: true, execution: false }),
    search: async (query, options) => ({ query, options, artifacts: [] })
  }, {
    capabilities: () => ({ actions: { run: true, effects: ["read"] } })
  });
  const capabilities = await rpc.capabilities();
  assert.equal(capabilities.ok, true);
  assert.equal(capabilities.operation, "automate.capabilities");
  assert.equal(capabilities.data.execution.actions.run, true);
  const search = await rpc.search({ query: "theme", options: { namespace: "system" } });
  assert.equal(search.data.query, "theme");
});

test("AutomationRpc keeps typed catalog errors machine-readable", async () => {
  const rpc = rpcWith({
    describe: async () => { throw Object.assign(new Error("Missing"), { code: "ARTIFACT_NOT_FOUND" }); }
  });
  const result = await rpc.describe({ reference: "system:missing" });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "ARTIFACT_NOT_FOUND");
  assert.equal(Object.hasOwn(result.error, "stack"), false);
});

test("AutomationRpc exposes planning while preserving the non-executing boundary", async () => {
  const rpc = rpcWith({
    describe: async reference => ({ namespace: "system", id: reference.split(":").at(-1), version: "1.0.0" }),
    plan: async (reference, parameters, environment) => ({ reference, parameters, environment, digest: "sha256:plan" })
  }, {
    planningEnvironment: () => ({ capabilities: ["desktop.windows.read"], targetFingerprint: "sha256:handler" })
  });
  const result = await rpc.plan({ reference: "system:org.appmage.read", parameters: { value: 1 }, environment: {} });
  assert.equal(result.ok, true);
  assert.equal(result.operation, "automate.plan");
  assert.equal(result.data.parameters.value, 1);
  assert.deepEqual(result.data.environment.capabilities, ["desktop.windows.read"]);
  assert.equal(result.data.environment.targetFingerprint, "sha256:handler");
});

test("AutomationRpc exposes execution, cancellation, and durable history envelopes", async () => {
  const execution = {
    run: async plan => ({ id: "execution.example", plan }),
    cancel: id => ({ accepted: true, executionId: id }),
    show: async id => ({ id }),
    history: async ({ limit }) => [{ id: `execution.limit-${limit}` }],
    doctor: async () => ({ ok: true })
  };
  const rpc = rpcWith({}, execution);
  assert.equal((await rpc.run({ plan: { example: true } })).data.id, "execution.example");
  assert.equal((await rpc.cancel({ executionId: "execution.example" })).data.accepted, true);
  assert.equal((await rpc.execution({ executionId: "execution.example" })).data.id, "execution.example");
  assert.equal((await rpc.history({ limit: 5 })).data[0].id, "execution.limit-5");
  assert.equal((await rpc.executionDoctor()).data.ok, true);
});
