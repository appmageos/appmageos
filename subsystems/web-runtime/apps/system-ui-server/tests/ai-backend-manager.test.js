import { describe, it, expect, beforeEach } from "bun:test";
import { AIBackendManager } from "../src/server/ai/AIBackendManager.js";
import { AI_CAPABILITIES, AI_ACTIVITIES } from "../src/server/ai/AICapabilities.js";
import { UserAiSettingsStore } from "../src/server/ai/UserAiSettingsStore.js";
import { SqliteThreadStore } from "../src/server/ai/memory/SqliteThreadStore.js";
import { AccountProviderRegistry } from "../src/server/accounts/AccountProviderRegistry.js";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

describe("Stage 6: AIBackendManager and AI Settings Subsystem", () => {
  let tmpDir;
  let mockAppServer;
  let mockInferenceManager;
  let mockAccountService;
  let mockIdentityService;
  let mockElevationService;
  let settingsStore;
  let backendManager;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-backend-test-"));
    const userConfigDir = path.join(tmpDir, "user-config");
    const deviceConfigDir = path.join(tmpDir, "device-config");
    fs.mkdirSync(userConfigDir, { recursive: true });
    fs.mkdirSync(deviceConfigDir, { recursive: true });

    mockIdentityService = {
      getCurrentUser: () => ({ username: "testuser", uid: 1000, gid: 1000, home: userConfigDir }),
      requireCurrentUser: () => ({ username: "testuser", uid: 1000, gid: 1000, home: userConfigDir }),
    };

    mockElevationService = {
      evaluateAuthorization: async () => ({ decision: "ALLOW", authorized: true }),
    };

    const mockOsConfig = {
      getCurrentUserConfigDir: () => userConfigDir,
      getDeviceConfigDir: () => deviceConfigDir,
    };

    mockInferenceManager = {
      chat: async (provider, model, messages, options) => ({ role: "assistant", content: `Echo from ${provider}:${model}` }),
      streamChat: async function* (provider, model, messages, options) { yield `Chunk from ${provider}:${model}`; },
      analyzeImage: async (provider, model, prompt, image, options) => ({ text: `Analyzed with ${provider}:${model}` }),
      createEmbeddings: async (provider, model, text, options) => ({ embeddings: [0.01, 0.02, 0.03], model }),
      synthesizeSpeech: async (provider, model, options) => ({ audioBase64: "dGVzdC1hdWRpbw==", mimeType: "audio/mp3" }),
      transcribeAudio: async (provider, model, options) => ({ text: "Transcribed text" }),
      // No providerId used in this file is registered via AIInferenceManager.registerLocalProvider()
      // -- keeps existing "local.handler" escape-hatch coverage intact (§9's dispatch check is
      // `backend.type === "local" && !isRegisteredProvider(...)`).
      isRegisteredProvider: () => false,
    };

    mockAccountService = {
      _accounts: [
        {
          id: "acc-openai-1",
          providerId: "openai",
          providerName: "OpenAI",
          label: "My OpenAI",
          scope: "user",
          health: "connected",
          authMode: "api_key",
          services: { ai: { enabled: true } },
          agentAccess: { enabled: true, services: ["ai"] },
        },
        {
          id: "acc-deepgram-1",
          providerId: "deepgram",
          providerName: "Deepgram",
          label: "My Deepgram",
          scope: "user",
          health: "connected",
          authMode: "api_key",
          services: { ai: { enabled: true } },
          agentAccess: { enabled: true, services: ["ai"] },
        },
        {
          id: "acc-elevenlabs-1",
          providerId: "elevenlabs",
          providerName: "ElevenLabs",
          label: "My ElevenLabs",
          scope: "user",
          health: "connected",
          authMode: "api_key",
          services: { ai: { enabled: true } },
          agentAccess: { enabled: true, services: ["ai"] },
        },
        {
          id: "acc-gemini-1",
          providerId: "gemini",
          providerName: "Google Gemini",
          label: "My Gemini",
          scope: "user",
          health: "connected",
          authMode: "api_key",
          services: { ai: { enabled: true } },
          agentAccess: { enabled: true, services: ["ai"] },
        },
        {
          id: "acc-deepseek-1",
          providerId: "deepseek",
          providerName: "DeepSeek",
          label: "My DeepSeek",
          scope: "user",
          health: "connected",
          authMode: "api_key",
          services: { ai: { enabled: true } },
          agentAccess: { enabled: true, services: ["ai"] },
        },
        {
          id: "acc-anthropic-restricted",
          providerId: "anthropic",
          providerName: "Anthropic",
          label: "Restricted Claude",
          scope: "user",
          health: "connected",
          authMode: "api_key",
          services: { ai: { enabled: true } },
          agentAccess: { enabled: false, services: [] }, // Contextual authorization: agent access disabled
        },
      ],
      listAccounts: function({ service } = {}) {
        return this._accounts;
      },
      resolveCredentials: async function(accountId, { service } = {}) {
        return { apiKey: `secret-key-for-${accountId}` };
      },
      _serviceDefaults: {
        ai: "acc-openai-1",
      },
    };

    mockAppServer = {
      getService: (name) => {
        if (name === "UserAccountService") return mockAccountService;
        if (name === "OSIdentityService") return mockIdentityService;
        if (name === "OSElevationService") return mockElevationService;
        if (name === "OSConfigurationService") return mockOsConfig;
        return null;
      },
    };

    settingsStore = new UserAiSettingsStore(mockAppServer, mockOsConfig, mockIdentityService, mockElevationService);
    backendManager = new AIBackendManager(mockAppServer, mockInferenceManager, settingsStore);
  });

  it("registers DeepSeek properly in AccountProviderRegistry", () => {
    const registry = new AccountProviderRegistry();
    const deepseek = registry.getProvider("deepseek");
    expect(deepseek).toBeTruthy();
    expect(deepseek.name).toBe("DeepSeek");
    expect(deepseek.capabilities).toContain("chat");
    expect(deepseek.capabilities).toContain("tool-agent");
    expect(deepseek.capabilities).toContain("coding-agent");
  });

  it("lists all backends with zero credential leaks in descriptors", async () => {
    const backends = await backendManager.listBackends();
    expect(backends.length).toBe(6);

    for (const b of backends) {
      expect(b.id).toBeDefined();
      expect(b.name).toBeDefined();
      expect(b.capabilities.length).toBeGreaterThan(0);
      expect(b.health).toBe("healthy");
      // Zero secrets verification
      expect(b.apiKey).toBeUndefined();
      expect(b.secret).toBeUndefined();
      expect(b.token).toBeUndefined();
      expect(b.credentials).toBeUndefined();
      expect(JSON.stringify(b)).not.toContain("secret-key");
    }
  });

  it("resolves all canonical capabilities across providers", async () => {
    // 1. chat
    const chatRes = await backendManager.resolveBackend({ capability: AI_CAPABILITIES.CHAT });
    expect(chatRes.backendId).toContain("openai");
    expect(chatRes.model).toBeDefined();

    // 2. vision
    const visionRes = await backendManager.resolveBackend({ capability: AI_CAPABILITIES.VISION });
    expect(["openai", "gemini"]).toContain(visionRes.providerId);
    const visionExec = await visionRes.executeVision("What is in this image?", "base64image");
    expect(visionExec.text).toBeDefined();

    // 3. embeddings
    const embRes = await backendManager.resolveBackend({ capability: AI_CAPABILITIES.EMBEDDINGS });
    expect(["openai", "gemini"]).toContain(embRes.providerId);
    const embExec = await embRes.executeEmbeddings("hello world");
    expect(embExec.embeddings).toBeDefined();

    // 4. stt
    const sttRes = await backendManager.resolveBackend({ capability: AI_CAPABILITIES.STT });
    expect(["deepgram", "openai"]).toContain(sttRes.providerId);

    // 5. stt-realtime
    const sttRtRes = await backendManager.resolveBackend({ capability: AI_CAPABILITIES.STT_REALTIME });
    expect(sttRtRes.providerId).toBe("deepgram");

    // 6. tts
    const ttsRes = await backendManager.resolveBackend({ capability: AI_CAPABILITIES.TTS });
    expect(["elevenlabs", "openai", "deepgram"]).toContain(ttsRes.providerId);

    // 7. tts-streaming
    const ttsStreamRes = await backendManager.resolveBackend({ capability: AI_CAPABILITIES.TTS_STREAMING });
    expect(["elevenlabs", "deepgram"]).toContain(ttsStreamRes.providerId);

    // 8. voice-realtime (via OpenAI or mock)
    const voiceRtRes = await backendManager.resolveBackend({ capability: AI_CAPABILITIES.VOICE_REALTIME });
    expect(voiceRtRes.providerId).toBe("openai");

    // 9. coding-agent (DeepSeek, OpenAI, etc.)
    const codingRes = await backendManager.resolveBackend({ capability: AI_CAPABILITIES.CODING_AGENT });
    expect(["deepseek", "openai"]).toContain(codingRes.providerId);

    // 10. tool-agent (DeepSeek, OpenAI, Gemini)
    const toolRes = await backendManager.resolveBackend({ capability: AI_CAPABILITIES.TOOL_AGENT });
    expect(["openai", "gemini", "deepseek"]).toContain(toolRes.providerId);
  });

  it("resolves avatar activity to underlying chat and tts capabilities", async () => {
    const avatarChat = await backendManager.resolveBackend({ activity: AI_ACTIVITIES.AVATAR });
    expect(avatarChat.capability).toBe(AI_CAPABILITIES.CHAT);

    const avatarTts = await backendManager.resolveBackend({ activity: "tts", capability: "tts" });
    expect(avatarTts.capability).toBe(AI_CAPABILITIES.TTS);
  });

  it("supports directly registered local backends without an Online Account", async () => {
    backendManager.registerLocalBackend({
      id: "local:llama3:test",
      name: "Local Llama 3 (Ollama)",
      capabilities: [AI_CAPABILITIES.CHAT, AI_CAPABILITIES.TOOL_AGENT],
      models: ["llama3.2:3b"],
      handler: {
        chat: async (messages, opts) => ({ role: "assistant", content: `Local response from ${opts.model}` }),
      },
    });

    const resolved = await backendManager.resolveBackend({
      preferredBackend: "local:llama3:test",
      mode: "fixed",
    });

    expect(resolved.backendId).toBe("local:llama3:test");
    expect(resolved.type).toBe("local");
    const reply = await resolved.executeChat([{ role: "user", content: "Hi" }]);
    expect(reply.content).toContain("Local response from llama3.2:3b");
  });

  it("enforces contextual agentAccess authorization without affecting provider health", async () => {
    // Anthropic account is healthy in listBackends
    const all = await backendManager.listBackends();
    const anthropic = all.find((b) => b.providerId === "anthropic");
    expect(anthropic.health).toBe("healthy");
    expect(anthropic.agentAccess.enabled).toBe(false);

    // When requireAgentAccess is true, resolution must reject the restricted backend
    expect(
      backendManager.resolveBackend({
        preferredBackend: anthropic.id,
        mode: "fixed",
        requireAgentAccess: true,
      })
    ).rejects.toThrow("agent access disabled");
  });

  it("enforces fixed vs auto policy: fails without silent fallback when fixed backend is missing", async () => {
    expect(
      backendManager.resolveBackend({
        preferredBackend: "cloud:nonexistent:acc999",
        mode: "fixed",
      })
    ).rejects.toThrow("is not configured or not found");
  });

  it("persists and locks thread-bound backendId and model (immutability)", async () => {
    const threadDbPath = path.join(tmpDir, "user-config", "threads.db");
    const threadStore = new SqliteThreadStore(threadDbPath);
    await threadStore.init();

    const threadId = "thread-fixed-001";
    await threadStore.append(
      threadId,
      [{ role: "user", content: "Start conversation" }],
      null,
      { backendId: "cloud:deepseek:acc-deepseek-1", model: "deepseek-chat" }
    );

    const thread = await threadStore.getThread(threadId);
    expect(thread.backendId).toBe("cloud:deepseek:acc-deepseek-1");
    expect(thread.model).toBe("deepseek-chat");

    // Second turn with different options must NOT overwrite thread-bound backend
    await threadStore.append(
      threadId,
      [{ role: "user", content: "Second turn" }],
      null,
      { backendId: "cloud:openai:acc-openai-1", model: "gpt-4o" }
    );

    const threadTurn2 = await threadStore.getThread(threadId);
    expect(threadTurn2.backendId).toBe("cloud:deepseek:acc-deepseek-1");
    expect(threadTurn2.model).toBe("deepseek-chat");

    await threadStore.close();
  });

  it("reports overall system capabilities and Assistant readiness", async () => {
    const caps = await backendManager.getSystemCapabilities();
    expect(caps.assistantAvailable).toBe(true);
    expect(caps.chatAvailable).toBe(true);
    expect(caps.voiceMode.available).toBe(true);
    expect(caps.voiceMode.missing).toEqual([]);
    expect(caps.activeBackendCount).toBe(6);
    expect(caps.capabilities).toContain(AI_CAPABILITIES.CHAT);
    expect(caps.capabilities).toContain(AI_CAPABILITIES.VISION);
    expect(caps.capabilities).toContain(AI_CAPABILITIES.EMBEDDINGS);
    expect(caps.capabilities).toContain(AI_CAPABILITIES.STT);
    expect(caps.capabilities).toContain(AI_CAPABILITIES.TTS);
  });

  it("gates voiceMode separately when speech or chat providers are missing", async () => {
    // 1. Coding-agent only environment (Claude Code CLI / Codex only)
    const codingOnlyManager = new AIBackendManager(null, null, null);
    codingOnlyManager.registerLocalBackend({
      id: "cli:claude-code:acc_test",
      name: "Claude Code CLI",
      capabilities: [AI_CAPABILITIES.CODING_AGENT],
      models: ["claude-3-7-sonnet"],
      health: "healthy",
      handler: { executeTurn: async () => ({ type: "message", content: "code done" }) }
    });

    const codingCaps = await codingOnlyManager.getSystemCapabilities();
    expect(codingCaps.assistantAvailable).toBe(true); // Assistant UI unblocked for coding threads
    expect(codingCaps.chatAvailable).toBe(false); // No general chat LLM
    expect(codingCaps.codingAgentAvailable).toBe(true);
    expect(codingCaps.voiceMode.available).toBe(false);
    expect(codingCaps.voiceMode.missing).toContain("chat");
    expect(codingCaps.voiceMode.missing).toContain("stt-realtime");
    expect(codingCaps.voiceMode.missing).toContain("tts-streaming");

    // 2. Chat-only environment (e.g. OpenAI key, but no Deepgram real-time speech key)
    const chatOnlyManager = new AIBackendManager(null, null, null);
    chatOnlyManager.registerLocalBackend({
      id: "local:chat:openai",
      name: "OpenAI Chat",
      capabilities: [AI_CAPABILITIES.CHAT, AI_CAPABILITIES.STT, AI_CAPABILITIES.TTS],
      models: ["gpt-4o"],
      health: "healthy",
      handler: { chat: async () => ({ role: "assistant", content: "hello" }) }
    });

    const chatCaps = await chatOnlyManager.getSystemCapabilities();
    expect(chatCaps.assistantAvailable).toBe(true);
    expect(chatCaps.chatAvailable).toBe(true);
    expect(chatCaps.voiceMode.available).toBe(false);
    expect(chatCaps.voiceMode.missing).not.toContain("chat");
    expect(chatCaps.voiceMode.missing).toContain("stt-realtime");
    expect(chatCaps.voiceMode.missing).toContain("tts-streaming");
  });

  // local-ai-engine-architecture.md §8: qualityTier passthrough + non-invasive quality nudge.
  it("registerLocalBackend passes qualityTier through listBackends() unmodified", () => {
    backendManager.registerLocalBackend({
      id: "local-ai-engine",
      name: "Local AI (on-device)",
      capabilities: [AI_CAPABILITIES.CHAT],
      models: ["qwen3-0.6b"],
      qualityTier: "minimal",
      handler: { chat: async () => ({ role: "assistant", content: "hi" }) },
    });
    return backendManager.listBackends({}).then((backends) => {
      const local = backends.find((b) => b.id === "local-ai-engine");
      expect(local.qualityTier).toBe("minimal");
    });
  });

  it("a backend registered without qualityTier omits the field entirely, not a guessed default", () => {
    backendManager.registerLocalBackend({
      id: "local-no-tier",
      name: "Untiered local backend",
      capabilities: [AI_CAPABILITIES.TOOL_AGENT],
      handler: { chat: async () => ({ role: "assistant", content: "hi" }) },
    });
    return backendManager.listBackends({}).then((backends) => {
      const local = backends.find((b) => b.id === "local-no-tier");
      expect("qualityTier" in local).toBe(false);
    });
  });

  it("getSystemCapabilities() flags a minimal-tier backend that's actually resolved for an activity", async () => {
    // Fixture defaults the "ai" service to acc-openai-1 -- clear it so auto-resolution falls
    // through to capable[0], which is this local backend (local backends list before Online
    // Accounts in listBackends()'s own construction order). This isolates the no-explicit-default
    // case, which is exactly the out-of-the-box scenario §9 cares about.
    mockAccountService._serviceDefaults.ai = null;
    backendManager.registerLocalBackend({
      id: "local-ai-engine",
      name: "Local AI (on-device)",
      capabilities: [AI_CAPABILITIES.CHAT, AI_CAPABILITIES.TOOL_AGENT],
      models: ["qwen3-0.6b"],
      qualityTier: "minimal",
      handler: { chat: async () => ({ role: "assistant", content: "hi" }) },
    });
    const caps = await backendManager.getSystemCapabilities();
    const warning = caps.qualityWarnings.find((w) => w.activity === AI_ACTIVITIES.CHAT && w.tier === "minimal");
    expect(warning).toBeTruthy();
    // 2026-09-14, explicit product direction: name the actual recommended upgrade (Gemini 3.8
    // Flash for LLM-shaped activities), not a generic "connect a better account" -- this exact
    // reason string is shared verbatim by both the Settings quality hint and the Agent app's
    // in-thread system note (AIAgentService._maybeNotifyQualityWarning).
    // The way up is the AppMage Account, not a provider's name.
    expect(warning.reason).toContain("Sign in to your AppMage Account");
  });

  it("getSystemCapabilities() reports no quality warning when the resolved backend has no declared tier", async () => {
    const caps = await backendManager.getSystemCapabilities();
    // Fixture's OpenAI/Gemini/etc. accounts never set qualityTier, so no warnings should appear
    // for any activity purely from this baseline fixture.
    expect(caps.qualityWarnings).toEqual([]);
  });
});

