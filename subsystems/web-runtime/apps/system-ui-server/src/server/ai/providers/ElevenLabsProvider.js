// ElevenLabs inference provider. Implements sound effects (the reason it was added,
// 2026-12-02: Lyria is a music model and produced chimes/melodies for "whoosh"/"click"
// briefs, while ElevenLabs' sound-generation returned a real noise sweep and a real
// transient). Speech is not implemented here yet.
import { AIProviderBase } from "./AIProviderBase.js";

const DEFAULT_SFX_MODEL = "eleven_text_to_sound_v2";

/** Request body for /v1/sound-generation from the common sound-effect options. */
export function elevenLabsSoundBody({ prompt, durationSeconds, promptInfluence, loop } = {}, model = DEFAULT_SFX_MODEL) {
  const body = { text: String(prompt).trim(), prompt_influence: promptInfluence ?? 0.6 };
  if (model) body.model_id = model;
  // ElevenLabs accepts 0.5–30 s; outside that, let it choose the length.
  if (durationSeconds) body.duration_seconds = Math.min(30, Math.max(0.5, Number(durationSeconds)));
  if (loop) body.loop = true;
  return body;
}

export class ElevenLabsProvider extends AIProviderBase {
  async initialize(config) {
    await super.initialize(config);
    if (!this.apiConfig.apiKey) throw new Error("ElevenLabsProvider: API key is missing.");
    this.baseUrl = this.providerSettings?.baseUrl || "https://api.elevenlabs.io/v1";
  }

  async generateSoundEffect(options = {}) {
    if (!options.prompt) throw new Error("generateSoundEffect: prompt is required.");
    const requested = options.model || this.apiConfig?.model;
    const model = /^eleven_/.test(requested || "") ? requested : DEFAULT_SFX_MODEL;
    const wav = options.format === "wav";
    const query = new URLSearchParams({ output_format: wav ? "pcm_44100" : "mp3_44100_128" });
    const response = await this.fetchWithRetry(`${this.baseUrl}/sound-generation?${query}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "xi-api-key": this.apiConfig.apiKey },
      body: JSON.stringify(elevenLabsSoundBody(options, model)),
      signal: options.signal,
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(`ElevenLabs sound generation error: ${response.status} ${body.slice(0, 400)}`);
    }
    const audio = Buffer.from(await response.arrayBuffer());
    if (!audio.length) throw new Error("ElevenLabs sound generation returned no audio.");
    if (wav) return { audioBase64: pcm16ToWav(audio, 44100, 1).toString("base64"), mimeType: "audio/wav", text: null, model, prompt: options.prompt };
    return { audioBase64: audio.toString("base64"), mimeType: "audio/mpeg", text: null, model, prompt: options.prompt };
  }

  /**
   * Key check for the Settings flow. Keys can be scoped: a key without user/model read
   * permission still authenticates (403 "missing_permissions"), so only a 401 for an
   * invalid key fails.
   */
  async verifyKey() {
    const response = await fetch(`${this.baseUrl}/user`, { headers: { "xi-api-key": this.apiConfig.apiKey } });
    if (response.ok) return true;
    const body = await response.text().catch(() => "");
    if (/missing_permissions/.test(body)) return true;
    throw new Error(`ElevenLabs key check failed: ${response.status} ${body.slice(0, 200)}`);
  }
}

function pcm16ToWav(pcm, rate, channels) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0); header.writeUInt32LE(36 + pcm.length, 4); header.write("WAVE", 8);
  header.write("fmt ", 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * channels * 2, 28); header.writeUInt16LE(channels * 2, 32); header.writeUInt16LE(16, 34);
  header.write("data", 36); header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}
