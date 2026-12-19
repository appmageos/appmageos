import { test, expect, describe } from "bun:test";

import { AIInferenceManager } from "../src/server/ai/AIInferenceManager.js";

/** Fake provider matching the exact contract AIInferenceManager._getProvider() relies on for
 * every provider class, cloud or local: `new ProviderClass(appServer, manager)` then
 * `initialize({apiKey, model, modelSettings, providerSettings})`. */
class FakeLocalProvider {
  constructor(appServer, manager) {
    this.appServer = appServer;
    this.manager = manager;
    this.initializeCalls = [];
  }
  async initialize(config) {
    this.initializeCalls.push(config);
    this.apiConfig = config;
  }
  async chat(messages) {
    return { role: "assistant", content: `local-echo:${this.apiConfig.model}:${this.apiConfig.providerSettings?.marker}` };
  }
}

describe("AIInferenceManager local provider registration (§9: local is one among all the providers)", () => {
  test("isRegisteredProvider is false for an unregistered name", () => {
    const manager = new AIInferenceManager(null);
    expect(manager.isRegisteredProvider("local-ai-engine")).toBe(false);
  });

  test("isRegisteredProvider is true for a cloud PROVIDER_CLASSES entry", () => {
    const manager = new AIInferenceManager(null);
    expect(manager.isRegisteredProvider("openai")).toBe(true);
  });

  test("registerLocalProvider makes isRegisteredProvider true for that id", () => {
    const manager = new AIInferenceManager(null);
    manager.registerLocalProvider("local-ai-engine", FakeLocalProvider, { marker: "m1" });
    expect(manager.isRegisteredProvider("local-ai-engine")).toBe(true);
  });

  test("chat() dispatches to a registered local provider with zero API key requirement", async () => {
    const manager = new AIInferenceManager(null);
    manager.registerLocalProvider("local-ai-engine", FakeLocalProvider, { marker: "m1" });

    const result = await manager.chat("local-ai-engine", "qwen3-0.6b", [{ role: "user", content: "hi" }], {});

    expect(result).toEqual({ role: "assistant", content: "local-echo:qwen3-0.6b:m1" });
  });

  test("a local provider's initialize() is called with apiKey: null -- no account/keyring lookup happens", async () => {
    // appServer is null: if _getProvider() attempted _getApiKey() for a local provider, it would
    // throw trying to call appServer.getService(...) on null. Reaching a successful result at all
    // proves the API-key path was skipped.
    const manager = new AIInferenceManager(null);
    manager.registerLocalProvider("local-ai-engine", FakeLocalProvider, {});

    await manager.chat("local-ai-engine", "qwen3-0.6b", [], {});

    const provider = manager.providerInstances.get("local-ai-engine:qwen3-0.6b");
    expect(provider.initializeCalls[0].apiKey).toBeNull();
  });

  test("extraProviderSettings from registerLocalProvider are merged into providerSettings, with per-call providerSettings taking precedence on conflicts is not required -- extras win as the provider's own fixed wiring", async () => {
    const manager = new AIInferenceManager(null);
    manager.registerLocalProvider("local-ai-engine", FakeLocalProvider, { orchestrator: "orch-instance" });

    await manager.chat("local-ai-engine", "qwen3-0.6b", [], {});

    const provider = manager.providerInstances.get("local-ai-engine:qwen3-0.6b");
    expect(provider.initializeCalls[0].providerSettings).toEqual({ orchestrator: "orch-instance" });
  });

  test("provider instances are cached per provider:model, same as cloud providers", async () => {
    const manager = new AIInferenceManager(null);
    manager.registerLocalProvider("local-ai-engine", FakeLocalProvider, {});

    await manager.chat("local-ai-engine", "qwen3-0.6b", [], {});
    await manager.chat("local-ai-engine", "qwen3-0.6b", [], {});

    expect(manager.providerInstances.size).toBe(1);
  });

  test("an unregistered provider name still throws the standard 'Unsupported AI provider' error, listing both cloud and local names", async () => {
    const manager = new AIInferenceManager(null);
    manager.registerLocalProvider("local-ai-engine", FakeLocalProvider, {});

    await expect(manager.chat("nonexistent", "m", [], {})).rejects.toThrow(/Unsupported AI provider 'nonexistent'/);
    await expect(manager.chat("nonexistent", "m", [], {})).rejects.toThrow(/local-ai-engine/);
  });

  test("startLiveTranscription() routes to a registered local provider via options.provider, not hardcoded to deepgram", async () => {
    // Regression test for a real bug: this method used to hardcode
    // `providerName = options.provider || "deepgram"`, but the fallback branch's own condition
    // always evaluated true (`modelIdentifier?.startsWith("nova") ? "deepgram" : "deepgram"`),
    // so passing options.provider="local-ai-engine" was silently ignored and it always tried
    // Deepgram -- meaning no local (or any non-Deepgram) provider could ever be reached this way.
    class FakeSttProvider extends FakeLocalProvider {
      async startLiveTranscription() { return { sendAudio: () => {}, close: () => {}, keepAlive: () => {} }; }
    }
    const manager = new AIInferenceManager(null);
    manager.registerLocalProvider("local-ai-engine", FakeSttProvider, {});

    const handle = await manager.startLiveTranscription("moonshine-tiny", { provider: "local-ai-engine" });

    expect(typeof handle.sendAudio).toBe("function");
    const provider = manager.providerInstances.get("local-ai-engine:moonshine-tiny");
    expect(provider).toBeDefined();
  });

  test("streamSpeech() routes to a registered local provider via options.provider", async () => {
    class FakeTtsProvider extends FakeLocalProvider {
      async* streamSpeech() { yield Buffer.from([1, 2, 3]); }
    }
    const manager = new AIInferenceManager(null);
    manager.registerLocalProvider("local-ai-engine", FakeTtsProvider, {});

    const chunks = [];
    for await (const chunk of manager.streamSpeech("piper-en-single", (async function* () {})(), { provider: "local-ai-engine" })) {
      chunks.push(chunk);
    }

    expect(chunks).toEqual([Buffer.from([1, 2, 3])]);
  });

  test("startLiveTranscription() with no explicit provider still falls back to deepgram for a nova/aura-named model", async () => {
    const manager = new AIInferenceManager(null);
    // No local provider registered here -- if this tried to resolve "deepgram" as a local
    // provider it would throw "Unsupported"; instead it should hit the real DeepgramProvider
    // class and fail on the missing API key, proving it actually routed to "deepgram".
    await expect(manager.startLiveTranscription("nova-2", {})).rejects.toThrow(/No account for AI provider 'deepgram'/);
  });

  test("streamChat() also dispatches through the local provider registry", async () => {
    class FakeStreamingLocalProvider extends FakeLocalProvider {
      async* streamChat() { yield { type: "text_delta", content: "hi" }; }
    }
    const manager = new AIInferenceManager(null);
    manager.registerLocalProvider("local-ai-engine", FakeStreamingLocalProvider, {});

    const events = [];
    for await (const ev of manager.streamChat("local-ai-engine", "qwen3-0.6b", [], {})) events.push(ev);

    expect(events).toEqual([{ type: "text_delta", content: "hi" }]);
  });
});
