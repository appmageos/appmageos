// subsystems/web-runtime/apps/system-ui-server/src/server/rpc/VoiceSelectorRpc.js
//
// RPC surface for Voice Selection, Voice Catalogue Discovery, and Live Previews
// across OpenAI, Gemini, Deepgram, and ElevenLabs.

import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
import modelsConfig from "../ai/models.config.js";
import { getCatalogEntry, isOffered } from "../ai/LocalModelCatalog.js";
import { phononVoice, phononVoices } from "../ai/PhononVoices.js";
import voicesConfig from "../ai/voices.config.js";

const phonon = {
  id: "phonon-31m-en", name: "Phonon", provider: "local-ai-engine",
  type: "tts", realtime: true, voices: phononVoices,
};

export default class VoiceSelectorRpc extends BaseRpc {
  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Gets a list of all available voices across models and providers, optionally filtered.",
    schema: z.object({
      filters: z.object({
        modelId: z.string().optional(),
        provider: z.string().optional(),
        type: z.string().optional(),
        capability: z.string().optional(),
        gender: z.string().optional(),
        isRealtime: z.boolean().optional(),
        isStreaming: z.boolean().optional(),
        isTts: z.boolean().optional(),
      }).optional(),
    }).optional(),
  })
  async getVoices({ filters = {} } = {}) {
    const registry = (await this.appServer?.getService?.("AIInferenceService").catch(() => null))?.localOrchestrator?.registry;
    const onDisk = (id) => registry?.getState(id)?.state === "downloaded";
    const allModels = (modelsConfig.models || []).filter((model) => model.provider !== "local-ai-engine" || isOffered(getCatalogEntry(model.id), onDisk(model.id)));
    if (onDisk(phonon.id)) allModels.push(phonon);
    const voiceList = [];

    allModels.forEach((model) => {
      let isStreaming = Boolean(model.realtime || model.capabilities?.streaming || model.streaming || model.latency);
      if (model.provider === "deepgram") isStreaming = true;

      const providerVoices = model.voices || voicesConfig[model.provider] || [];
      if (Array.isArray(providerVoices) && providerVoices.length > 0) {
        providerVoices.forEach((voiceInfo) => {
          const vId = voiceInfo.id || voiceInfo.value;
          const vName = voiceInfo.name || voiceInfo.label;
          if (vId && vName) {
            voiceList.push({
              id: vId,
              value: `${vId}:${model.id}`,
              voiceId: vId,
              label: `${vName} (${model.name || model.id})`,
              name: vName,
              provider: model.provider,
              modelId: model.id,
              gender: voiceInfo.gender || "neutral",
              age: voiceInfo.age || "adult",
              description: voiceInfo.description || model.name,
              accent: voiceInfo.accent || "neutral",
              isRealtime: Boolean(model.realtime || model.endpoints?.includes?.("realtime")),
              isTts: model.type === "tts",
              isStreaming,
            });
          }
        });
      } else if (model.type === "tts") {
        voiceList.push({
          id: "default",
          value: `default:${model.id}`,
          voiceId: "default",
          label: model.name || model.id,
          name: model.name || model.id,
          provider: model.provider,
          modelId: model.id,
          gender: "neutral",
          age: "adult",
          description: model.name,
          accent: "neutral",
          isRealtime: Boolean(model.realtime),
          isTts: true,
          isStreaming,
        });
      }
    });

    // Filter according to requested constraints
    return voiceList.filter((v) => {
      if (filters.provider && v.provider !== filters.provider) return false;
      if (filters.modelId && v.modelId !== filters.modelId) return false;
      if (filters.gender && filters.gender !== "all" && v.gender !== filters.gender) return false;
      if (filters.isRealtime === true && !v.isRealtime) return false;
      if (filters.isStreaming === true && !v.isStreaming) return false;
      if (filters.isTts === true && !v.isTts) return false;
      return true;
    }).sort((a, b) => a.label.localeCompare(b.label));
  }

  @rpcMethod({ permission: "system-only", risk: "outward",
    description: "Generates a live audio speech preview for a given voice.",
    schema: z.object({
      voiceId: z.string().describe("Voice ID or composite voice ID (e.g., 'alloy:tts-1' or 'aura-asteria-en')."),
      modelId: z.string().optional(),
      provider: z.string().optional(),
      text: z.string().optional(),
      encoding: z.string().optional(),
      sampleRate: z.number().optional(),
    }),
  })
  async getVoiceSample({ voiceId, modelId, provider, text, encoding, sampleRate }) {
    let targetVoice = voiceId;
    let targetModel = modelId;

    if (voiceId.includes(":")) {
      const parts = voiceId.split(":");
      targetVoice = parts[0];
      targetModel = parts[1] || targetModel;
    }

    if (targetModel === phonon.id || (provider === phonon.provider && !targetModel)) {
      targetModel = phonon.id;
      targetVoice = phononVoice(targetVoice);
      provider = phonon.provider;
    }
    const sampleText = text || "Hello, you are listening to a preview of my voice on AppMageOS.";
    const allModels = modelsConfig.models || [];
    const modelEntry = allModels.find((m) => m.id === targetModel) || allModels.find((m) => m.type === "tts");
    const targetProvider = provider || modelEntry?.provider || "openai";
    const effectiveModel = targetModel || modelEntry?.id || (targetProvider === "gemini" ? "gemini-3.8-flash-tts" : "tts-1");

    const inferenceService = await this.appServer.getService("AIInferenceService");
    if (!inferenceService) {
      throw new Error("AIInferenceService not available");
    }

    const infManager = inferenceService.manager || inferenceService;
    const result = await infManager.synthesizeSpeech(targetProvider, effectiveModel, {
      text: sampleText,
      voice: targetVoice === "default" ? undefined : targetVoice,
      encoding: encoding || "mp3",
      sample_rate: sampleRate,
    });

    return {
      audioBase64: result.audioBase64,
      mimeType: result.mimeType || (encoding === "wav" ? "audio/wav" : "audio/mp3"),
    };
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Estimates speaking duration for a given text.",
    schema: z.object({
      text: z.string().min(1),
      voiceId: z.string().optional().nullable(),
    }),
  })
  async estimateSpeechDuration({ text, voiceId }) {
    const cleanText = text.trim();
    const charCount = cleanText.length;
    const charsPerSecond = 12.5;
    const baseDuration = charCount / charsPerSecond;
    const punctuationMatches = cleanText.match(/[,.;:!?]/g) || [];
    const pauseSeconds = punctuationMatches.length * 0.25;
    const totalDurationSeconds = Math.max(1, Math.round((baseDuration + pauseSeconds) * 10) / 10);

    return {
      durationSeconds: totalDurationSeconds,
      characterCount: charCount,
      wordCount: cleanText.split(/\s+/).filter(Boolean).length,
    };
  }
}
