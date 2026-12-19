// AppMageOS port of AppBuilder framework/server/helpers/ai-inference/OpenAIProvider.js
//
// SCOPE NOTE: the original used the `openai` npm SDK. AppMageOS does not have that
// dependency installed and adding it was out of scope for this pass (would require a
// package.json change + install, unverified here). This port instead talks to the
// OpenAI-compatible REST API directly via the Node 22 global `fetch`, for chat and
// streamChat only — the two methods AIAgentService actually drives today. The other
// modalities (image/tts/transcription/embeddings/moderation) are NOT reimplemented in
// this pass and fall through to AIProviderBase's "not implemented" errors; the method
// surface exists (inherited) but only chat/streamChat are wired for OpenAI right now.
import { AIProviderBase } from "./AIProviderBase.js";
import { usesResponsesApi, toResponsesInput, toResponsesTools, fromResponse, mapStreamEvent } from "./OpenAIResponsesFormat.js";
import { nativeThinkingLevel } from "../ModelProfiles.js";
import { isBillingRefusal } from "../../helpers/model-account-health.js";

export class OpenAIProvider extends AIProviderBase {
  async initialize(config) {
    await super.initialize(config);
    if (!this.apiConfig.apiKey) {
      throw new Error("OpenAIProvider: API key is missing.");
    }
    this.baseUrl = this.providerSettings?.baseUrl || "https://api.openai.com/v1";
  }

  _usesResponses() {
    return usesResponsesApi(this.apiConfig.model, this.modelSettings);
  }

  /** Request body for /v1/responses from canonical messages and options. */
  _responsesPayload(messages, options = {}, stream = false) {
    const { instructions, input } = toResponsesInput(messages);
    const payload = { model: this.apiConfig.model, input, store: false };
    if (instructions) payload.instructions = instructions;
    if (stream) payload.stream = true;
    if (options.tools && options.tools.length > 0) {
      payload.tools = toResponsesTools(options.tools);
      payload.tool_choice = options.tool_choice || "auto";
    }
    if (options.max_tokens !== undefined) payload.max_output_tokens = options.max_tokens;
    const effort = nativeThinkingLevel("openai", this.apiConfig.model, options.thinking_level) ?? options.reasoning_effort ?? this.modelSettings?.reasoningEffort;
    if (effort) payload.reasoning = { effort };
    if (options.response_format?.type === "json_schema") {
      const { name, schema, strict } = options.response_format.json_schema || {};
      payload.text = { format: { type: "json_schema", name: name || "response", schema, strict: strict ?? false } };
    } else if (options.response_format?.type === "json_object") {
      payload.text = { format: { type: "json_object" } };
    }
    return payload;
  }

  async chat(messages, options = {}) {
    await this.waitForRateLimit(this.apiConfig.model);
    if (this._usesResponses()) return this._chatResponses(messages, options);
    const payload = {
      model: this.apiConfig.model,
      messages: this._formatMessages(messages),
    };
    if (options.tools && options.tools.length > 0) {
      payload.tools = options.tools.map(t => ({ type: "function", function: t.function }));
      payload.tool_choice = options.tool_choice || "auto";
    }
    if (options.response_format) payload.response_format = options.response_format;
    if (options.max_tokens !== undefined) payload.max_completion_tokens = options.max_tokens;
    const chatEffort = nativeThinkingLevel("openai", this.apiConfig.model, options.thinking_level);
    if (chatEffort) payload.reasoning_effort = chatEffort;
    if (this.modelSettings?.quirks?.systemMessageRole === "user" && payload.messages[0]?.role === "system") {
      payload.messages[0].role = "user";
    }

    try {
      const response = await this._request("/chat/completions", payload, options.signal);
      this.lastRequestTimes.set(this.apiConfig.model, Date.now());
      return this._toCanonical(response);
    } catch (error) {
      if (error.status === 429 && !isBillingRefusal(429, error.message) && await this.waitForRateLimitRetry({ retryCount: options.retryCount || 0, headers: error.headers, body: error.message })) {
        return this.chat(messages, { ...options, retryCount: (options.retryCount || 0) + 1 });
      }
      this.log.error("OpenAI chat API error:", error.message);
      throw error;
    }
  }

  async _chatResponses(messages, options = {}) {
    try {
      const response = await this._request("/responses", this._responsesPayload(messages, options), options.signal);
      this.lastRequestTimes.set(this.apiConfig.model, Date.now());
      return fromResponse(response);
    } catch (error) {
      if (error.status === 429 && !isBillingRefusal(429, error.message) && await this.waitForRateLimitRetry({ retryCount: options.retryCount || 0, headers: error.headers, body: error.message })) {
        return this.chat(messages, { ...options, retryCount: (options.retryCount || 0) + 1 });
      }
      this.log.error("OpenAI responses API error:", error.message);
      throw error;
    }
  }

