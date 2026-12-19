import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { CliRuntimeManager } from "../src/server/ai/runtimes/CliRuntimeManager.js";
import { accountProviderRegistry } from "../src/server/accounts/AccountProviderRegistry.js";

for (const [providerId, appId, statusArgs] of [
  ["claude-code", "anthropic-claude-code", ["auth", "status"]],
  ["codex-cli", "openai-codex", ["login", "status"]]
]) {
  test(providerId + " resolves each account through its Box and never installs on a status read", async () => {
    const calls = [];
    const source = {
      cliArguments: async (...args) => { calls.push(args); return ["invalid"]; },
      removeCliProfile: async (...args) => { calls.push(args); },
      resolveCliInstallation: async () => null
    };
    const center = { providers: new Map([["cli", source]]) };
    const manager = new CliRuntimeManager(null);
    manager.appCenter = center;
    const work = await manager.getOrCreateAdapter(providerId, "work");
    const personal = await manager.getOrCreateAdapter(providerId, "personal");
    await expect(work.spawnProcess(["--version"])).rejects.toThrow("Invalid CLI Box command");
    await personal.boxArguments("/managed/folder");
    await manager.removeProfile(providerId, "work");
    expect(calls).toEqual([[appId, false, "work", undefined, undefined],
      [appId, false, "personal", undefined, "/managed/folder"], [appId, "work"]]);
    expect(manager.getAdapter("personal")).toBe(personal);
    expect(manager.getAdapter("work")).toBeNull();
    const provider = accountProviderRegistry.getProvider(providerId);
    expect(provider.getAuthSpec().fields).toEqual([]);
    const server = { getService: name => ({ AppCenterService: center, CliRuntimeManager: manager })[name] };
    const check = () => provider.verifyConnection({ id: "personal" }, null, server);
    expect((await check()).status).toBe("not_installed");
    source.resolveCliInstallation = async () => ({ boxId: "fixture" });
    for (const [code, status] of [[1, "unauthenticated"], [125, "error"], [0, "connected"]]) {
      personal.spawnProcess = async (args, options) => {
        expect(args).toEqual(statusArgs);
        expect(options.stdio).toBe("ignore");
        const child = new EventEmitter();
        setImmediate(() => child.emit("close", code));
        return child;
      };
      const result = await check();
      expect(result.status).toBe(status);
      expect(result.cliStatus.authenticated).toBe(code === 0);
      expect(result.cliStatus.boxId).toBe("fixture");
    }
  });
}
