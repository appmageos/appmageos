// AppMageOS port of AppBuilder framework/server/helpers/ai-inference/AnthropicProvider.js
// Ported near-verbatim — the original already used raw `fetch` (no SDK dependency),
// so this file only changes the base-class import. Other modalities are not a strength
// of the Anthropic Messages API and remain unimplemented (inherited from AIProviderBase),
// matching the original.
import { AIProviderBase } from "./AIProviderBase.js";
import { modelProfile, nativeThinkingLevel } from "../ModelProfiles.js";
import { isBillingRefusal } from "../../helpers/model-account-health.js";

// Current Claude models (Haiku/Sonnet/Opus/Fable/Mythos 5+, Opus 4.7+) reject non-default
// sampling parameters (temperature, top_p, top_k) with a 400, so none are sent to them.
const NO_SAMPLING = /^claude-(?:(?:opus|sonnet|haiku|fable|mythos)-[5-9]|opus-4-[7-9])/u;
// Models that take a mid-conversation {role: "system"} message (no beta header). Claude Sonnet 5
// and older take only the top-level system field.
const MID_SYSTEM = /^claude-(?:(?:opus|haiku|fable|mythos)-[5-9]|sonnet-(?:5-[1-9]|[6-9])|opus-4-[89])/u;
// Effort when the turn did not choose a thinking level. Haiku 5.5 and Opus 5.5 default to
// medium if nothing is sent; a spoken reply is short and latency-bound, so voice runs low.
// Thinking stays on for voice: with thinking: {type: "disabled"} on Haiku 5.5 the first call was
// only ~0.35 s faster (p50 1.51 s vs 1.86 s; the floor is time to first token) and the replies
// got worse (a plan not started, a document not attempted) -- 2026-12-10 default, 8 voice probes.
const DEFAULT_EFFORT = Object.freeze({ voice: "low", text: "medium" });
const DEEP_EFFORT = new Set(["xhigh", "max"]);

function apiModelId(model) {
  return String(model || "").toLowerCase().replace(/(\d)\.(\d)/gu, "$1-$2");
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.filter((part) => part?.type === "text").map((part) => part.text || "").join("\n");
  return "";
}

/** A tool result the loop reported as failed or refused ({ ok: false }, { refused: true }, { error }). */
function toolFailed(msg) {
  if (msg.isError === true || msg.is_error === true) return true;
  let value = msg.content;
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return false; }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return value.ok === false || value.refused === true || (value.ok !== true && value.error != null && value.error !== false && value.result === undefined);
}

function refusalError(stopDetails) {
  const category = stopDetails?.category ? ` (${stopDetails.category})` : "";
  const explanation = stopDetails?.explanation ? `: ${stopDetails.explanation}` : "";
  return Object.assign(new Error(`Claude declined this request${category}${explanation}. Rephrase it, or use another model for it.`), { code: "MODEL_REFUSAL", refusal: stopDetails || null });
}

export class AnthropicProvider extends AIProviderBase {
  constructor(appServer, manager) {
    super(appServer, manager);
    this.apiVersion = "2023-06-01";
  }

  async initialize(config) {
    await super.initialize(config);
    if (!this.apiConfig.apiKey) {
      throw new Error("AnthropicProvider: API key is missing.");
    }
    this.baseUrl = this.providerSettings?.baseUrl || "https://api.anthropic.com/v1";
  }

  get _model() {
    return apiModelId(this.apiConfig.model);
  }

  _headers(stream = false) {
    return {
      "x-api-key": this.apiConfig.apiKey,
      "anthropic-version": this.apiVersion,
      "content-type": "application/json",
      ...(stream ? { accept: "text/event-stream" } : {}),
    };
  }

  /** The request body shared by chat() and streamChat(). */
  _buildPayload(messages, options, stream) {
    const model = this._model;
    const { system, userMessages } = this._formatMessages(messages, model);
    const payload = {
      model,
      messages: userMessages,
      max_tokens: options.max_tokens ?? this.modelSettings?.maxOutputTokens ?? 4096,
      stream,
    };
    if (!NO_SAMPLING.test(model)) {
      const temperature = options.temperature ?? this.modelSettings?.defaultTemperature ?? this.providerSettings?.defaultTemperature;
      if (temperature !== undefined && temperature !== null) payload.temperature = temperature;
    }
    if (system.length) payload.system = system;
    if (options.tools && options.tools.length > 0) payload.tools = this._formatTools(options.tools);
    // Prompt caching: an explicit breakpoint on the first (stable) system block caches tools +
    // system; the top-level marker caches the growing conversation (each tool-loop call reads
    // the previous call's prefix).
    payload.cache_control = { type: "ephemeral" };
    const effort = this._effort(model, options);
    if (effort) payload.output_config = { ...(payload.output_config || {}), effort };
    // At xhigh/max the model thinks long before it answers: a 4096 cap cuts the turn off mid-thought
    // (stop_reason max_tokens). 64k is Anthropic's published starting point there; only used tokens bill.
    if (DEEP_EFFORT.has(effort) && options.max_tokens == null && !this.modelSettings?.maxOutputTokens) payload.max_tokens = 64000;
    return payload;
  }

