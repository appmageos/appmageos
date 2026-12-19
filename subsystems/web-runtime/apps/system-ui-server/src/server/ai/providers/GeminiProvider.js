// Google Gemini provider. Not a port of anything in AppBuilder's framework (that
// project's Google provider was never carried over -- see AIInferenceManager.js's
// scope-cut note); written fresh against Gemini's REST API, following the same shape
// as DeepSeekProvider.js/OpenAIProvider.js in this directory (plain fetch, no SDK dep).
//
// Gemini's request/response shape differs from the OpenAI-style {role, content}
// messages this codebase's canonical chat format uses, so this provider translates
// both directions: our messages -> Gemini's {role: "user"|"model", parts:[{text}]}
// "contents" array (system prompt lifted out into systemInstruction, since Gemini has
// no "system" role), and Gemini's {candidates:[{content}]} back into the same
// {message:{role,content}, finish_reason, usage} canonical shape DeepSeekProvider/
// OpenAIProvider return, so AIAgentService/AgentToolLoop don't need to know which
// provider answered.
import { AIProviderBase } from "./AIProviderBase.js";
import { nativeThinkingLevel } from "../ModelProfiles.js";
import { isBillingRefusal } from "../../helpers/model-account-health.js";
import { geminiPromptCache, approxTokens, EXPLICIT_MAX_REQUEST_TOKENS } from "./GeminiPromptCache.js";
import { providerHttpError } from "../providerFailure.js";

/**
 * Our tools carry full JSON Schema. Gemini's `parameters` field accepts only an OpenAPI subset and
 * rejects the whole request on anything else (the shell tool's `secret_env` map, `additionalProperties`,
 * broke every Gemini turn that offered the shell tool). `parametersJsonSchema` takes JSON Schema.
 */
export function geminiFunctionDeclarations(tools = []) {
  return tools.map((t) => {
    const fn = t?.function || t;
    const { parameters, ...rest } = fn;
    return parameters ? { ...rest, parametersJsonSchema: parameters } : rest;
  });
}

export class GeminiProvider extends AIProviderBase {
  async initialize(config) {
    await super.initialize(config);
    if (!this.apiConfig.apiKey) {
      throw new Error("GeminiProvider: API key is missing.");
    }
    this.baseUrl = this.providerSettings?.baseUrl || "https://generativelanguage.googleapis.com/v1beta";
  }

  /** Name used in error messages (AppMageCloudProvider says "AppMage Cloud"). */
  get errorLabel() { return "Gemini"; }

  /** Whose thinking-level rules apply (ModelProfiles); AppMageCloudProvider uses its own. */
  get thinkingFamily() { return "gemini"; }

  /** The URL of one model call. AppMageCloudProvider points it at the portal's AI gateway. */
  _callUrl(action) {
    const query = action === "streamGenerateContent" ? "?alt=sse&" : "?";
    return `${this.baseUrl}/models/${this.apiConfig.model}:${action}${query}key=${this.apiConfig.apiKey}`;
  }

  async chat(messages, options = {}) {
    await this.waitForRateLimit(this.apiConfig.model);
    const payload = this._buildPayload(messages, options);

    const url = this._callUrl("generateContent");
    try {
      const response = await this._post(url, payload, options.signal);
      this.lastRequestTimes.set(this.apiConfig.model, Date.now());
      if (!response.ok) {
        const body = await response.text();
        if (response.status === 429 && !isBillingRefusal(429, body) && await this.waitForRateLimitRetry({ retryCount: options.retryCount || 0, headers: response.headers, body })) {
          return this.chat(messages, { ...options, retryCount: (options.retryCount || 0) + 1 });
        }
        // An outage or an HTML page is PROVIDER_UNAVAILABLE, with no body in it.
        throw providerHttpError(this.errorLabel, response.status, body);
      }
      return this._toCanonical(await response.json());
    } catch (error) {
      this.log.error(`${this.errorLabel} chat API error:`, error.message);
      throw error;
    }
  }