  async* _streamResponses(messages, options = {}) {
    try {
      const response = await fetch(`${this.baseUrl}/responses`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.apiConfig.apiKey}` },
        body: JSON.stringify(this._responsesPayload(messages, options, true)),
        signal: options.signal,
      });
      this.lastRequestTimes.set(this.apiConfig.model, Date.now());
      if (!response.ok || !response.body) {
        const errBody = await response.text();
        throw new Error(`OpenAI stream API error: ${response.status} ${errBody}`);
      }
      const state = { calls: new Map(), sawToolCall: false };
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let finished = false;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop();
        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          let event;
          try { event = JSON.parse(line.slice(6)); } catch { continue; }
          for (const out of mapStreamEvent(event, state)) {
            if (out.type === "done" || out.type === "error") finished = true;
            yield out;
          }
        }
      }
      if (!finished) yield { type: "done", reason: state.sawToolCall ? "tool_calls" : "stop", usage: null };
    } catch (error) {
      this.log.error("OpenAI responses stream error:", error.message);
      yield { type: "error", error: error.message };
    }
  }

  async* streamChat(messages, options = {}) {
    await this.waitForRateLimit(this.apiConfig.model);
    if (this._usesResponses()) {
      yield* this._streamResponses(messages, options);
      return;
    }
    const payload = {
      model: this.apiConfig.model,
      messages: this._formatMessages(messages),
      stream: true,
      stream_options: { include_usage: true },
    };
    const streamEffort = nativeThinkingLevel("openai", this.apiConfig.model, options.thinking_level);
    if (streamEffort) payload.reasoning_effort = streamEffort;
    if (options.tools && options.tools.length > 0) {
      payload.tools = options.tools.map(t => ({ type: "function", function: t.function }));
      payload.tool_choice = options.tool_choice || "auto";
    }
    if (this.modelSettings?.quirks?.systemMessageRole === "user" && payload.messages[0]?.role === "system") {
      payload.messages[0].role = "user";
    }

    try {
      const response = await fetch(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.apiConfig.apiKey}` },
        body: JSON.stringify(payload),
        signal: options.signal,
      });
      this.lastRequestTimes.set(this.apiConfig.model, Date.now());
      if (!response.ok || !response.body) {
        const errBody = await response.text();
        throw new Error(`OpenAI stream API error: ${response.status} ${errBody}`);
      }

      let finalReason = "stop";
      let finalUsage = null;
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
          if (data === "[DONE]") continue;
          let chunk;
          try { chunk = JSON.parse(data); } catch { continue; }

          if (chunk.usage) {
            finalUsage = {
              prompt_tokens: chunk.usage.prompt_tokens,
              completion_tokens: chunk.usage.completion_tokens,
              total_tokens: chunk.usage.total_tokens,
              cached_tokens: chunk.usage.prompt_tokens_details?.cached_tokens || 0,
            };
          }
          const choice = chunk.choices?.[0];
          const delta = choice?.delta;
          if (!delta) continue;
          if (delta.content) yield { type: "text_delta", content: delta.content };
          if (delta.tool_calls) {
            for (const tc of delta.tool_calls) {
              if (tc.index === undefined) continue;
              if (tc.id && tc.function?.name) {
                yield { type: "tool_call_start", callId: tc.id, toolName: tc.function.name, index: tc.index };
              }
              if (tc.function?.arguments) {
                yield { type: "tool_call_delta", callId: tc.id, argumentChunk: tc.function.arguments, index: tc.index };
              }
            }
          }
          if (choice?.finish_reason) finalReason = choice.finish_reason;
        }
      }
      yield { type: "done", reason: finalReason, usage: finalUsage };
    } catch (error) {
      this.log.error("OpenAI stream chat error:", error.message);
      yield { type: "error", error: error.message };
    }
  }

  async _request(path, payload, signal) {
    const response = await fetch(`${this.baseUrl}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.apiConfig.apiKey}` },
      body: JSON.stringify(payload),
      signal,
    });
    if (!response.ok) {
      const body = await response.text();
      const error = new Error(`OpenAI API error: ${response.status} ${body}`);
      error.status = response.status;
      error.headers = response.headers;
      throw error;
    }
    return response.json();
  }

  /**
   * Whisper speech-to-text via OpenAI's REST API (multipart upload). Wired for the
   * AppMageOS Agent app's voice-input composer (OsAgentApp.js) -- see AiAgentRpc.transcribeAudio.
   * options: { audioBase64 (required), mimeType, filename, model, language }
   */
  async transcribeAudio(options = {}) {
    const { audioBase64, mimeType = "audio/webm", filename = "recording.webm", language } = options;
    if (!audioBase64) throw new Error("transcribeAudio: audioBase64 is required.");

    const buffer = Buffer.from(audioBase64, "base64");
    const form = new FormData();
    const file = new File([buffer], filename || "recording.webm", { type: mimeType });
    form.append("file", file);
    form.append("model", options.model || "whisper-1");
    if (language) form.append("language", language);

    const response = await fetch(`${this.baseUrl}/audio/transcriptions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.apiConfig.apiKey}` },
      body: form,
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(`OpenAI transcription API error: ${response.status} ${body}`);
    }
    const data = await response.json();
    return { text: data.text || "" };
  }

  /**
   * OpenAI text-to-speech via the REST API. Wired for the avatar's `speak()`
   * (AgentAvatarController.speak -> AiAgentRpc.synthesizeAvatarSpeech) --
   * the first provider to actually implement this (see
   * AIAgentService.js's VOICE_CAPABILITIES table, previously all-false).
   * options: { text (required), voice, model }
   * Returns { audioBase64, mimeType } -- base64 rather than a stream since
   * this crosses the RPC boundary to the client as one JSON payload, same
   * as transcribeAudio's shape in reverse.
   */
  /** Patches a RIFF/WAVE buffer's chunk-size fields in place with their real
   * values, replacing any 0xFFFFFFFF ("unknown/streaming length")
   * placeholder. Only rewrites the "data" chunk size and the outer RIFF
   * size (byte 4) -- other chunks (fmt, etc.) are untouched. No-op (safe)
   * if the buffer isn't RIFF/WAVE-shaped or the "data" chunk isn't found. */
  _fixWavHeaderSizes(buffer) {
    if (buffer.length < 44 || buffer.toString("ascii", 0, 4) !== "RIFF" || buffer.toString("ascii", 8, 12) !== "WAVE") return;
    let offset = 12;
    while (offset + 8 <= buffer.length) {
      const chunkId = buffer.toString("ascii", offset, offset + 4);
      const declaredSize = buffer.readUInt32LE(offset + 4);
      if (chunkId === "data") {
        const actualDataBytes = buffer.length - (offset + 8);
        if (declaredSize !== actualDataBytes) buffer.writeUInt32LE(actualDataBytes, offset + 4);
        break;
      }
      // An unknown/streaming-length chunk before "data" would make the
      // walk here unreliable too, but fmt (the only chunk OpenAI emits
      // before data) always declares its real, small size correctly.
      offset += 8 + declaredSize + (declaredSize % 2);
    }
    const riffDeclared = buffer.readUInt32LE(4);
    const actualRiffSize = buffer.length - 8;
    if (riffDeclared !== actualRiffSize) buffer.writeUInt32LE(actualRiffSize, 4);
  }

  /** Adds a little silence before and after a 16-bit-PCM WAV buffer's actual
   * audio (assumes _fixWavHeaderSizes has already run, so the "data" chunk
   * size is trustworthy) and rewrites the header sizes to match the new,
   * longer buffer. Only handles the single fmt+data layout OpenAI actually
   * emits -- see _fixWavHeaderSizes' chunk walk for the general case. */
  _padWavSilence(buffer, leadMs = 150, trailMs = 500) {
    if (buffer.length < 44 || buffer.toString("ascii", 0, 4) !== "RIFF") return buffer;
    const dataChunkOffset = buffer.indexOf(Buffer.from("data"));
    if (dataChunkOffset === -1) return buffer;
    const sampleRate = buffer.readUInt32LE(24);
    const blockAlign = buffer.readUInt16LE(32);
    const dataOffset = dataChunkOffset + 8;
    const dataBytes = buffer.subarray(dataOffset);
    const leadBytes = Buffer.alloc(Math.round(sampleRate * (leadMs / 1000)) * blockAlign);
    const trailBytes = Buffer.alloc(Math.round(sampleRate * (trailMs / 1000)) * blockAlign);
    const newData = Buffer.concat([leadBytes, dataBytes, trailBytes]);
    const header = buffer.subarray(0, dataOffset);
    const padded = Buffer.concat([header, newData]);
    padded.writeUInt32LE(newData.length, dataChunkOffset + 4);
    padded.writeUInt32LE(padded.length - 8, 4);
    return padded;
  }

  async synthesizeSpeech(options = {}) {
    const { text, voice = "alloy", model = "tts-1" } = options;
    if (!text) throw new Error("synthesizeSpeech: text is required.");

    // response_format "wav" (not "mp3"), 2026-08-27: OpenAI's mp3 output is
    // VBR with no reliable seek/duration header, and this build's WebKitGTK
    // (GStreamer's mp3 demuxer) was live-confirmed to misjudge frame
    // boundaries on it -- playback hit "ended" well before the real end of
    // the clip (user-reported: audio "stops at ... oa" mid-word, only ~70%
    // through). Uncompressed wav has no such ambiguity: the <audio> element
    // always plays to the actual sample count. Larger payload over the RPC
    // boundary, but these are short avatar utterances, not long-form audio.
    const response = await fetch(`${this.baseUrl}/audio/speech`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.apiConfig.apiKey}` },
      body: JSON.stringify({ model, voice, input: text, response_format: "wav" }),
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(`OpenAI speech synthesis API error: ${response.status} ${body}`);
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    // OpenAI streams this response without knowing the final length up
    // front, so it writes RIFF/data chunk sizes of 0xFFFFFFFF ("unknown
    // length") rather than real byte counts -- confirmed live 2026-08-27 by
    // dumping a synthesized clip and inspecting its header directly. We have
    // the complete buffer in hand at this point (arrayBuffer() only
    // resolves once the whole stream has drained), so patch in the true
    // sizes before this ever reaches the client. Left as 0xFFFFFFFF,
    // WebKitGTK's GStreamer-based wavparse element was live-confirmed to
    // sometimes stop reading well before actual EOF -- inconsistent
    // (sometimes fine, sometimes truncated), matching exactly what was
    // reported. This was the real root cause; the earlier mp3->wav format
    // switch was chasing a different, real-but-secondary GStreamer quirk.
    this._fixWavHeaderSizes(buffer);
    // A real synthesized clip was ingested and inspected sample-by-sample
    // live 2026-08-27: the data itself is complete and correct end-to-end
    // (confirmed a full sentence decaying naturally to silence), yet
    // playback still clipped the last word on the client -- so whatever's
    // eating the tail is the playback pipeline reaching an early EOS
    // relative to the real sample count, not missing data. Padding with a
    // little silence at both ends means that quirk lands on silence
    // instead of on real speech, regardless of its exact cause.
    return { audioBase64: this._padWavSilence(buffer).toString("base64"), mimeType: "audio/wav" };
  }

  /** The model ids this key can use right now (the provider's own list). */
  async listModels() {
    const response = await fetch(`${this.baseUrl}/models`, {
      headers: { Authorization: `Bearer ${this.apiConfig.apiKey}` },
    });
    if (!response.ok) throw new Error(`model list failed: ${response.status}`);
    const body = await response.json();
    return (body?.data || []).map((m) => m?.id).filter(Boolean);
  }

  /** Lightweight connectivity check used by the API-key verification flow (list models). */
  async verifyKey() {
    const response = await fetch(`${this.baseUrl}/models`, {
      headers: { Authorization: `Bearer ${this.apiConfig.apiKey}` },
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(`OpenAI key check failed: ${response.status} ${body}`);
    }
    return true;
  }

  _formatMessages(messages) {
    return messages.map(msg => {
      const out = { role: msg.role };
      if (msg.role === "tool" && msg.tool_call_id) {
        out.tool_call_id = msg.tool_call_id;
        out.name = msg.name;
        out.content = typeof msg.content === "object" ? JSON.stringify(msg.content) : String(msg.content ?? "");
        return out;
      }
      if (msg.role === "assistant" && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        out.content = msg.content ?? null;
        out.tool_calls = msg.tool_calls.map(tc => ({
          id: tc.id || `call_${Math.random().toString(36).slice(2, 10)}`,
          type: tc.type || "function",
          function: tc.function || { name: tc.name || "", arguments: typeof tc.arguments === "string" ? tc.arguments : JSON.stringify(tc.arguments || {}) },
        }));
        return out;
      }
      out.content = typeof msg.content === "string" ? msg.content : (msg.content ?? "");
      return out;
    });
  }

  _toCanonical(response) {
    const choice = response.choices[0];
    const message = { role: "assistant", content: choice.message.content };
    if (choice.message.tool_calls) {
      message.tool_calls = choice.message.tool_calls.map(tc => ({
        id: tc.id, type: tc.type, function: { name: tc.function.name, arguments: tc.function.arguments },
      }));
    }
    if (message.content === null) delete message.content;
    if (message.tool_calls && message.tool_calls.length === 0) delete message.tool_calls;
    return {
      message,
      finish_reason: choice.finish_reason,
      usage: response.usage ? {
        prompt_tokens: response.usage.prompt_tokens,
        completion_tokens: response.usage.completion_tokens,
        total_tokens: response.usage.total_tokens,
        cached_tokens: response.usage.prompt_tokens_details?.cached_tokens || 0,
      } : undefined,
    };
  }
}