  /** output_config.effort: the turn's own level, else low for voice and medium for text. */
  _effort(model, options) {
    const chosen = nativeThinkingLevel("anthropic", model, options.thinking_level);
    if (chosen) return chosen;
    const native = modelProfile("anthropic", model).native;
    if (!native || !Object.keys(native).length) return null;
    return native[this._voice(options) ? DEFAULT_EFFORT.voice : DEFAULT_EFFORT.text] || null;
  }

  _voice(options) {
    return options.voice_mode === true || options.mode === "voice";
  }

  async chat(messages, options = {}) {
    await this.waitForRateLimit(this.apiConfig.model);
    const payload = this._buildPayload(messages, options, false);
    try {
      const response = await fetch(`${this.baseUrl}/messages`, {
        method: "POST",
        headers: this._headers(false),
        body: JSON.stringify(payload),
        signal: options.signal,
      });
      this.lastRequestTimes.set(this.apiConfig.model, Date.now());

      if (!response.ok) {
        const errorBody = await response.text();
        if (response.status === 429 && !isBillingRefusal(429, errorBody) && await this.waitForRateLimitRetry({ retryCount: options.retryCount || 0, headers: response.headers, body: errorBody })) {
          return this.chat(messages, { ...options, retryCount: (options.retryCount || 0) + 1 });
        }
        throw Object.assign(new Error(`Anthropic API error: ${response.status} ${errorBody}`), { status: response.status });
      }
      const body = await response.json();
      if (body?.stop_reason === "refusal") throw refusalError(body.stop_details);
      return this._toCanonical(body);
    } catch (error) {
      this.log.error("Anthropic chat API error:", error.message);
      throw error;
    }
  }

