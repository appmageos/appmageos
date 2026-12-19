import test from "node:test";
import assert from "node:assert/strict";
import CreatorRpc from "../src/server/rpc/CreatorRpc.js.transpiled.mjs";

const rpcWith = service => new CreatorRpc(null, { getService: async name => {
  assert.equal(name, "CreatorService");
  return service;
} });

test("CreatorRpc preserves stable success and typed failure envelopes", async () => {
  const rpc = rpcWith({
    capabilities: () => ({ discovery: true, scaffold: false }),
    doctor: async () => { throw Object.assign(new Error("Missing inventory"), { code: "CREATOR_INVENTORY_UNAVAILABLE" }); }
  });
  const capabilities = await rpc.capabilities();
  assert.equal(capabilities.ok, true);
  assert.equal(capabilities.operation, "create.capabilities");
  const failed = await rpc.doctor();
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, "CREATOR_INVENTORY_UNAVAILABLE");
  assert.equal(Object.hasOwn(failed.error, "stack"), false);
});

test("CreatorRpc exposes a bounded context-pack operation", async () => {
  const rpc = rpcWith({ context: async input => ({ ...input, digest: "sha256:test" }) });
  const result = await rpc.context({ projectId: "racing", phase: "build", artifactKind: "browser-game" });
  assert.equal(result.ok, true);
  assert.equal(result.operation, "create.context");
  assert.equal(result.data.projectId, "racing");
});
