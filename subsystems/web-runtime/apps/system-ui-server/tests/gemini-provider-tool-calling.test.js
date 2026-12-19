// Regression coverage for a real, live-confirmed bug (2026-08-27): GeminiProvider's
// non-streaming chat() path silently dropped tool_calls entirely (only ever read
// `part.text`), and its outbound message translation stuffed both a tool-call-bearing
// assistant turn and a tool-result turn in as plain text instead of Gemini's
// functionCall/functionResponse shape -- meaning Gemini (the DEFAULT configured
// provider) could never actually participate in the agent's tool-calling loop at all.
import { test } from "node:test";
import assert from "node:assert/strict";
import { GeminiProvider } from "../src/server/ai/providers/GeminiProvider.js";

function makeProvider() {
  const provider = Object.create(GeminiProvider.prototype);
  provider.log = { error: () => {}, warn: () => {}, info: () => {} };
  return provider;
}

test("_toCanonical parses a functionCall part into message.tool_calls (not dropped as empty text)", () => {
  const provider = makeProvider();
  const geminiResponse = {
    candidates: [{
      content: { parts: [{ functionCall: { name: "avatar_control", args: { action: "speak", text: "hi" } } }] },
      finishReason: "STOP",
    }],
  };
  const result = provider._toCanonical(geminiResponse);
  assert.equal(result.message.tool_calls.length, 1);
  assert.equal(result.message.tool_calls[0].function.name, "avatar_control");
  assert.deepEqual(JSON.parse(result.message.tool_calls[0].function.arguments), { action: "speak", text: "hi" });
});

test("_toCanonical still handles a plain text-only response with no tool_calls key at all", () => {
  const provider = makeProvider();
  const geminiResponse = { candidates: [{ content: { parts: [{ text: "hello" }] }, finishReason: "STOP" }] };
  const result = provider._toCanonical(geminiResponse);
  assert.equal(result.message.content, "hello");
  assert.equal(result.message.tool_calls, undefined);
});

test("_toCanonical joins multiple text parts and ignores functionCall parts when computing content", () => {
  const provider = makeProvider();
  const geminiResponse = {
    candidates: [{ content: { parts: [{ text: "part one " }, { text: "part two" }] } }],
  };
  const result = provider._toCanonical(geminiResponse);
  assert.equal(result.message.content, "part one part two");
});

test("_toGeminiContents translates an assistant tool_calls turn into a functionCall part, not dropped text", () => {
  const provider = makeProvider();
  const { contents } = provider._toGeminiContents([
    { role: "user", content: "do the thing" },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", function: { name: "avatar_control", arguments: '{"action":"speak","text":"hi"}' } }] },
  ]);
  const modelTurn = contents[1];
  assert.equal(modelTurn.role, "model");
  const functionCallPart = modelTurn.parts.find((p) => p.functionCall);
  assert.ok(functionCallPart, "expected a functionCall part, not dropped");
  assert.equal(functionCallPart.functionCall.name, "avatar_control");
  assert.deepEqual(functionCallPart.functionCall.args, { action: "speak", text: "hi" });
});

test("_toGeminiContents translates a tool-result message into a functionResponse part with role 'user' (this API variant rejects 'function')", () => {
  const provider = makeProvider();
  const { contents } = provider._toGeminiContents([
    { role: "tool", tool_call_id: "c1", name: "avatar_control", content: JSON.stringify({ ok: true, action: "speak" }) },
  ]);
  assert.equal(contents[0].role, "user");
  const responsePart = contents[0].parts[0].functionResponse;
  assert.equal(responsePart.name, "avatar_control");
  assert.deepEqual(responsePart.response, { ok: true, action: "speak" });
});

test("_toGeminiContents round-trip: a full call+response pair both survive translation, not just one side", () => {
  const provider = makeProvider();
  const { contents } = provider._toGeminiContents([
    { role: "user", content: "wave at me" },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", function: { name: "avatar_control", arguments: '{"action":"gesture","gesture":"wave"}' } }] },
    { role: "tool", name: "avatar_control", content: JSON.stringify({ ok: true }) },
  ]);
  assert.equal(contents.length, 3);
  assert.ok(contents[1].parts.some((p) => p.functionCall?.name === "avatar_control"));
  assert.equal(contents[2].role, "user");
});

test("_toCanonical captures thoughtSignature onto the tool_call object when Gemini sends one", () => {
  const provider = makeProvider();
  const geminiResponse = {
    candidates: [{ content: { parts: [{ functionCall: { name: "avatar_control", args: {} }, thoughtSignature: "sig-abc123" }] } }],
  };
  const result = provider._toCanonical(geminiResponse);
  assert.equal(result.message.tool_calls[0].thoughtSignature, "sig-abc123");
});

