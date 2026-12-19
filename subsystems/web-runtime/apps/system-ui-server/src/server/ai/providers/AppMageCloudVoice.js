// AppMage Cloud voice (through the router): Deepgram speech-to-text and text-to-speech through the
// portal's AI gateway, signed with the AppMage Account instead of a Deepgram key (the key stays on
// the portal). Same wire protocol as Deepgram, at <portal>/public/ai/v1/deepgram/{listen,speak}:
// DeepgramProvider with a different address and Authorization. The gateway meters listening into
// the plan's AiPoolStt (minutes) and speech into AiPoolTts (1k characters).
//
// Router voice model ids: appmage-nova-3 / appmage-nova-2 (listening), appmage-aura-2 /
// appmage-aura (speech; the Deepgram voice, e.g. aura-2-thalia-en, picks the sound).
import { DeepgramProvider } from "./DeepgramProvider.js";

/** The Deepgram model behind a router voice id (appmage-nova-3 -> nova-3). */
export function upstreamVoiceModel(id) {
  return String(id || "").replace(/^appmage-/u, "");
}

/** The Deepgram voice to speak with: the one asked for when it is a Deepgram voice, else the model's default. */
export function voiceFor(model, voice) {
  if (typeof voice === "string" && voice.startsWith("aura")) return voice;
  return upstreamVoiceModel(model) === "aura" ? "aura-asteria-en" : "aura-2-thalia-en";
}

export class AppMageCloudVoice extends DeepgramProvider {
  async initialize(config) {
    this.apiConfig = config;
    this.modelSettings = config.modelSettings || {};
    this.providerSettings = config.providerSettings || {};
    this.account = this.providerSettings.account || null;
    if (!this.account) throw new Error("AppMage Cloud: no AppMage Account service.");
    this.baseUrl = `${String(await this.account.portalUrl()).replace(/\/+$/u, "")}/public/ai/v1/deepgram`;
    this.wsBaseUrl = this.baseUrl.replace(/^http/u, "ws");
    this.activeSockets ||= new Set();
  }

  async _authorization() {
    const token = await this.account.accessToken();
    if (!token) throw Object.assign(new Error("AppMage Cloud: your AppMage Account sign-in ended. Add the account again in Settings › Online Accounts."), { status: 401, code: "ACCOUNT_SIGN_IN_ENDED" });
    return `Bearer ${token}`;
  }

  async verifyKey() {
    await this.account.aiUsage();
    return true;
  }

  async startLiveTranscription(options = {}) {
    const model = upstreamVoiceModel(options.configOverride?.model || this.apiConfig.model);
    return super.startLiveTranscription({ ...options, configOverride: { ...(options.configOverride || {}), model: model.startsWith("nova") ? model : "nova-3" } });
  }

  streamSpeech(textStreamIterator, options = {}) {
    return super.streamSpeech(textStreamIterator, { ...options, voice: voiceFor(this.apiConfig.model, options.voice) });
  }

  async transcribeAudio(options = {}) {
    // apiConfig.model is a router id (never "nova..."), so DeepgramProvider uses options.model.
    const model = upstreamVoiceModel(options.model || this.apiConfig.model);
    return super.transcribeAudio({ ...options, model: model.startsWith("nova") ? model : "nova-3" });
  }

  async synthesizeSpeech(options = {}) {
    return super.synthesizeSpeech({ ...options, voice: voiceFor(this.apiConfig.model, options.voice) });
  }
}
