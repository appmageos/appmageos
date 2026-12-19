import { test, expect, describe } from "bun:test";

import { resolveRealtimeVoiceAgentConfig } from "../src/server/ai/resolveRealtimeVoiceAgentConfig.js";

// 2026-12-16 (ai/voicePolicy.js): voice comes from AppMage Cloud, then the
// person's own Deepgram, then on-device ONLY when picked. Never another provider's voice, and the
// on-device engine is never chosen automatically (it used to be, on a fresh machine).
const backend = (id, providerId, type, caps = ["stt-realtime", "tts", "tts-streaming"]) => ({ id, providerId, type, capabilities: caps, health: "healthy", models: [] });
const CLOUD = backend("acc-cloud", "appmage-cloud", "cloud_api");
const OWN_DEEPGRAM = backend("acc-dg", "deepgram", "cloud_api");
const OPENAI = backend("acc-oa", "openai", "cloud_api");
const LOCAL = backend("local-ai-engine", "local-ai-engine", "local");

function policyManager(backends) {
  const models = { "appmage-cloud": "appmage-nova-3", deepgram: "nova-3", "local-ai-engine": "moonshine-tiny", openai: "gpt-realtime" };
  return {
    listBackends: async () => backends,
    async resolveBackend({ backendId }) {
      // Auto (no account named) takes the first capable account, as the old resolver relied on.
      const b = backendId ? backends.find((x) => x.id === backendId) : backends[0];
      if (!b) throw new Error("No available or healthy AI backend found.");
      return { providerId: b.providerId, model: models[b.providerId] };
    },
  };
}

describe("resolveRealtimeVoiceAgentConfig", () => {
  test("AppMage Cloud first, then own Deepgram; another provider's voice is never resolved", async () => {
    let config = await resolveRealtimeVoiceAgentConfig({ backendManager: policyManager([OPENAI, OWN_DEEPGRAM, CLOUD, LOCAL]) }, {}, null);
    expect([config.sttProvider, config.ttsProvider]).toEqual(["appmage-cloud", "appmage-cloud"]);
    config = await resolveRealtimeVoiceAgentConfig({ backendManager: policyManager([OPENAI, OWN_DEEPGRAM, LOCAL]) }, {}, null);
    expect([config.sttProvider, config.ttsProvider, config.sttModel]).toEqual(["deepgram", "deepgram", "nova-3"]);
    config = await resolveRealtimeVoiceAgentConfig({ backendManager: policyManager([OPENAI]) }, {}, null);
    expect(config.sttProvider).not.toBe("openai");
  });

  test("regression: on-device voice is never chosen automatically (a machine with only the on-device engine)", async () => {
    const config = await resolveRealtimeVoiceAgentConfig({ backendManager: policyManager([LOCAL]) }, {}, null);
    expect(config.sttProvider).not.toBe("local-ai-engine");
    expect(config.ttsProvider).not.toBe("local-ai-engine");
  });

  test("on-device voice when the person picked it in Settings (a fixed route)", async () => {
    const settings = { routing: { "stt-realtime": { mode: "fixed", backendId: "local-ai-engine", model: "moonshine-base" }, "tts-streaming": { mode: "fixed", backendId: "local-ai-engine", model: "piper-en-single" } } };
    const config = await resolveRealtimeVoiceAgentConfig({ backendManager: policyManager([CLOUD, LOCAL]) }, settings, null);
    expect([config.sttProvider, config.sttModel, config.ttsProvider, config.ttsModel]).toEqual(["local-ai-engine", "moonshine-base", "local-ai-engine", "piper-en-single"]);
  });

  test("a fixed route to own Deepgram wins over AppMage Cloud; a fixed route to another provider is not honoured", async () => {
    let settings = { routing: { "stt-realtime": { mode: "fixed", backendId: "acc-dg", model: "nova-3" } } };
    let config = await resolveRealtimeVoiceAgentConfig({ backendManager: policyManager([CLOUD, OWN_DEEPGRAM]) }, settings, null);
    expect([config.sttProvider, config.ttsProvider]).toEqual(["deepgram", "appmage-cloud"]);
    settings = { routing: { "stt-realtime": { mode: "fixed", backendId: "acc-oa", model: "gpt-realtime" } } };
    config = await resolveRealtimeVoiceAgentConfig({ backendManager: policyManager([CLOUD, OPENAI]) }, settings, null);
    expect(config.sttProvider).toBe("appmage-cloud");
  });

  test("the shipped flat default (sttRealtimeProvider: deepgram) is not a choice: signed in uses AppMage Cloud", async () => {
    const config = await resolveRealtimeVoiceAgentConfig({ backendManager: policyManager([CLOUD]) }, { sttRealtimeProvider: "deepgram", ttsStreamingProvider: "deepgram" }, null);
    expect([config.sttProvider, config.ttsProvider]).toEqual(["appmage-cloud", "appmage-cloud"]);
  });

  test("falls back to the historical Deepgram-shaped defaults if no backendManager is available at all", async () => {
    const config = await resolveRealtimeVoiceAgentConfig({ backendManager: null }, {}, null);

    expect(config.sttProvider).toBe("deepgram");
    expect(config.sttModel).toBe("nova-2");
    expect(config.ttsProvider).toBe("deepgram");
    expect(config.ttsModel).toBe("deepgram-aura-tts");
    expect(config.ttsVoice).toBe("aura-asteria-en");
  });

  test("falls back to the historical defaults when no account can serve voice", async () => {
    const backendManager = policyManager([]);
    const config = await resolveRealtimeVoiceAgentConfig({ backendManager }, {}, null);

    expect(config.sttProvider).toBe("deepgram");
    expect(config.ttsProvider).toBe("deepgram");
  });

  test("agentName param, then settings.name, then \"Assistant\", in that precedence order", async () => {
    const backendManager = policyManager([CLOUD]);
    expect((await resolveRealtimeVoiceAgentConfig({ backendManager }, { name: "SettingsName" }, "ParamName")).name).toBe("ParamName");
    expect((await resolveRealtimeVoiceAgentConfig({ backendManager }, { name: "SettingsName" }, null)).name).toBe("SettingsName");
    expect((await resolveRealtimeVoiceAgentConfig({ backendManager }, {}, null)).name).toBe("Assistant");
  });
});