test("_toGeminiContents replays a captured thoughtSignature back onto the functionCall part", () => {
  const provider = makeProvider();
  const { contents } = provider._toGeminiContents([
    { role: "assistant", content: null, tool_calls: [{ id: "c1", thoughtSignature: "sig-abc123", function: { name: "avatar_control", arguments: "{}" } }] },
  ]);
  const functionCallPart = contents[0].parts.find((p) => p.functionCall);
  assert.equal(functionCallPart.thoughtSignature, "sig-abc123");
});

test("_toGeminiContents omits thoughtSignature entirely when the call never had one (no provider ever required it before)", () => {
  const provider = makeProvider();
  const { contents } = provider._toGeminiContents([
    { role: "assistant", content: null, tool_calls: [{ id: "c1", function: { name: "avatar_control", arguments: "{}" } }] },
  ]);
  const functionCallPart = contents[0].parts.find((p) => p.functionCall);
  assert.equal("thoughtSignature" in functionCallPart, false);
});

test("_toGeminiContents still handles ordinary text-only messages exactly as before", () => {
  const provider = makeProvider();
  const { contents, systemInstruction } = provider._toGeminiContents([
    { role: "system", content: "be helpful" },
    { role: "user", content: "hi" },
    { role: "assistant", content: "hello there" },
  ]);
  assert.equal(systemInstruction.parts[0].text, "be helpful");
  assert.deepEqual(contents, [
    { role: "user", parts: [{ text: "hi" }] },
    { role: "model", parts: [{ text: "hello there" }] },
  ]);
});

test("tool parameters go to Gemini as JSON Schema (parametersJsonSchema), so maps like secret_env are accepted", async () => {
  const { geminiFunctionDeclarations } = await import("../src/server/ai/providers/GeminiProvider.js");
  const { AgentToolRegistry } = await import("../src/server/ai/tools/AgentToolRegistry.js");
  const shell = new AgentToolRegistry({}).getToolDefinitions?.().find?.((t) => t.function?.name === "run_shell_command")
    || { type: "function", function: { name: "run_shell_command", description: "x", parameters: { type: "object", properties: { secret_env: { type: "object", additionalProperties: { type: "string" } } } } } };
  const [decl] = geminiFunctionDeclarations([shell]);
  assert.equal(decl.name, "run_shell_command");
  assert.equal(decl.parameters, undefined, "the OpenAPI-subset field rejects additionalProperties");
  assert.ok(decl.parametersJsonSchema.properties.secret_env.additionalProperties);
});

test("streaming: several functionCall parts in one reply stay separate calls, and the first keeps its thoughtSignature (live 400, 2026-12-04)", async () => {
  const provider = makeProvider();
  provider.apiConfig = { model: "gemini-4-hydrogen", apiKey: "k" };
  provider.baseUrl = "http://x";
  provider.lastRequestTimes = new Map();
  provider.waitForRateLimit = async () => {};
  const chunk = { candidates: [{ content: { parts: [
    { functionCall: { name: "list_directory", args: { path: "~/Documents" } }, thoughtSignature: "SIG1" },
    { functionCall: { name: "list_directory", args: { path: "~/Documents/x" } } },
    { functionCall: { name: "permissions_status", args: {} } },
  ] }, finishReason: "STOP" }] };
  const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`)); c.close(); } });
  provider.fetchWithRetry = async () => ({ ok: true, body });
  const starts = [];
  for await (const event of provider.streamChat([{ role: "user", content: "hi" }], {})) if (event.type === "tool_call_start") starts.push(event);
  assert.deepEqual(starts.map((e) => e.index), [0, 1, 2], "each call has its own index");
  assert.equal(new Set(starts.map((e) => e.callId)).size, 3, "and its own id (the same tool twice included)");
  assert.equal(starts[0].thoughtSignature, "SIG1");
});

// 2026-12-04: voice turns logged 0 cached tokens because the cached count was never read.
test("_toCanonical reports Gemini's implicitly cached prompt tokens", () => {
  const provider = makeProvider();
  const out = provider._toCanonical({
    candidates: [{ content: { parts: [{ text: "hi" }] }, finishReason: "STOP" }],
    usageMetadata: { promptTokenCount: 20000, cachedContentTokenCount: 15000, candidatesTokenCount: 3, totalTokenCount: 20003 },
  });
  assert.equal(out.usage.cached_tokens, 15000);
});

test("_toGeminiContents wraps a list, string or null tool result in an object (Gemini rejects a repeated response)", () => {
  const provider = makeProvider();
  for (const [content, expected] of [["[1,2]", { result: [1, 2] }], ['"done"', { result: "done" }], ["null", { result: null }], ['{"ok":true}', { ok: true }]]) {
    const { contents } = provider._toGeminiContents([{ role: "tool", tool_call_id: "c1", name: "os", content }]);
    assert.deepEqual(contents.at(-1).parts[0].functionResponse.response, expected, content);
  }
});
