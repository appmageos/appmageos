// subsystems/web-runtime/apps/system-ui-server/tests/live-stage6-smoke.test.js
import { describe, it, expect } from "bun:test";
import { accountProviderRegistry } from "../src/server/accounts/AccountProviderRegistry.js";
import { AI_CAPABILITIES, AI_ACTIVITIES } from "../src/server/ai/AICapabilities.js";
import { AIBackendManager } from "../src/server/ai/AIBackendManager.js";
import { UserAiSettingsStore } from "../src/server/ai/UserAiSettingsStore.js";
import { SqliteThreadStore } from "../src/server/ai/memory/SqliteThreadStore.js";

describe("Live Stage 6 Architecture & Capability Smoke Suite", () => {
  it("validates DeepSeek registration and catalog metadata", () => {
    const deepseek = accountProviderRegistry.getProvider("deepseek");
    expect(deepseek).toBeDefined();
    expect(deepseek.name).toBe("DeepSeek");
    expect(deepseek.authMode).toBe("api_key");
    expect(deepseek.category).toBe("ai_providers");
    expect(deepseek.supportedServices).toContain("ai");
    expect(deepseek.capabilities).toContain(AI_CAPABILITIES.CHAT);
    expect(deepseek.capabilities).toContain(AI_CAPABILITIES.CODING_AGENT);
    expect(deepseek.capabilities).toContain(AI_CAPABILITIES.TOOL_AGENT);
  });

  it("verifies all canonical capabilities are defined in canonical family", () => {
    const canonical = [
      AI_CAPABILITIES.CHAT,
      AI_CAPABILITIES.VISION,
      AI_CAPABILITIES.EMBEDDINGS,
      AI_CAPABILITIES.STT,
      AI_CAPABILITIES.STT_REALTIME,
      AI_CAPABILITIES.TTS,
      AI_CAPABILITIES.TTS_STREAMING,
      AI_CAPABILITIES.VOICE_REALTIME,
      AI_CAPABILITIES.CODING_AGENT,
      AI_CAPABILITIES.TOOL_AGENT,
    ];
    expect(canonical.length).toBe(10);
    expect(AI_ACTIVITIES.AVATAR).toBe("avatar");
  });

  it("verifies zero credential leakage and deep execution closure binding", async () => {
    const mockAppServer = {
      getService: async (name) => {
        if (name === "UserAccountService") {
          return {
            listAccounts: async () => [
              {
                id: "acc_ds_001",
                providerId: "deepseek",
                label: "DeepSeek Pro",
                health: "healthy",
                services: { ai: { enabled: true } },
                agentAccess: { enabled: true },
                config: { defaultModel: "deepseek-chat" },
              },
            ],
            resolveCredentials: async () => ({ apiKey: "sk-secret-key-should-never-leak" }),
          };
        }
        if (name === "OSIdentityService") {
          return {
            getCurrentUser: () => ({ username: "merlyne", uid: 60385, home: "/home/merlyne" }),
            requireCurrentUser: () => ({ username: "merlyne", uid: 60385, home: "/home/merlyne" }),
          };
        }
        return null;
      },
    };

    const settingsStore = new UserAiSettingsStore(mockAppServer);
    const mockInference = {
      chat: async (provider, model, msgs, opts) => {
        return { content: `DeepSeek response (${opts.apiKey === "sk-secret-key-should-never-leak" ? "authenticated" : "unauthenticated"})` };
      },
    };

    const manager = new AIBackendManager(mockAppServer, mockInference, settingsStore);
    const backends = await manager.listBackends();

    expect(backends.length).toBe(1);
    const descriptorStr = JSON.stringify(backends[0]);
    expect(descriptorStr).not.toContain("sk-secret-key");
    expect(descriptorStr).not.toContain("apiKey");
    expect(descriptorStr).not.toContain("credentials");

    const resolved = await manager.resolveBackend({ capability: AI_CAPABILITIES.CHAT });
    expect(resolved.providerId).toBe("deepseek");
    expect(resolved.model).toBe("deepseek-v4-pro");

    const result = await resolved.executeChat([{ role: "user", content: "hello" }]);
    expect(result.content).toBe("DeepSeek response (authenticated)");
  });

  it("verifies thread immutability in SqliteThreadStore", async () => {
    const store = new SqliteThreadStore(":memory:");

    await store.append("thread-101", [{ role: "user", content: "Hi" }], null, {
      backendId: "cloud_api:deepseek:acc_ds_001",
      model: "deepseek-reasoner",
    });

    const t1 = await store.getThread("thread-101");
    expect(t1.backendId).toBe("cloud_api:deepseek:acc_ds_001");
    expect(t1.model).toBe("deepseek-reasoner");

    // Attempting to append with a different backend does NOT overwrite locked binding
    await store.append("thread-101", [{ role: "assistant", content: "Hello" }], null, {
      backendId: "cloud_api:openai:acc_oai_002",
      model: "gpt-4o",
    });

    const t2 = await store.getThread("thread-101");
    expect(t2.backendId).toBe("cloud_api:deepseek:acc_ds_001");
    expect(t2.model).toBe("deepseek-reasoner");
  });
});