  async* streamChat(messages, options = {}) {
    await this.waitForRateLimit(this.apiConfig.model);
    const payload = this._buildPayload(messages, options);

    const url = this._callUrl("streamGenerateContent");
    try {
      // Retrying only the initial connect (never a re-connect mid-stream, which would
      // risk yielding duplicate text_delta events to a caller that's already appended
      // the first attempt's partial output) -- see fetchWithRetry's own doc comment.
      const response = await this._post(url, payload, options.signal);
      this.lastRequestTimes.set(this.apiConfig.model, Date.now());
      if (!response.ok || !response.body) {
        const body = await response.text();
        if (response.status === 429 && !isBillingRefusal(429, body)) this.noteRateLimit({ headers: response.headers, body });
        throw providerHttpError(this.errorLabel, response.status, body, { stream: true });
      }
      let finalReason = "stop";
      let streamUsage = null;
      // Each functionCall part is its own call: several in one reply (parallel calls, or
      // the same tool twice) must not collapse into one, or the call that is kept loses
      // its thoughtSignature and the next request is rejected (400, live 2026-12-04).
      let callIndex = 0;
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop();
        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          const data = line.slice(6);
          if (!data || data === "[DONE]") continue;
          let chunk;
          try { chunk = JSON.parse(data); } catch { continue; }
          // Each chunk repeats the running totals; the last one holds the turn's usage.
          if (chunk.usageMetadata) streamUsage = chunk.usageMetadata;
          const candidate = chunk.candidates?.[0];
          const parts = candidate?.content?.parts || [];
          for (const part of parts) {
            if (part.text) yield { type: "text_delta", content: part.text };
            if (part.functionCall) {
              // thoughtSignature carried through here too, same reasoning as
              // _toCanonical's non-streaming path -- see its doc comment.
              const index = callIndex++;
              const callId = part.functionCall.id || `gemini_call_${index}`;
              yield {
                type: "tool_call_start",
                callId,
                toolName: part.functionCall.name,
                index,
                ...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
              };
              yield {
                type: "tool_call_delta",
                callId,
                argumentChunk: JSON.stringify(part.functionCall.args || {}),
                index,
                ...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
              };
            }
          }
          if (candidate?.finishReason) finalReason = candidate.finishReason.toLowerCase();
        }
      }
      yield {
        type: "done", reason: finalReason,
        usage: streamUsage ? { prompt_tokens: streamUsage.promptTokenCount, completion_tokens: streamUsage.candidatesTokenCount, total_tokens: streamUsage.totalTokenCount, cached_tokens: streamUsage.cachedContentTokenCount || 0 } : undefined,
      };
    } catch (error) {
      this.log.error(`${this.errorLabel} stream chat error:`, error.message);
      // status/code kept for callers that classify (AppMage Cloud's 402 allowance / 403 plan refusals).
      // resetsAt/window: an AppMage Cloud allowance refusal says when it's back (aiAllowance.js).
      yield { type: "error", error: error.message, ...(error.status ? { status: error.status } : {}), ...(error.code ? { code: error.code } : {}),
        ...(error.resetsAt ? { resetsAt: error.resetsAt } : {}), ...(error.window ? { window: error.window } : {}) };
    }
  }

  /**
   * Whether this provider may keep explicit prompt caches: always against Google's own API; a
   * subclass that routes elsewhere (the AppMage Cloud gateway) opts in by setting its own
   * `this.promptCache` (a GeminiPromptCache whose fetchImpl signs the create for that gateway).
   */
  get explicitCacheEnabled() {
    return this.providerSettings?.explicitCache !== false && (this.thinkingFamily === "gemini" || Boolean(this.promptCache));
  }

  /**
   * One request body. Gemini reads it as thinking level, tools, system instruction, then contents:
   * everything before contents is the same on every call of a conversation, so it is the cached
   * prefix. Per-turn data (time, permissions, hints, [Named here]) rides on the user message.
   * A small request names an explicit cache for that prefix instead of resending it (see
   * GeminiPromptCache: implicit caching never covers requests under 4,096 tokens).
   */
  _buildPayload(messages, options = {}) {
    const { contents, systemInstruction } = this._toGeminiContents(messages);
    const tools = options.tools && options.tools.length > 0 ? [{ functionDeclarations: geminiFunctionDeclarations(options.tools) }] : null;
    const generationConfig = {
      temperature: options.temperature ?? this.modelSettings?.defaultTemperature,
      maxOutputTokens: options.max_tokens ?? this.modelSettings?.maxOutputTokens,
    };
    const thinkingLevel = nativeThinkingLevel(this.thinkingFamily, this.apiConfig.model, options.thinking_level);
    if (thinkingLevel) generationConfig.thinkingConfig = { thinkingLevel };
    const full = { contents, ...(systemInstruction ? { systemInstruction } : {}), generationConfig, ...(tools ? { tools } : {}) };
    const cacheName = this._explicitCacheFor(full);
    if (!cacheName) return full;
    // A cached request may not repeat what the cache holds (system instruction, tools).
    const cached = { contents, cachedContent: cacheName, generationConfig };
    Object.defineProperty(cached, "uncached", { value: full, enumerable: false });
    return cached;
  }

  _explicitCacheFor(full) {
    if (!this.explicitCacheEnabled || !full.systemInstruction) return null;
    const cache = this.promptCache || geminiPromptCache;
    if (approxTokens(full) >= EXPLICIT_MAX_REQUEST_TOKENS) return null;
    return cache.lookup({ baseUrl: this.baseUrl, apiKey: this.apiConfig?.apiKey, model: this.apiConfig?.model, systemInstruction: full.systemInstruction, tools: full.tools || null });
  }

  /** POSTs a request; one that was refused because of its explicit cache is sent again without it. */
  async _post(url, payload, signal) {
    const send = (body) => this.fetchWithRetry(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal });
    const response = await send(payload);
    if (response.ok || !payload.cachedContent || ![400, 403, 404].includes(response.status)) return response;
    const detail = await response.text().catch(() => "");
    this.log.warn(`${this.errorLabel}: call with a prompt cache refused; sending it uncached`, { status: response.status, detail: detail.slice(0, 200) });
    (this.promptCache || geminiPromptCache).invalidate(payload.cachedContent);
    return send(payload.uncached);
  }

  /** The chat-capable model ids this key can use right now (the provider's own list). */
  async listModels() {
    const ids = [];
    let pageToken = "";
    for (let page = 0; page < 10; page++) {
      const response = await fetch(`${this.baseUrl}/models?pageSize=1000${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}&key=${this.apiConfig.apiKey}`);
      if (!response.ok) throw new Error(`model list failed: ${response.status}`);
      const body = await response.json();
      for (const m of body?.models || []) {
        const methods = m?.supportedGenerationMethods;
        if (Array.isArray(methods) && !methods.includes("generateContent")) continue;
        const id = String(m?.name || "").replace(/^models\//, "");
        if (id) ids.push(id);
      }
      pageToken = body?.nextPageToken || "";
      if (!pageToken) break;
    }
    return ids;
  }

  async verifyKey() {
    const response = await fetch(`${this.baseUrl}/models?key=${this.apiConfig.apiKey}`);
    if (!response.ok) throw new Error(`Gemini key check failed: ${response.status}`);
    return true;
  }

  /** Our canonical {role, content}[] -> Gemini's {contents, systemInstruction}. */
  /**
   * Real, live-confirmed bug fixed 2026-08-27: this method (and _toCanonical below)
   * previously only ever handled plain {role, content} text turns -- an assistant
   * message carrying `tool_calls` (AgentToolLoop.js pushes these mid-loop) had its
   * tool_calls silently dropped (just `content || ""`, which is `null || ""` for a
   * pure tool-call turn), and a `role: "tool"` result message got stuffed in as a
   * generic "user" text blob instead of Gemini's expected `functionResponse` part.
   * Net effect: Gemini could never actually participate in the tool-calling loop at
   * all when it was the configured chat provider (the default provider) -- every tool
   * (shell/file/os-cfg/avatar_control/skills) was unreachable, with no visible error,
   * just an empty assistant reply. Confirmed live by testing avatar_control end-to-end
   * and finding zero tool-call activity logged anywhere in the loop.
   */
  /**
   * Canonical content parts (OpenAI style: {type:"text",text} and {type:"image_url",image_url:{url:"data:..."}})
   * as Gemini parts. The creation review sends light and dark screenshots this way.
   */
  static contentParts(content) {
    const parts = [];
    for (const part of content) {
      if (part?.type === "text" && typeof part.text === "string") parts.push({ text: part.text });
      else if (part?.type === "image_url") {
        const url = String(part.image_url?.url ?? part.image_url ?? "");
        const match = /^data:([\w/+.-]+);base64,(.+)$/su.exec(url);
        if (match) parts.push({ inlineData: { mimeType: match[1], data: match[2] } });
      }
    }
    return parts.length ? parts : [{ text: "" }];
  }

  _toGeminiContents(messages) {
    let systemInstruction = null;
    const contents = [];
    for (const msg of messages) {
      if (msg.role === "system") {
        systemInstruction = { parts: [{ text: msg.content }] };
        continue;
      }
      if (msg.role === "tool") {
        // The result of a tool AgentToolLoop already executed -- Gemini expects this
        // as a "function" role turn with a functionResponse part, not free text.
        let responseObj;
        try {
          responseObj = JSON.parse(msg.content);
        } catch {
          responseObj = { result: msg.content };
        }
        // Gemini's functionResponse.response must be an object (a Struct): a list, string,
        // number or null result is wrapped (2026-12-04: a list result failed the whole turn
        // with 400 "Proto field is not repeating").
        if (responseObj === null || typeof responseObj !== "object" || Array.isArray(responseObj)) responseObj = { result: responseObj };
        // role: "user", not "function" -- live-confirmed 2026-08-27: this API variant
        // rejects "function" outright ("Role 'function' is not supported... valid
        // role: SYSTEM, ..., MODEL, USER"), despite older Gemini API docs/examples
        // using "function" for a functionResponse turn. Ground truth from the actual
        // live error wins over that assumption.
        contents.push({
          role: "user",
          parts: [{ functionResponse: { name: msg.name, response: responseObj } }],
        });
        continue;
      }
      if (msg.role === "assistant" && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        // The model's own prior turn that proposed a tool call -- must be replayed
        // back as a functionCall part so Gemini has the full call/response pair in
        // context, same as it requires for OpenAI-style function calling.
        const parts = [];
        if (msg.content) parts.push({ text: msg.content });
        for (const call of msg.tool_calls) {
          let args = {};
          try { args = call.function.arguments ? JSON.parse(call.function.arguments) : {}; } catch {}
          const part = { functionCall: { name: call.function.name, args } };
          // Newer Gemini models attach a thoughtSignature to their own functionCall
          // parts and reject the call being replayed back without it (live-confirmed
          // 2026-08-27: "Function call is missing a thought_signature... required for
          // tools to work correctly") -- _toCanonical below captures it onto the call
          // object it hands to AgentToolLoop precisely so it can be echoed back here
          // once that same call gets replayed into a later request.
          if (call.thoughtSignature) part.thoughtSignature = call.thoughtSignature;
          parts.push(part);
        }
        contents.push({ role: "model", parts });
        continue;
      }
      contents.push({
        role: msg.role === "assistant" ? "model" : "user",
        parts: Array.isArray(msg.content) ? GeminiProvider.contentParts(msg.content) : [{ text: msg.content || "" }],
      });
    }
    return { contents, systemInstruction };
  }

  _toCanonical(response) {
    const candidate = response.candidates?.[0];
    const parts = candidate?.content?.parts || [];
    const text = parts.filter(p => p.text).map(p => p.text).join("");
    const functionCallParts = parts.filter(p => p.functionCall);
    const message = { role: "assistant", content: text };
    if (functionCallParts.length > 0) {
      // Gemini doesn't hand back a call id the way OpenAI does -- AgentToolLoop only
      // ever uses `call.id` opaquely (to correlate the eventual tool-result message
      // via tool_call_id), so a synthesized, per-response-unique id is sufficient.
      message.tool_calls = functionCallParts.map((p, i) => ({
        id: `gemini_call_${i}`,
        type: "function",
        function: { name: p.functionCall.name, arguments: JSON.stringify(p.functionCall.args || {}) },
        // See _toGeminiContents' matching comment -- carried through opaquely by
        // AgentToolLoop (it only ever reads call.function.*) until this same call
        // gets replayed back into a later request.
        ...(p.thoughtSignature ? { thoughtSignature: p.thoughtSignature } : {}),
      }));
    }
    const usage = response.usageMetadata
      ? {
          prompt_tokens: response.usageMetadata.promptTokenCount,
          completion_tokens: response.usageMetadata.candidatesTokenCount,
          total_tokens: response.usageMetadata.totalTokenCount,
          // Gemini's implicit cache: the reused prefix (2026-12-04: dropped, so voice showed 0 cached).
          cached_tokens: response.usageMetadata.cachedContentTokenCount || 0,
        }
      : undefined;
    return {
      message,
      finish_reason: (candidate?.finishReason || "stop").toLowerCase(),
      usage,
    };
  }

  /**
   * Speech-to-text transcription using Gemini's native audio input understanding.
   */
  async transcribeAudio(options = {}) {
    const { audioBase64, mimeType = "audio/webm" } = options;
    if (!audioBase64) throw new Error("transcribeAudio: audioBase64 is required.");

    const payload = {
      contents: [
        {
          role: "user",
          parts: [
            {
              inlineData: {
                mimeType,
                data: audioBase64,
              },
            },
            {
              text: "Please accurately transcribe this spoken audio recording verbatim. Return ONLY the plain transcription text with no commentary, formatting, or quotation marks.",
            },
          ],
        },
      ],
      generationConfig: {
        temperature: 0.1,
      },
    };

    const modelName = this.apiConfig.model || "gemini-3.8-flash";
    const url = `${this.baseUrl}/models/${modelName}:generateContent?key=${this.apiConfig.apiKey}`;
    const response = await this.fetchWithRetry(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`Gemini transcribeAudio error: ${response.status} ${body}`);
    }

    const data = await response.json();
    const text = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || "";
    return { text };
  }

  /**
   * Speech synthesis (TTS) using Gemini's native audio output generation.
   */
  async synthesizeSpeech(options = {}) {
    const { text, voice = "Puck", model, style } = options;
    if (!text) throw new Error("synthesizeSpeech: text is required.");

    // Only real speech models produce audio; an old stored setting may still name the
    // invented "gemini-audio-tts" id (or a chat model), so those map to the default.
    const requested = model || this.apiConfig?.model;
    const modelName = /-tts(-preview)?$/.test(requested || "") && requested !== "gemini-audio-tts" ? requested : GEMINI_DEFAULT_TTS_MODEL;
    // Gemini 3.8 TTS treats the text strictly as a verbatim transcript: anything put in front of it (a style, or
    // "Say the following") is spoken aloud. Delivery direction goes in a speech_metadata annotation on the
    // Interactions API instead (ai.google.dev speech-generation docs, read 2026-12-03).
    if (/^gemini-3\.8-/.test(modelName)) return this._interactionsSpeech({ text, voice, style, model: modelName });
    // Older preview TTS models are steered by plain-text direction ahead of the transcript.
    const prompt = style ? `${style}:\n\n${text}` : `Say the following verbatim:\n\n${text}`;
    const payload = {
      contents: [
        {
          role: "user",
          parts: [{ text: prompt }],
        },
      ],
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: {
              voiceName: voice,
            },
          },
        },
      },
    };

    const url = `${this.baseUrl}/models/${modelName}:generateContent?key=${this.apiConfig.apiKey}`;
    const response = await this.fetchWithRetry(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(`Gemini speech synthesis API error: ${response.status} ${body}`);
    }

    const data = await response.json();
    const part = data.candidates?.[0]?.content?.parts?.[0];
    const inlineData = part?.inlineData;
    if (!inlineData?.data) {
      throw new Error("Gemini speech synthesis did not return audio data.");
    }

    return pcmToWavResult(inlineData.data, inlineData.mimeType);
  }

  /** Speech through the Interactions API: the transcript is spoken verbatim; `style` steers delivery only. */
  async _interactionsSpeech({ text, voice, style, model }) {
    const body = {
      model,
      input: [{ type: "user_input", content: [{ type: "text", text, ...(style ? { annotations: [{ type: "speech_metadata", style }] } : {}) }] }],
      response_format: { type: "audio" },
      generation_config: { speech_config: [{ voice }] },
    };
    const response = await this.fetchWithRetry(`${this.baseUrl}/interactions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": this.apiConfig.apiKey },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(`Gemini speech synthesis API error: ${response.status} ${detail}`);
    }
    const data = await response.json();
    const audio = (data.steps ?? []).filter(st => st.type === "model_output").flatMap(st => st.content ?? []).filter(c => c.type === "audio" && c.data).at(-1);
    if (!audio) throw new Error("Gemini speech synthesis did not return audio data.");
    return { ...pcmToWavResult(audio.data, audio.mime_type ?? audio.mimeType ?? "audio/wav"), model, voice };
  }

  /** Music through Lyria (lyria-3.5 full songs/beds; lyria-3-clip-preview fixed 30 s clips). */
  async generateMusic(options = {}) {
    if (!options.prompt) throw new Error("generateMusic: prompt is required.");
    const requested = options.model || this.apiConfig?.model;
    const model = /^lyria-/.test(requested || "") ? requested : LYRIA_DEFAULT_MUSIC_MODEL;
    return this._lyria(model, lyriaMusicPrompt(options), options, "music");
  }

  /** Sound effects through the Lyria clip model (always a 30 s clip; callers trim). */
  async generateSoundEffect(options = {}) {
    if (!options.prompt) throw new Error("generateSoundEffect: prompt is required.");
    const requested = options.model || this.apiConfig?.model;
    const model = /^lyria-/.test(requested || "") ? requested : LYRIA_CLIP_MODEL;
    return this._lyria(model, lyriaSoundEffectPrompt(options), options, "sound effect");
  }

  async _lyria(model, prompt, options, what) {
    const parts = [{ text: prompt }];
    for (const image of (options.images || []).slice(0, 10)) {
      if (image?.dataBase64) parts.push({ inlineData: { mimeType: image.mimeType || "image/jpeg", data: image.dataBase64 } });
    }
    const generationConfig = { responseModalities: ["AUDIO", "TEXT"] };
    // WAV is offered for the full-song model; the fixed clip model always returns MP3.
    if (options.format === "wav" && model !== LYRIA_CLIP_MODEL) generationConfig.responseFormat = { audio: { mimeType: "AUDIO_WAV" } };
    const response = await this.fetchWithRetry(`${this.baseUrl}/models/${model}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": this.apiConfig.apiKey },
      body: JSON.stringify({ contents: [{ role: "user", parts }], generationConfig }),
      signal: options.signal,
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(`Gemini ${what} generation (${model}) error: ${response.status} ${body.slice(0, 500)}`);
    }
    const { audio, text } = parseLyriaResponse(await response.json());
    if (!audio) throw new Error(`Gemini ${what} generation (${model}) returned no audio${text ? `: ${text.slice(0, 200)}` : ""}`);
    return { ...audio, text, model, prompt };
  }
}