  async* streamChat(messages, options = {}) {
    await this.waitForRateLimit(this.apiConfig.model);
    const payload = this._buildPayload(messages, options, true);

    try {
      const response = await fetch(`${this.baseUrl}/messages`, {
        method: "POST",
        headers: this._headers(true),
        body: JSON.stringify(payload),
        signal: options.signal,
      });
      this.lastRequestTimes.set(this.apiConfig.model, Date.now());
      if (!response.ok || !response.body) {
        const errorBody = await response.text().catch(() => "");
        if (response.status === 429 && !isBillingRefusal(429, errorBody) && await this.waitForRateLimitRetry({ retryCount: options.retryCount || 0, headers: response.headers, body: errorBody })) {
          yield* this.streamChat(messages, { ...options, retryCount: (options.retryCount || 0) + 1 });
          return;
        }
        if (response.status === 429 && !isBillingRefusal(429, errorBody)) this.noteRateLimit({ headers: response.headers, body: errorBody });
        throw Object.assign(new Error(`Anthropic stream API error: ${response.status} ${errorBody}`), { status: response.status });
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let inputTokens = 0, outputTokens = 0, cacheRead = 0, cacheWrite = 0, finalReason = "stop", stopDetails = null;
      const thinkingBlocks = new Map(); // index -> thinking block being assembled
      const toolIds = new Map(); // index -> tool_use id from its content_block_start

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop();
        for (const line of lines) {
          if (!line.startsWith("data:")) continue;
          let chunk;
          try { chunk = JSON.parse(line.slice(5).trim()); } catch { continue; }
          if (chunk.type === "error") {
            const kind = chunk.error?.type || "error";
            throw Object.assign(new Error(`Anthropic stream error: ${kind}: ${chunk.error?.message || ""}`.trim()), {
              ...(kind === "overloaded_error" ? { status: 529, code: "PROVIDER_UNAVAILABLE" } : kind === "rate_limit_error" ? { status: 429 } : kind === "api_error" ? { status: 500 } : {}),
            });
          }
          if (chunk.type === "message_start" && chunk.message?.usage) {
            const usage = chunk.message.usage;
            inputTokens = usage.input_tokens ?? inputTokens;
            outputTokens = usage.output_tokens ?? outputTokens;
            cacheRead = usage.cache_read_input_tokens ?? cacheRead;
            cacheWrite = usage.cache_creation_input_tokens ?? cacheWrite;
          } else if (chunk.type === "message_delta") {
            finalReason = chunk.delta?.stop_reason || finalReason;
            stopDetails = chunk.delta?.stop_details || chunk.stop_details || stopDetails;
            if (chunk.usage) {
              outputTokens = chunk.usage.output_tokens ?? outputTokens;
              if (chunk.usage.input_tokens != null) inputTokens = chunk.usage.input_tokens;
              if (chunk.usage.cache_read_input_tokens != null) cacheRead = chunk.usage.cache_read_input_tokens;
              if (chunk.usage.cache_creation_input_tokens != null) cacheWrite = chunk.usage.cache_creation_input_tokens;
            }
          } else if (chunk.type === "content_block_start" && (chunk.content_block?.type === "thinking" || chunk.content_block?.type === "redacted_thinking")) {
            thinkingBlocks.set(chunk.index, { ...chunk.content_block });
          } else if (chunk.type === "content_block_delta" && chunk.delta?.type === "thinking_delta" && thinkingBlocks.has(chunk.index)) {
            const block = thinkingBlocks.get(chunk.index);
            block.thinking = (block.thinking || "") + (chunk.delta.thinking || "");
          } else if (chunk.type === "content_block_delta" && chunk.delta?.type === "signature_delta" && thinkingBlocks.has(chunk.index)) {
            const block = thinkingBlocks.get(chunk.index);
            block.signature = (block.signature || "") + (chunk.delta.signature || "");
          } else if (chunk.type === "content_block_delta" && chunk.delta?.type === "text_delta") {
            yield { type: "text_delta", content: chunk.delta.text };
          } else if (chunk.type === "content_block_start" && chunk.content_block?.type === "tool_use") {
            toolIds.set(chunk.index, chunk.content_block.id);
            yield { type: "tool_call_start", callId: chunk.content_block.id, toolName: chunk.content_block.name, index: chunk.index };
          } else if (chunk.type === "content_block_delta" && chunk.delta?.type === "input_json_delta") {
            yield { type: "tool_call_delta", callId: toolIds.get(chunk.index), argumentChunk: chunk.delta.partial_json, index: chunk.index };
          }
        }
      }
      if (finalReason === "refusal") throw refusalError(stopDetails);
      const usage = inputTokens || outputTokens || cacheRead || cacheWrite ? this._usage({
        input_tokens: inputTokens, output_tokens: outputTokens, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheWrite,
      }) : undefined;
      const blocks = [...thinkingBlocks.entries()].sort((a, b) => a[0] - b[0]).map(([, block]) => block);
      yield { type: "done", reason: finalReason, usage, ...(blocks.length ? { providerBlocks: { anthropic: blocks } } : {}) };
    } catch (error) {
      this.log.error("Anthropic stream chat error:", error.message);
      yield { type: "error", error: error.message, ...(error.status ? { status: error.status } : {}), ...(error.code ? { code: error.code } : {}) };
    }
  }

  /** Canonical usage: prompt_tokens counts every input token (cached ones too), as other providers do. */
  _usage(usage) {
    const input = Number(usage.input_tokens) || 0;
    const cacheRead = Number(usage.cache_read_input_tokens) || 0;
    const cacheWrite = Number(usage.cache_creation_input_tokens) || 0;
    const output = Number(usage.output_tokens) || 0;
    const prompt = input + cacheRead + cacheWrite;
    return {
      prompt_tokens: prompt,
      completion_tokens: output,
      total_tokens: prompt + output,
      cached_tokens: cacheRead,
      cache_read_input_tokens: cacheRead,
      cache_creation_input_tokens: cacheWrite,
    };
  }

  /** The model ids this key can use right now (the provider's own list). */
  async listModels() {
    const response = await fetch(`${this.baseUrl}/models?limit=1000`, {
      headers: { "x-api-key": this.apiConfig.apiKey, "anthropic-version": this.apiVersion },
    });
    if (!response.ok) throw new Error(`model list failed: ${response.status}`);
    const body = await response.json();
    return (body?.data || []).map((m) => m?.id).filter(Boolean);
  }

  /** Lightweight connectivity check used by the API-key verification flow. */
  async verifyKey() {
    const response = await fetch(`${this.baseUrl}/models`, {
      headers: { "x-api-key": this.apiConfig.apiKey, "anthropic-version": this.apiVersion },
    });
    if (!response.ok) {
      throw new Error(`Anthropic key check failed: ${response.status} ${await response.text().catch(() => "")}`);
    }
    return true;
  }

