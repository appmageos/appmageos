// The Assistant's own controls can't be reached through its raw RPC tools,
// whichever path and whichever method -- including methods added later.
import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentToolRegistry, isAssistantSelfService } from "../src/server/ai/tools/AgentToolRegistry.js";

test("assistant services are walled off by prefix", () => {
  for (const s of ["AIAgentService", "AiAgentRpc", "SubAgentManager", "AgentTriggerService", "AgentShortcutRpc", "OSElevationRpc", "UserAccountService"]) assert.equal(isAssistantSelfService(s), true, s);
  for (const s of ["SystemRpc", "WallpaperRpc", "CalendarRpc", "MediaRpc"]) assert.equal(isAssistantSelfService(s), false, s);
});

test("the service-level path refuses any Assistant method, not only the old named five", async () => {
  const registry = Object.create(AgentToolRegistry.prototype);
  let called = false;
  registry.appServer = { getService: async () => ({ converse: () => { called = true; return "ran"; }, createTrigger: () => { called = true; } }) };
  for (const method of ["AIAgentService.converse", "AIAgentService.createTrigger", "AIAgentService.setThreadModel"]) {
    const out = await registry._osCfgCallRpc({ method, params: {} });
    assert.match(String(out.error || ""), /cannot be called/u, method);
  }
  assert.equal(called, false);
});

test("the RPC path refuses Assistant RPC classes, including future ones", async () => {
  const registry = Object.create(AgentToolRegistry.prototype);
  for (const method of ["AiAgentRpc.chat", "AgentShortcutRpc.submit", "OSElevationRpc.grant"]) {
    const out = await registry._osRpcCall({ method, params: {} });
    assert.equal(out.code, "SELF_AUTHORIZATION_BLOCKED", method);
  }
});
