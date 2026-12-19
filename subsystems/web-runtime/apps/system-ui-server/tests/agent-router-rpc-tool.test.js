import test from "node:test";
import assert from "node:assert/strict";
import { AgentToolRegistry, TOOL_DEFINITIONS, TOOL_PERMISSION_CATEGORY } from "../src/server/ai/tools/AgentToolRegistry.js";

const log = { info() {}, warn() {}, error() {}, debug() {} };

test("Assistant decorated RPC tool resolves installed contract and delegates without claiming post-state", async () => {
  const calls = [];
  const registry = new AgentToolRegistry({ invokeRpc: async (method, params) => {
    calls.push({ method, params });
    return { success: true };
  } }, log);
  registry.discovery = { readShard: async (kind) => {
    assert.equal(kind, "rpc");
    return { methods: [{ id: "SystemRpc.getStatus" }] };
  } };
  assert.equal(TOOL_DEFINITIONS.some(item => item.function.name === "os_rpc_call"), true);
  assert.equal(TOOL_DEFINITIONS.some(item => item.function.name === "os_cfg_call_rpc" || item.function.name === "os_cfg_list_rpc_methods"), false);
  assert.equal(TOOL_PERMISSION_CATEGORY.os_rpc_call, "osCfg");
  assert.equal(registry.requiresApproval("os_rpc_call"), true);
  const result = await registry.execute("os_rpc_call", { method: "SystemRpc.getStatus", params: {} }, {});
  assert.deepEqual(result, { ok: true, method: "SystemRpc.getStatus", dispatched: true, verified: false, result: { success: true } });
  assert.deepEqual(calls, [{ method: "SystemRpc.getStatus", params: {} }]);
});

test("Assistant decorated RPC tool rejects unknown contracts, self-elevation and unbounded values before delegation", async () => {
  let delegated = false;
  const registry = new AgentToolRegistry({ invokeRpc: async () => { delegated = true; } }, log);
  registry.discovery = { readShard: async () => ({ methods: [] }) };
  assert.equal((await registry.execute("os_rpc_call", { method: "OSElevationRpc.requestElevation" }, {})).code, "SELF_AUTHORIZATION_BLOCKED");
  assert.equal((await registry.execute("os_rpc_call", { method: "SystemRpc.getStatus", params: { text: "x".repeat(32_769) } }, {})).code, "INVALID_PARAMS");
  assert.equal((await registry.execute("os_rpc_call", { method: "SystemRpc.getStatus" }, {})).code, "UNKNOWN_RPC");
  assert.equal(delegated, false);
});

test("Assistant decorated RPC tool fails closed without authenticated router", async () => {
  const registry = new AgentToolRegistry({}, log);
  registry.discovery = { readShard: async () => ({ methods: [{ id: "SystemRpc.getStatus" }] }) };
  assert.equal((await registry.execute("os_rpc_call", { method: "SystemRpc.getStatus" }, {})).code, "RPC_CONTEXT_UNAVAILABLE");
});