const GEMINI_DEFAULT_TTS_MODEL = "gemini-3.8-flash-tts";
const LYRIA_DEFAULT_MUSIC_MODEL = "lyria-3.5";
const LYRIA_CLIP_MODEL = "lyria-3-clip-preview";

/** Builds a Lyria prompt from the common music options (Lyria has no length/vocal parameters). */
export function lyriaMusicPrompt({ prompt, durationSeconds, instrumental = true, lyrics, structure } = {}) {
  const lines = [String(prompt).trim()];
  if (durationSeconds) lines.push(`Length: about ${Math.round(durationSeconds)} seconds.`);
  if (structure) lines.push(`Structure: ${structure}`);
  if (lyrics) lines.push(`Lyrics:\n${lyrics}`);
  else if (instrumental !== false) lines.push("Instrumental only, no vocals.");
  return lines.join("\n");
}

/** Builds a Lyria prompt that asks for one isolated sound effect rather than music. */
export function lyriaSoundEffectPrompt({ prompt, durationSeconds } = {}) {
  const len = durationSeconds ? ` lasting about ${Math.round(durationSeconds * 10) / 10} seconds` : "";
  return `Sound effect only: ${String(prompt).trim()}${len}. A single isolated sound effect, no music, no melody, no vocals, then silence.`;
}

