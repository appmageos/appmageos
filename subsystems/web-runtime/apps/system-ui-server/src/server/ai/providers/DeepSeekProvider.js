// AppMageOS port of AppBuilder framework/server/helpers/ai-inference/DeepSeekProvider.js
// DeepSeek exposes an OpenAI-compatible API; ported to plain fetch (no `openai` SDK dep)
// consistent with OpenAIProvider.js in this same directory.
import { AIProviderBase } from "./AIProviderBase.js";
import { isBillingRefusal } from "../../helpers/model-account-health.js";

export class DeepSeekProvider extends AIProviderBase {
  async initialize(config) {
    await super.initialize(config);
    if (!this.apiConfig.apiKey) {
      throw new Error("DeepSeekProvider: API key is missing.");
    }
    this.baseUrl = this.providerSettings?.baseUrl || "https://api.deepseek.com/v1";
  }

  async chat(messages, options = {}) {
    await this.waitForRateLimit(this.apiConfig.model);
    const payload = {
      model: this.apiConfig.model,
      messages: this._formatMessages(messages),
      temperature: options.temperature ?? this.modelSettings?.defaultTemperature ?? this.providerSettings?.defaultTemperature,
      max_tokens: options.max_tokens ?? this.modelSettings?.maxOutputTokens,
    };
    if (options.tools && options.tools.length > 0) {
      payload.tools = options.tools.map(t => ({ type: "function", function: t.function }));
      payload.tool_choice = options.tool_choice || "auto";
    }

    try {
      const response = await fetch(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.apiConfig.apiKey}` },
        body: JSON.stringify(payload),
        signal: options.signal,
      });
      this.lastRequestTimes.set(this.apiConfig.model, Date.now());
      if (!response.ok) {
        const body = await response.text();
        if (response.status === 429 && !isBillingRefusal(429, body) && await this.waitForRateLimitRetry({ retryCount: options.retryCount || 0, headers: response.headers, body: body })) {
          return this.chat(messages, { ...options, retryCount: (options.retryCount || 0) + 1 });
        }
        throw new Error(`DeepSeek API error: ${response.status} ${body}`);
      }
      return this._toCanonical(await response.json());
    } catch (error) {
      this.log.error("DeepSeek chat API error:", error.message);
      throw error;
    }
  }

  async* streamChat(messages, options = {}) {
    await this.waitForRateLimit(this.apiConfig.model);
    const payload = {
      model: this.apiConfig.model,
      messages: this._formatMessages(messages),
      stream: true,
      temperature: options.temperature ?? this.modelSettings?.defaultTemperature ?? this.providerSettings?.defaultTemperature,
      max_tokens: options.max_tokens ?? this.modelSettings?.maxOutputTokens,
    };
    if (options.tools && options.tools.length > 0) {
      payload.tools = options.tools.map(t => ({ type: "function", function: t.function }));
      payload.tool_choice = options.tool_choice || "auto";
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
        throw new Error(`DeepSeek stream API error: ${response.status} ${await response.text()}`);
      }
      let finalReason = "stop";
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
          const choice = chunk.choices?.[0];
          const delta = choice?.delta;
          if (!delta) continue;
          if (delta.content) yield { type: "text_delta", content: delta.content };
          if (delta.tool_calls) {
            for (const tc of delta.tool_calls) {
              if (tc.index === undefined) continue;
              if (tc.id && tc.function?.name) yield { type: "tool_call_start", callId: tc.id, toolName: tc.function.name, index: tc.index };
              if (tc.function?.arguments) yield { type: "tool_call_delta", callId: tc.id, argumentChunk: tc.function.arguments, index: tc.index };
            }
          }
          if (choice?.finish_reason) finalReason = choice.finish_reason;
        }
      }
      yield { type: "done", reason: finalReason };
    } catch (error) {
      this.log.error("DeepSeek stream chat error:", error.message);
      yield { type: "error", error: error.message };
    }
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

  async verifyKey() {
    const response = await fetch(`${this.baseUrl}/models`, {
      headers: { Authorization: `Bearer ${this.apiConfig.apiKey}` },
    });
    if (!response.ok) throw new Error(`DeepSeek key check failed: ${response.status}`);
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
    return {
      message,
      finish_reason: choice.finish_reason,
      usage: response.usage ? {
        prompt_tokens: response.usage.prompt_tokens,
        completion_tokens: response.usage.completion_tokens,
        total_tokens: response.usage.total_tokens,
      } : undefined,
    };
  }
}
