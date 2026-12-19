// subsystems/web-runtime/apps/system-ui-server/src/server/ai/LocalAIProvider.js
//
// local-ai-engine-architecture.md §9, corrected per review: "everything must go through
// AIInferenceManager, don't hardcode anything in AgentToolLoop, the local provider is one among
// all the providers." This is a normal AIProviderBase subclass -- exactly the same shape as
// OpenAIProvider/AnthropicProvider/etc. -- registered into AIInferenceManager via
// registerLocalProvider() (see AIInferenceService), NOT a special "handler" object called
// directly by AIBackendManager. AgentToolLoop, AIAgentService, and every other caller reach it
// through the identical `this.inference.chat(providerId, model, messages, options)` path used
// for every cloud provider; none of them need to know local exists at all.
//
// Response parsing (SSE chunking, canonical chat shape) is ported near-verbatim from
// AppMageGatewayProvider (AppBuilder framework/server/helpers/ai-inference/), per §9's explicit
// "already-solved problem, port don't reinvent" instruction -- not re-derived here.

import { AIProviderBase } from "./providers/AIProviderBase.js";

/** Ported from AppMageGatewayProvider._parseSSE -- handles [DONE], blank lines, comment lines. */
async function* parseSSE(readableStream) {
  const decoder = new TextDecoder();
  const reader = readableStream.getReader();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) {
        const t = line.trim();
        if (!t || t.startsWith(":")) continue;
        if (t.startsWith("data:")) {
          const data = t.slice(5).trim();
          if (data === "[DONE]") return;
          try { yield JSON.parse(data); } catch { /* skip malformed lines */ }
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export class LocalAIProvider extends AIProviderBase {
  async initialize(config) {
    await super.initialize(config);
    // Passed through via AIInferenceManager.registerLocalProvider()'s extraProviderSettings
    // (AIInferenceService._initializeLocalBackend()) -- not constructor args, since
    // AIInferenceManager always constructs providers as `new ProviderClass(appServer, manager)`,
    // identical for every provider, local or cloud.
    this.orchestrator = this.providerSettings.orchestrator;
    this.catalogService = this.providerSettings.catalogService;
    this._fetch = this.providerSettings.fetchImpl || fetch;
    this._WebSocketImpl = this.providerSettings.webSocketImpl || null;
  }

  _runnerId(kind, modelId) {
    return `${kind}-${modelId}`;
  }

  /**
   * Live-verified against a real llama-server (b10930, 2026-09-13, Qwen3-0.6B on a test
   * laptop): Qwen3's "thinking" mode is on by default and can burn an entire small max_tokens
   * budget on reasoning before producing any final content (156 tokens to answer "Hello!" with
   * thinking on, 6 with it off) -- a real problem for a tool-agent use case on constrained
   * hardware. The top-level `"thinking": false` shorthand (the shape the AppBuilder reference
   * AppMageGatewayProvider already sends) had ZERO effect on this build -- only
   * `chat_template_kwargs.enable_thinking: false` actually worked. Defaulting OFF here for local
   * models, since fast/small tool-agent responses are the whole point of this tier (§3's
   * grammar-constrained-decoding rationale); pass `options.thinking: true` to opt back in for a
   * caller that explicitly wants deeper reasoning.
   */
  _thinkingKwargs(options) {
    return { chat_template_kwargs: { enable_thinking: options.thinking === true } };
  }

  /**
   * Real bug caught live (2026-09-13), traced by replaying the exact stored conversation
   * history of a stuck thread directly against llama-server: a tiny model (Qwen3-0.6B) with NO
   * repeat_penalty set falls into genuine in-context repetition lock-in -- once its own context
   * holds a few identical short replies (a realistic realtime-voice pattern: several near-
   * duplicate transcribed utterances each getting a short "Hi!"-shaped answer), it starts
   * repeating that exact prior reply verbatim for every subsequent turn, REGARDLESS of what the
   * new user message actually says. Confirmed by direct reproduction: the identical stored
   * history + a brand new, unrelated question -> "Hi!" (3 tokens) with no repeat_penalty;
   * the same request with repeat_penalty: 1.15 -> a real, contextually-appropriate answer. Not a
   * request-construction or caching bug -- llama-server's own sampler chain has no repetition
   * mitigation unless the caller explicitly asks for it, and nothing here ever did.
   */
  _samplingKwargs(options) {
    return { repeat_penalty: options.repeatPenalty ?? 1.15 };
  }

  async _ensureRunner(kind, options = {}) {
    const modelId = this.apiConfig.model;
    if (!modelId) throw new Error("LocalAIProvider: no model configured");
    return this.orchestrator.ensureRunner(this._runnerId(kind, modelId), modelId, {
      evictionPriority: options.evictionPriority,
      onStatus: options.onStatus,
    });
  }

  async chat(messages, options = {}) {
    await this.waitForRateLimit(this.apiConfig.model);
    const handle = await this._ensureRunner("llm", options);
    const payload = {
      model: this.apiConfig.model, messages, stream: false,
      ...(options.tools?.length && { tools: options.tools }),
      ...(options.tool_choice && { tool_choice: options.tool_choice }),
      ...(options.max_tokens && { max_tokens: options.max_tokens }),
      ...(options.temperature !== undefined && { temperature: options.temperature }),
      ...this._thinkingKwargs(options),
      ...this._samplingKwargs(options),
    };
    const res = await this._fetch(`http://${handle.host}:${handle.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: options.signal,
    });
    if (!res.ok) throw new Error(`LocalAIProvider.chat: runner returned ${res.status}`);
    return this._canonicalChat(await res.json());
  }

  async* streamChat(messages, options = {}) {
    await this.waitForRateLimit(this.apiConfig.model);
    const handle = await this._ensureRunner("llm", options);
    const payload = {
      model: this.apiConfig.model, messages, stream: true,
      ...(options.tools?.length && { tools: options.tools }),
      ...(options.tool_choice && { tool_choice: options.tool_choice }),
      ...(options.max_tokens && { max_tokens: options.max_tokens }),
      ...(options.temperature !== undefined && { temperature: options.temperature }),
      ...this._thinkingKwargs(options),
      ...this._samplingKwargs(options),
    };
    let res;
    try {
      res = await this._fetch(`http://${handle.host}:${handle.port}/v1/chat/completions`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload), signal: options.signal,
      });
    } catch (err) {
      yield { type: "error", error: err.message };
      return;
    }

    const callBufs = {};
    try {
      for await (const chunk of parseSSE(res.body)) {
        if (chunk.usage) {
          yield { type: "done", reason: chunk.choices?.[0]?.finish_reason || "stop", usage: chunk.usage };
          continue;
        }
        const choice = chunk.choices?.[0];
        if (!choice) continue;
        const delta = choice.delta;
        if (delta?.content) yield { type: "text_delta", content: delta.content };
        if (delta?.reasoning_content) yield { type: "reasoning_delta", content: delta.reasoning_content };
        if (delta?.tool_calls) {
          for (const tc of delta.tool_calls) {
            if (tc.index === undefined) continue;
            if (tc.id && tc.function?.name) {
              callBufs[tc.index] = { id: tc.id, name: tc.function.name, arguments: "" };
              yield { type: "tool_call_start", callId: tc.id, toolName: tc.function.name, index: tc.index };
            }
            if (tc.function?.arguments) {
              if (callBufs[tc.index]) callBufs[tc.index].arguments += tc.function.arguments;
              yield { type: "tool_call_delta", callId: callBufs[tc.index]?.id ?? tc.id, argumentChunk: tc.function.arguments, index: tc.index };
            }
          }
        }
        if (choice.finish_reason) yield { type: "done", reason: choice.finish_reason };
      }
    } catch (err) {
      yield { type: "error", error: err.message };
    }
  }

  async createEmbeddings(options = {}) {
    const { texts: rawTexts, output_dimensions } = options;
    if (!rawTexts?.length) throw new Error("LocalAIProvider.createEmbeddings: texts[] required.");
    const handle = await this._ensureRunner("embed", options);
    // An input longer than the model's window (llama-server: "input (602 tokens) is too large
    // to process ... (current batch size: 512)") fails the whole request. Small embedding
    // models only see their first few hundred tokens anyway, so the long inputs are shortened
    // by the ratio the server reports and sent again (conversation memory indexing
    // failed on every longer exchange).
    let texts = rawTexts.map((t) => String(t ?? ""));
    let res;
    for (let attempt = 0; ; attempt += 1) {
      res = await this._fetch(`http://${handle.host}:${handle.port}/v1/embeddings`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: this.apiConfig.model, input: texts, ...(output_dimensions && { dimensions: output_dimensions }) }),
        signal: options.signal,
      });
      if (res.ok) break;
      const body = await res.text?.().catch(() => "") || "";
      const tooLarge = /input \((\d+) tokens\) is too large.*?batch size: (\d+)/su.exec(body);
      if (!tooLarge || attempt >= 3) throw new Error(`LocalAIProvider.createEmbeddings: runner returned ${res.status}${body ? `: ${body.slice(0, 200)}` : ""}`);
      const ratio = Math.min(0.9, (Number(tooLarge[2]) / Number(tooLarge[1])) * 0.9);
      const longest = Math.max(...texts.map((t) => t.length));
      const cap = Math.max(64, Math.floor(longest * ratio));
      texts = texts.map((t) => (t.length > cap ? t.slice(0, cap) : t));
    }
    const json = await res.json();
    return { embeddings: (json.data || []).map((d) => d.embedding), usage: json.usage || null };
  }

  /** Batch TTS -- mirrors DeepgramProvider.synthesizeSpeech's exact return shape
   * ({audioBuffer, audioBase64, mimeType, voice}) so every caller (AIBackendManager's
   * executeTts, AIAgentService) works identically regardless of which provider answered. */
  async synthesizeSpeech(options = {}) {
    const { text, voice, speed = 1.0 } = options;
    if (!text?.trim()) throw new Error("LocalAIProvider.synthesizeSpeech: text required.");
    const handle = await this._ensureRunner("tts", options);
    const res = await this._fetch(`http://${handle.host}:${handle.port}/v1/audio/speech`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: text.trim(), voice, speed }),
      signal: options.signal,
    });
    if (!res.ok) {
      const body = await res.text?.().catch(() => "");
      throw new Error(`LocalAIProvider.synthesizeSpeech: runner returned ${res.status}${body ? `: ${body}` : ""}`);
    }
    const arrayBuf = await res.arrayBuffer();
    const buffer = Buffer.from(arrayBuf);
    return { audioBuffer: buffer, audioBase64: buffer.toString("base64"), mimeType: "audio/wav", voice: voice || this.apiConfig.model };
  }

  /**
   * Streaming TTS -- mirrors DeepgramProvider.streamSpeech's exact contract: an async generator
   * fed a `textStreamIterator` of text deltas, yielding raw PCM/WAV `Buffer` chunks as audio
   * becomes available, honoring `options.connectionTracker`/`options.signal` for barge-in
   * (CustomRealtimeVoiceEngine.interrupt() calls `connectionTracker.connection.close()`).
   *
   * The runner (sherpa-onnx OfflineTts, subsystems/web-runtime/local-speech-server) synthesizes
   * one whole utterance per request -- there is no token-by-token incremental synthesis the way
   * Deepgram's Aura streams it. This buffers text at the same sentence-boundary granularity
   * DeepgramProvider itself uses before flushing, then synthesizes and yields each sentence's
   * audio as one chunk (a real, disclosed latency/granularity difference, not a hidden gap).
   */
  async* streamSpeech(textStreamIterator, options = {}) {
    let closed = false;
    const connectionTracker = options.connectionTracker;
    if (connectionTracker) connectionTracker.connection = { close: () => { closed = true; } };

    try {
      let textBuffer = "";
      const sentences = [];

      for await (const textChunk of textStreamIterator) {
        if (closed || options.signal?.aborted) return;
        if (typeof textChunk !== "string" || textChunk.length === 0) continue;
        textBuffer += textChunk;
        const boundaryMatch = textBuffer.match(/(.*?[.!?\n,;:])(.*)/s);
        if (boundaryMatch) {
          const sendable = boundaryMatch[1].trim();
          textBuffer = boundaryMatch[2];
          if (sendable.length > 0) sentences.push(sendable);
        }
        while (sentences.length > 0) {
          if (closed || options.signal?.aborted) return;
          const sentence = sentences.shift();
          const { audioBuffer } = await this.synthesizeSpeech({ text: sentence, voice: options.voice, signal: options.signal, onStatus: options.onStatus });
          if (audioBuffer.byteLength > 0) yield audioBuffer;
          // One buffer is exactly one sentence, so its end is an exact caption anchor.
          try { options.onClauseEnd?.(sentence); } catch {}
        }
      }

      if (!closed && !options.signal?.aborted && textBuffer.trim().length > 0) {
        const { audioBuffer } = await this.synthesizeSpeech({ text: textBuffer.trim(), voice: options.voice, signal: options.signal, onStatus: options.onStatus });
        if (audioBuffer.byteLength > 0) yield audioBuffer;
        try { options.onClauseEnd?.(textBuffer.trim()); } catch {}
      }
    } finally {
      if (connectionTracker) connectionTracker.connection = null;
    }
  }

  /** Batch transcription intentionally unsupported -- this design is streaming-only for STT
   * (§3: "batch STT is useless for this use case"). Use the realtime path instead. */
  async transcribeAudio() {
    throw new Error("LocalAIProvider: batch transcribeAudio is not supported; local STT is streaming-only (§3). Use startLiveTranscription().");
  }

  /**
   * Full-duplex realtime STT -- mirrors DeepgramProvider.startLiveTranscription's exact
   * callback contract (onConnectionStateChange, onSpeechStart, onTranscript, onError) and return
   * shape ({sendAudio, close, keepAlive}), so CustomRealtimeVoiceEngine works identically
   * whether it's talking to Deepgram or local-ai-engine. Wire protocol to the runner itself
   * (subsystems/web-runtime/local-speech-server's /v1/stt) is internal, not Deepgram's -- see
   * that crate's own header comment for the {event: speech_start|transcript|vad_stop} shape.
   *
   * Moonshine (the local STT model family, §3) only exists as an offline/batch sherpa-onnx model
   * -- the runner VAD-segments audio and decodes each full utterance in one pass, so transcripts
   * only ever arrive as one isFinal:true result per utterance, never Deepgram-style incremental
   * `isFinal:false` partials. `speechFinal` is set equal to `isFinal` here since the runner has no
   * separate finer-grained signal to distinguish them.
   */
  async startLiveTranscription(options = {}) {
    this.log.info("startLiveTranscription: calling _ensureRunner('stt')");
    const handle = await this._ensureRunner("stt", options);
    this.log.info(`startLiveTranscription: _ensureRunner resolved, handle=${JSON.stringify(handle)}`);
    const wsUrl = `ws://${handle.host}:${handle.port}/v1/stt`;
    const callbacks = options.callbacks || {};
    // Global WHATWG WebSocket (native in Bun/Node), matching DeepgramProvider's own
    // onopen/onmessage/onclose/onerror idiom -- not the Node "ws" package's EventEmitter API
    // (`.on(...)`), which isn't even a dependency of this app (a real bug in an earlier draft
    // of this method: `await import("ws")` would have thrown at runtime, never actually
    // exercised because nothing had reached local realtime STT/TTS through the uniform
    // AIInferenceManager path until this pass wired that routing up).
    this.log.info(`startLiveTranscription: opening WS to ${wsUrl}`);
    const ws = this._WebSocketImpl ? new this._WebSocketImpl(wsUrl) : new WebSocket(wsUrl);

    await new Promise((resolve, reject) => {
      ws.onopen = () => { this.log.info("startLiveTranscription: ws.onopen fired"); resolve(); };
      ws.onerror = (err) => { this.log.error("startLiveTranscription: ws.onerror fired", err); reject(err); };
    });
    this.log.info("startLiveTranscription: WS open, proceeding");
    callbacks.onConnectionStateChange?.("open");

    ws.onclose = () => callbacks.onConnectionStateChange?.("closed");
    ws.onerror = (err) => callbacks.onError?.(err);
    ws.onmessage = (event) => {
      let msg;
      try { msg = JSON.parse(typeof event.data === "string" ? event.data : event.data.toString("utf8")); } catch { return; }
      if (msg.event === "speech_start") {
        callbacks.onSpeechStart?.();
      } else if (msg.event === "transcript") {
        callbacks.onTranscript?.({
          text: msg.text || "",
          isFinal: Boolean(msg.isFinal),
          speechFinal: Boolean(msg.isFinal),
          confidence: msg.confidence ?? 1.0,
        });
      } else if (msg.event === "vad_stop") {
        callbacks.onMetadata?.(msg);
      }
    };

    return {
      sendAudio: (buffer) => { if (ws.readyState === ws.OPEN) ws.send(buffer); },
      close: () => { if (ws.readyState === ws.OPEN) { ws.send("close"); ws.close(1000, "Client closed"); } },
      keepAlive: () => {},
    };
  }

  // Explicit scope decisions (§9): vision/image/video are not implemented for v1, same as the
  // Appbuilder reference provider's own unsupported-modality stubs.
  async analyzeImage() { throw new Error("LocalAIProvider: vision (analyzeImage) is not supported in this version — out of scope, see §9."); }
  async generateImage() { throw new Error("LocalAIProvider: generateImage not supported (opt-in plumbing only, §3)."); }
  async generateVideo() { throw new Error("LocalAIProvider: generateVideo not supported."); }
  async generateMusic() { throw new Error("LocalAIProvider: generateMusic not supported."); }
  async generateSoundEffect() { throw new Error("LocalAIProvider: generateSoundEffect not supported."); }
  async moderateContent() { throw new Error("LocalAIProvider: moderateContent not supported."); }

  _canonicalChat(json) {
    const choice = json.choices?.[0];
    if (!choice) throw new Error("LocalAIProvider.chat: empty choices[] in response.");
    const msg = choice.message;
    const out = { role: "assistant" };
    if (msg.content !== null && msg.content !== undefined) out.content = msg.content;
    if (msg.tool_calls?.length) {
      out.tool_calls = msg.tool_calls.map((tc) => ({ id: tc.id, type: tc.type, function: { name: tc.function.name, arguments: tc.function.arguments } }));
    }
    return {
      message: out,
      finish_reason: choice.finish_reason,
      usage: json.usage ? { prompt_tokens: json.usage.prompt_tokens, completion_tokens: json.usage.completion_tokens, total_tokens: json.usage.total_tokens } : undefined,
    };
  }
}