/** Splits a Lyria generateContent response into its audio and text parts. */
export function parseLyriaResponse(data) {
  let audio = null;
  const texts = [];
  for (const candidate of data?.candidates || []) {
    for (const part of candidate?.content?.parts || []) {
      const inline = part.inlineData || part.inline_data;
      if (inline?.data && !audio) audio = { audioBase64: inline.data, mimeType: inline.mimeType || inline.mime_type || "audio/mpeg" };
      else if (typeof part.text === "string" && part.text.trim()) texts.push(part.text.trim());
    }
  }
  return { audio, text: texts.length ? texts.join("\n") : null };
}

/**
 * Gemini returns raw signed 16-bit little-endian PCM ("audio/L16;codec=pcm;rate=24000"),
 * which players, ffmpeg and the avatar cannot use without a container. Wrap it in a
 * WAV header; anything that is already a container is passed through unchanged.
 */
export function pcmToWavResult(base64, mimeType = "") {
  if (!/l16|pcm/i.test(mimeType) || /wav/i.test(mimeType)) {
    return { audioBase64: base64, mimeType: mimeType || "audio/wav" };
  }
  const rate = Number(/rate=(\d+)/i.exec(mimeType)?.[1]) || 24000;
  const channels = Number(/channels=(\d+)/i.exec(mimeType)?.[1]) || 1;
  const pcm = Buffer.from(base64, "base64");
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return { audioBase64: Buffer.concat([header, pcm]).toString("base64"), mimeType: "audio/wav", sampleRate: rate };
}