  /**
   * Canonical (OpenAI-shaped) messages -> { system, userMessages }.
   * The first system message is the top-level system prompt, with the cache breakpoint. A later
   * system message (a compacted summary, a note) is kept, never dropped: a mid-conversation
   * {role: "system"} message where the model takes one and the API allows it there (right after a
   * user turn, and followed by an assistant turn or last); otherwise a <system-note> text block at
   * the start of the next user turn; failing that (nothing after it, or before any user turn) an
   * extra top-level system block after the cached first one.
   */
  _formatMessages(messages, model = this._model) {
    const midSystem = MID_SYSTEM.test(model);
    const system = [];
    const out = []; // { role, content: [] }, merged per role
    let pendingNotes = []; // system notes waiting for the next user turn
    const roleOf = (msg) => (msg.role === "tool" ? "user" : msg.role);

    const append = (role, parts) => {
      if (!parts.length) return;
      const last = out.at(-1);
      if (last && last.role === role) last.content.push(...parts);
      else out.push({ role, content: parts });
    };

    messages.forEach((msg, i) => {
      if (msg.role === "system") {
        const text = textOf(msg.content);
        if (!text) return;
        if (!system.length) {
          system.push({ type: "text", text, cache_control: { type: "ephemeral" } });
          return;
        }
        const prev = out.at(-1);
        const next = messages.slice(i + 1).find((m) => m.role !== "system");
        if (midSystem && prev?.role === "user" && (!next || roleOf(next) === "assistant")) {
          out.push({ role: "system", content: text });
        } else if (prev && next && roleOf(next) === "user") {
          pendingNotes.push(text);
        } else {
          system.push({ type: "text", text });
        }
        return;
      }
      const role = roleOf(msg);
      const parts = [];
      if (role === "user" && pendingNotes.length) {
        parts.push(...pendingNotes.map((text) => ({ type: "text", text: `<system-note>\n${text}\n</system-note>` })));
        pendingNotes = [];
      }

      // Claude's own thinking blocks from this assistant turn go back first and unchanged
      // (the API drops, unbilled, any block the current model cannot read).
      if (msg.role === "assistant" && Array.isArray(msg.providerBlocks?.anthropic)) {
        parts.push(...msg.providerBlocks.anthropic);
      }
      if (msg.role === "tool") {
        // A tool result is only a tool_result block (its text is its content, not a second block).
      } else if (typeof msg.content === "string") {
        if (msg.content) parts.push({ type: "text", text: msg.content });
      } else if (Array.isArray(msg.content)) {
        msg.content.forEach(part => {
          if (part.type === "text") { if (part.text) parts.push({ type: "text", text: part.text }); }
          else if (part.type === "image_url" && String(part.image_url?.url || "").startsWith("data:")) {
            const [header, base64Data] = part.image_url.url.split(",");
            const mimeType = header.match(/:(.*?);/)?.[1];
            if (mimeType && base64Data) {
              parts.push({ type: "image", source: { type: "base64", media_type: mimeType, data: base64Data } });
            }
          }
        });
      }
      if (msg.role === "assistant" && Array.isArray(msg.tool_calls)) {
        for (const call of msg.tool_calls) {
          let input = {};
          try { input = JSON.parse(call.function?.arguments || "{}") || {}; } catch { input = {}; }
          parts.push({ type: "tool_use", id: call.id, name: call.function?.name, input });
        }
      }
      if (msg.role === "tool") {
        parts.push({
          type: "tool_result",
          tool_use_id: msg.tool_call_id,
          content: typeof msg.content === "object" ? JSON.stringify(msg.content) : String(msg.content),
          ...(toolFailed(msg) ? { is_error: true } : {}),
        });
      }
      append(role, parts);
    });
    for (const text of pendingNotes) system.push({ type: "text", text });
    return { system, userMessages: out };
  }

  _formatTools(tools) {
    return tools.map(tool => ({
      name: tool.function.name,
      description: tool.function.description,
      input_schema: tool.function.parameters || { type: "object", properties: {} },
    }));
  }

  _toCanonical(response) {
    const message = { role: "assistant", content: null };
    let textContent = "";
    const toolCalls = [];
    const thinkingBlocks = [];
    if (Array.isArray(response.content)) {
      response.content.forEach(block => {
        if (block.type === "thinking" || block.type === "redacted_thinking") thinkingBlocks.push(block);
        else if (block.type === "text") textContent += block.text;
        else if (block.type === "tool_use") {
          toolCalls.push({ id: block.id, type: "function", function: { name: block.name, arguments: JSON.stringify(block.input || {}) } });
        }
      });
    }
    if (textContent) message.content = textContent;
    if (toolCalls.length > 0) message.tool_calls = toolCalls;
    if (thinkingBlocks.length > 0) message.providerBlocks = { anthropic: thinkingBlocks };
    return {
      message,
      finish_reason: response.stop_reason,
      usage: response.usage ? this._usage(response.usage) : undefined,
    };
  }
}
