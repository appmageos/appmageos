// OpenAI Responses API conversion (gpt-6.x needs /v1/responses for tools + reasoning).
import { describe, test, expect } from "bun:test";
import { usesResponsesApi, toResponsesInput, toResponsesTools, fromResponse, mapStreamEvent } from "../src/server/ai/providers/OpenAIResponsesFormat.js";

describe("OpenAI Responses format", () => {
  test("which models use the Responses API", () => {
    expect(usesResponsesApi("gpt-6.1-terra")).toBe(true);
    expect(usesResponsesApi("gpt-5.5-mini")).toBe(false);
    expect(usesResponsesApi("gpt-5.5-mini", { api: "responses" })).toBe(true);
    expect(usesResponsesApi("gpt-6.1-terra", { api: "chat_completions" })).toBe(false);
  });

  test("messages: system -> instructions, tool calls and results -> items", () => {
    const { instructions, input } = toResponsesInput([
      { role: "system", content: "Be brief." },
      { role: "user", content: [{ type: "text", text: "Look" }, { type: "image_url", image_url: { url: "data:image/png;base64,AA" } }] },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{\"a\":1}" } }] },
      { role: "tool", tool_call_id: "c1", name: "f", content: { ok: true } },
      { role: "assistant", content: "Done" },
    ]);
    expect(instructions).toBe("Be brief.");
    expect(input).toEqual([
      { role: "user", content: [{ type: "input_text", text: "Look" }, { type: "input_image", image_url: "data:image/png;base64,AA" }] },
      { type: "function_call", call_id: "c1", name: "f", arguments: "{\"a\":1}" },
      { type: "function_call_output", call_id: "c1", output: "{\"ok\":true}" },
      { role: "assistant", content: "Done" },
    ]);
  });

  test("tools flatten", () => {
    expect(toResponsesTools([{ type: "function", function: { name: "f", description: "d", parameters: { type: "object" } } }]))
      .toEqual([{ type: "function", name: "f", description: "d", parameters: { type: "object" } }]);
  });

  test("responses -> canonical message, finish reason and usage", () => {
    const usage = { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 2 } };
    const call = fromResponse({ status: "completed", usage, output: [{ type: "reasoning" }, { type: "function_call", call_id: "c9", name: "g", arguments: "{}" }] });
    expect(call).toEqual({ message: { role: "assistant", tool_calls: [{ id: "c9", type: "function", function: { name: "g", arguments: "{}" } }] }, finish_reason: "tool_calls",
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cached_tokens: 2 } });
    const text = fromResponse({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [{ type: "message", content: [{ type: "output_text", text: "Hi" }] }] });
    expect(text.message.content).toBe("Hi");
    expect(text.finish_reason).toBe("length");
  });

  test("stream events map to canonical events with call ids carried by output index", () => {
    const state = { calls: new Map(), sawToolCall: false };
    const out = [
      { type: "response.output_text.delta", delta: "He" },
      { type: "response.output_item.added", output_index: 1, item: { type: "function_call", call_id: "c1", name: "f" } },
      { type: "response.function_call_arguments.delta", output_index: 1, delta: "{\"a\"" },
      { type: "response.completed", response: { status: "completed", usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 } } },
    ].flatMap(e => mapStreamEvent(e, state));
    expect(out).toEqual([
      { type: "text_delta", content: "He" },
      { type: "tool_call_start", callId: "c1", toolName: "f", index: 1 },
      { type: "tool_call_delta", callId: "c1", argumentChunk: "{\"a\"", index: 1 },
      { type: "done", reason: "tool_calls", usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3, cached_tokens: 0 } },
    ]);
    expect(mapStreamEvent({ type: "response.failed", response: { error: { message: "boom" } } }, state)).toEqual([{ type: "error", error: "boom" }]);
  });
});
