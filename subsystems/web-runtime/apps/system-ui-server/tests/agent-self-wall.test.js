// The Assistant's own controls can't be reached through its raw RPC tools,
// whichever path and whichever method -- including methods added later.
import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentToolRegistry, isAssistantSelfService } from "../src/server/ai/tools/AgentToolRegistry.js";

test("assistant services are walled off by prefix", () => {
  for (const s of ["AIAgentService", "AiAgentRpc", "SubAgentManager", "AgentTriggerService", "AgentShortcutRpc", "OSElevationRpc", "UserAccountService"]) assert.equal(isAssistantSelfService(s), true, s);
  for (const s of ["SystemRpc", "WallpaperRpc", "CalendarRpc", "MediaRpc"]) assert.equal(isAssistantSelfService(s), false, s);
});

test("the RPC path refuses Assistant RPC classes, including future ones", async () => {
  const registry = Object.create(AgentToolRegistry.prototype);
  for (const method of ["AiAgentRpc.chat", "AgentShortcutRpc.submit", "OSElevationRpc.grant"]) {
    const out = await registry._osRpcCall({ method, params: {} });
    assert.equal(out.code, "SELF_AUTHORIZATION_BLOCKED", method);
  }
});

test("a refused command stays refused however it is quoted and spaced", () => {
  const registry = Object.create(AgentToolRegistry.prototype);
  let seed = 7;
  const next = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  const quoted = (word) => {
    let out = "";
    for (let i = 0; i < word.length;) {
      const part = word.slice(i, i += 1 + next(6));
      out += [part, `'${part}'`, `"${part}"`, `\\${part}`, `""${part}`][next(5)];
    }
    return out;
  };
  const spaces = () => [" ", "  ", "\t", " \\\n "][next(4)];
  for (const words of [["os-cfg", "rpc", "call", "AiAgentRpc.answerApproval"], ["os-cfg", "rpc", "call", "OSElevationRpc.grant"], ["/usr/bin/os-cfg", "rpc", "call", "AiAgentRpc.setThreadMode"]]) {
    for (let i = 0; i < 300; i += 1) {
      const line = ["", "true;", "cd / &&", "env"][next(4)] + " " + words.map(quoted).reduce((a, b) => a + spaces() + b);
      assert.equal(registry.checkExclusion("run_shell_command", { command: line }, "/home/u").excluded, true, line);
    }
  }
});