describe("AIBackendManager._getDefaultModel — real bug fix for hyphenated realtime-voice capability keys", () => {
  // Regression test: `activity`/`capability` for realtime voice are the hyphenated
  // AI_CAPABILITIES strings ("stt-realtime", "tts-streaming"), but DEFAULT_MODELS_PER_PROVIDER's
  // keys are plain ("stt"/"tts" for local-ai-engine) or camelCase ("sttRealtime"/"ttsStreaming"
  // for deepgram) -- neither has a literal "stt-realtime"/"tts-streaming" key, so a naive lookup
  // always missed and fell through to `providerDefaults.chat` (the wrong model entirely).
  const backendManager = new AIBackendManager(null, null, null);

  it("strips '-realtime' and tries the plain capability for local-ai-engine (no sttRealtime key exists)", () => {
    expect(backendManager._getDefaultModel("local-ai-engine", "stt-realtime", "stt-realtime")).toBe("moonshine-tiny");
  });

  it("strips '-streaming' and tries the plain capability for local-ai-engine (no ttsStreaming key exists)", () => {
    expect(backendManager._getDefaultModel("local-ai-engine", "tts-streaming", "tts-streaming")).toBe("piper-en-ljspeech");
  });

  it("still resolves deepgram's realtime models correctly (both the literal and stripped key exist there)", () => {
    expect(backendManager._getDefaultModel("deepgram", "stt-realtime", "stt-realtime")).toBe("nova-3");
    expect(backendManager._getDefaultModel("deepgram", "tts-streaming", "tts-streaming")).toBe("deepgram-aura-tts");
  });

  it("never falls through to the chat model for a realtime voice capability when a real stt/tts default exists", () => {
    const model = backendManager._getDefaultModel("local-ai-engine", "stt-realtime", "stt-realtime");
    expect(model).not.toBe("qwen3-0.6b");
  });
});
