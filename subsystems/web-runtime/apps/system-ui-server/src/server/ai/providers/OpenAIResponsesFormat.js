// Conversion between the canonical chat shape every AppMageOS provider speaks
// (Chat Completions-style messages, tool_calls, usage) and OpenAI's Responses API.
//
// Why: gpt-6.x models refuse function tools with reasoning on /v1/chat/completions
// ("use /v1/responses or set reasoning_effort to 'none'", verified live 2026-12-02
// with gpt-6.1-terra). The agent loop needs both tools and reasoning, so those
// models go through /v1/responses. Callers keep the canonical shape unchanged.

/** Models that must use the Responses API: an explicit catalog flag, or the gpt-6 family. */
export function usesResponsesApi(model, modelSettings = {}) {
  if (modelSettings?.api === "responses") return true;
  if (modelSettings?.api === "chat_completions") return false;
  return /^gpt-6/i.test(String(model || ""));
}

const textOf = (content) => (typeof content === "object" && content !== null ? JSON.stringify(content) : String(content ?? ""));

function contentParts(content, role) {
  if (!Array.isArray(content)) return textOf(content);
  const textType = role === "assistant" ? "output_text" : "input_text";
  return content.map(part => {
    if (part?.type === "text") return { type: textType, text: part.text ?? "" };
    if (part?.type === "image_url") return { type: "input_image", image_url: part.image_url?.url ?? part.image_url };
    return part;
  });
}

/** Canonical messages -> { instructions, input } for /v1/responses. */
export function toResponsesInput(messages = []) {
  const instructions = [];
  const input = [];
  for (const msg of messages) {
    if (msg.role === "system" || msg.role === "developer") {
      instructions.push(textOf(msg.content));
      continue;
    }
    if (msg.role === "tool") {
      input.push({ type: "function_call_output", call_id: msg.tool_call_id, output: textOf(msg.content) });
      continue;
    }
    if (msg.role === "assistant" && Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
      if (msg.content) input.push({ role: "assistant", content: contentParts(msg.content, "assistant") });
      for (const tc of msg.tool_calls) {
        const fn = tc.function || { name: tc.name, arguments: tc.arguments };
        input.push({
          type: "function_call",
          call_id: tc.id,
          name: fn.name || "",
          arguments: typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments || {}),
        });
      }
      continue;
    }
    input.push({ role: msg.role, content: contentParts(msg.content, msg.role) });
  }
  return { instructions: instructions.length ? instructions.join("\n\n") : undefined, input };
}

/** Chat Completions tool definitions ({type, function:{name,…}}) -> flat Responses tools. */
export function toResponsesTools(tools = []) {
  return tools.map(t => {
    const fn = t.function || t;
    return { type: "function", name: fn.name, description: fn.description, parameters: fn.parameters ?? { type: "object", properties: {} } };
  });
}

export function toCanonicalUsage(usage) {
  if (!usage) return undefined;
  return {
    prompt_tokens: usage.input_tokens,
    completion_tokens: usage.output_tokens,
    total_tokens: usage.total_tokens,
    cached_tokens: usage.input_tokens_details?.cached_tokens || 0,
  };
}

function finishReason(response, hasToolCalls) {
  if (hasToolCalls) return "tool_calls";
  if (response?.status === "incomplete") return response.incomplete_details?.reason === "max_output_tokens" ? "length" : "stop";
  return "stop";
}

/** A /v1/responses result -> { message, finish_reason, usage } (same as the chat path). */
export function fromResponse(response) {
  const texts = [];
  const toolCalls = [];
  for (const item of response?.output || []) {
    if (item.type === "message") {
      for (const part of item.content || []) if (part.type === "output_text") texts.push(part.text);
    } else if (item.type === "function_call") {
      toolCalls.push({ id: item.call_id, type: "function", function: { name: item.name, arguments: item.arguments ?? "" } });
    }
  }
  const message = { role: "assistant" };
  if (texts.length) message.content = texts.join("");
  if (toolCalls.length) message.tool_calls = toolCalls;
  return { message, finish_reason: finishReason(response, toolCalls.length > 0), usage: toCanonicalUsage(response?.usage) };
}

/**
 * Maps one Responses streaming event to the canonical stream events
 * (text_delta / tool_call_start / tool_call_delta / done / error).
 * `state` carries call ids by output_index across events.
 */
export function mapStreamEvent(event, state) {
  switch (event?.type) {
    case "response.output_text.delta":
      return event.delta ? [{ type: "text_delta", content: event.delta }] : [];
    case "response.output_item.added":
      if (event.item?.type === "function_call") {
        state.calls.set(event.output_index, event.item.call_id);
        state.sawToolCall = true;
        return [{ type: "tool_call_start", callId: event.item.call_id, toolName: event.item.name, index: event.output_index }];
      }
      return [];
    case "response.function_call_arguments.delta":
      return [{ type: "tool_call_delta", callId: state.calls.get(event.output_index), argumentChunk: event.delta ?? "", index: event.output_index }];
    case "response.completed":
    case "response.incomplete":
      return [{ type: "done", reason: finishReason(event.response, state.sawToolCall), usage: toCanonicalUsage(event.response?.usage) }];
    case "response.failed":
      return [{ type: "error", error: event.response?.error?.message || "OpenAI response failed" }];
    case "error":
      return [{ type: "error", error: event.message || event.error?.message || "OpenAI stream error" }];
    default:
      return [];
  }
}
