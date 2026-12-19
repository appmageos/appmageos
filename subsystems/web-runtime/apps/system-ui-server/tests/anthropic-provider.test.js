// CLAUDE-provider (2026-12-10): the Anthropic provider against the Messages API rules for the
// current Claude models (Haiku 5.5 / Sonnet 5.5 / Opus 5.5): no sampling parameters, every system
// message kept, prompt caching on tools + system, effort per mode, refusals and stream errors,
// 429 retry while streaming, is_error tool results, tool-call ids while streaming, valid ids.
import { test, after } from "node:test";
import { restoreGlobalsAfter } from "./helpers/restore-globals.js";

restoreGlobalsAfter(["fetch"], after);
import assert from "node:assert/strict";
import { AnthropicProvider } from "../src/server/ai/providers/AnthropicProvider.js";
import MODELS_CONFIG from "../src/server/ai/models.config.js";

async function makeProvider(model = "claude-haiku-5-5") {
  const provider = new AnthropicProvider(null, null);
  provider.log = { warn: () => {}, error: () => {}, info: () => {}, debug: () => {} };
  provider.delay = async () => {};
  await provider.initialize({ apiKey: "test-key", model, modelSettings: {}, providerSettings: {} });
  return provider;
}

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) };
}

function sseResponse(events) {
  const text = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
  const bytes = new TextEncoder().encode(text);
  const body = new ReadableStream({
    start(controller) {
      // Split mid-line to exercise buffering.
      const mid = Math.floor(bytes.length / 2);
      controller.enqueue(bytes.slice(0, mid));
      controller.enqueue(bytes.slice(mid));
      controller.close();
    },
  });
  return { ok: true, status: 200, headers: new Headers(), body, text: async () => text };
}

function captureFetch(responses) {
  const bodies = [];
  const queue = [...responses];
  global.fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    const next = queue.shift();
    return typeof next === "function" ? next() : next;
  };
  return bodies;
}

const OK_MESSAGE = {
  id: "msg_1", type: "message", role: "assistant", stop_reason: "end_turn",
  content: [{ type: "text", text: "Done." }],
  usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 2000, cache_creation_input_tokens: 50 },
};

async function collect(gen) {
  const out = [];
  for await (const event of gen) out.push(event);
  return out;
}

test("no temperature/top_p/top_k for current Claude models, even when the loop passes one", async () => {
  for (const model of ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"]) {
    const provider = await makeProvider(model);
    const bodies = captureFetch([jsonResponse(OK_MESSAGE)]);
    await provider.chat([{ role: "user", content: "hi" }], { temperature: 0.2 });
    assert.equal("temperature" in bodies[0], false, model);
    assert.equal("top_p" in bodies[0], false);
    assert.equal("top_k" in bodies[0], false);
  }
  // Older models still take it.
  const older = await makeProvider("claude-haiku-4-5");
  const bodies = captureFetch([jsonResponse(OK_MESSAGE)]);
  await older.chat([{ role: "user", content: "hi" }], { temperature: 0.2 });
  assert.equal(bodies[0].temperature, 0.2);
});

test("the first system message stays the system prompt; later ones are kept, not substituted", async () => {
  const provider = await makeProvider();
  const bodies = captureFetch([jsonResponse(OK_MESSAGE)]);
  await provider.chat([
    { role: "system", content: "You are the Assistant." },
    { role: "system", content: "Summary of earlier turns: the user likes jazz." },
    { role: "user", content: "first" },
    { role: "assistant", content: "ok" },
    { role: "system", content: "Quality note between turns." },
    { role: "user", content: "second" },
    { role: "system", content: "Mid-turn operator note." },
  ], {});
  const body = bodies[0];
  assert.ok(Array.isArray(body.system));
  assert.equal(body.system[0].text, "You are the Assistant.");
  assert.deepEqual(body.system[0].cache_control, { type: "ephemeral" });
  // A summary before any user turn cannot be a mid-conversation message: an extra system block.
  assert.equal(body.system[1].text, "Summary of earlier turns: the user likes jazz.");
  // A note between an assistant and a user turn rides at the start of that user turn.
  const second = body.messages.find((m) => m.role === "user" && m.content.some((p) => p.text === "second"));
  assert.match(second.content[0].text, /<system-note>[\s\S]*Quality note between turns\.[\s\S]*<\/system-note>/u);
  // A note right after a user turn, last in the list, is a real mid-conversation system message.
  assert.deepEqual(body.messages.at(-1), { role: "system", content: "Mid-turn operator note." });
  assert.equal(body.messages[0].role, "user");
});

test("models without mid-conversation system messages get the note in top-level system instead", async () => {
  const provider = await makeProvider("claude-sonnet-5");
  const bodies = captureFetch([jsonResponse(OK_MESSAGE)]);
  await provider.chat([
    { role: "system", content: "You are the Assistant." },
    { role: "user", content: "hi" },
    { role: "system", content: "Late note." },
  ], {});
  assert.equal(bodies[0].messages.some((m) => m.role === "system"), false);
  assert.deepEqual(bodies[0].system.map((b) => b.text), ["You are the Assistant.", "Late note."]);
});

test("prompt caching: breakpoint on the system prefix plus automatic tail caching; cache reads reported", async () => {
  const provider = await makeProvider();
  const bodies = captureFetch([jsonResponse(OK_MESSAGE)]);
  const tools = [{ type: "function", function: { name: "os", description: "run", parameters: { type: "object", properties: {} } } }];
  const reply = await provider.chat([{ role: "system", content: "S" }, { role: "user", content: "hi" }], { tools });
  assert.deepEqual(bodies[0].system[0].cache_control, { type: "ephemeral" });
  assert.deepEqual(bodies[0].cache_control, { type: "ephemeral" });
  assert.equal(bodies[0].tools[0].name, "os");
  assert.equal(reply.usage.cached_tokens, 2000);
  assert.equal(reply.usage.prompt_tokens, 2150);
  assert.equal(reply.usage.cache_creation_input_tokens, 50);
  assert.equal(reply.usage.completion_tokens, 10);
});

test("effort: voice turns low, text turns medium, an explicit level wins; always sent to Haiku 5.5", async () => {
  const provider = await makeProvider();
  const bodies = captureFetch([jsonResponse(OK_MESSAGE), jsonResponse(OK_MESSAGE), jsonResponse(OK_MESSAGE)]);
  await provider.chat([{ role: "user", content: "hi" }], { voice_mode: true });
  await provider.chat([{ role: "user", content: "hi" }], {});
  await provider.chat([{ role: "user", content: "hi" }], { thinking_level: "high", voice_mode: true });
  assert.equal(bodies[0].output_config?.effort, "low");
  assert.equal(bodies[1].output_config?.effort, "medium");
  assert.equal(bodies[2].output_config?.effort, "high");
});

test("a refusal is a clear error, not an empty reply", async () => {
  const provider = await makeProvider();
  captureFetch([jsonResponse({ ...OK_MESSAGE, content: [], stop_reason: "refusal", stop_details: { type: "refusal", category: "cyber", explanation: null } })]);
  await assert.rejects(() => provider.chat([{ role: "user", content: "x" }], {}), (err) => err.code === "MODEL_REFUSAL" && /declined/u.test(err.message) && /cyber/u.test(err.message));

  captureFetch([sseResponse([
    { type: "message_start", message: { usage: { input_tokens: 5, output_tokens: 0 } } },
    { type: "message_delta", delta: { stop_reason: "refusal", stop_details: { type: "refusal", category: "bio" } }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ])]);
  const events = await collect(provider.streamChat([{ role: "user", content: "x" }], {}));
  const error = events.find((e) => e.type === "error");
  assert.ok(error, "refusal surfaced as an error event");
  assert.equal(error.code, "MODEL_REFUSAL");
  assert.equal(events.some((e) => e.type === "done"), false);
});

test("a stream error event is surfaced with a status the failover understands", async () => {
  const provider = await makeProvider();
  captureFetch([sseResponse([
    { type: "message_start", message: { usage: { input_tokens: 5, output_tokens: 0 } } },
    { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
  ])]);
  const events = await collect(provider.streamChat([{ role: "user", content: "x" }], {}));
  const error = events.find((e) => e.type === "error");
  assert.ok(error);
  assert.match(error.error, /overloaded_error/u);
  assert.equal(error.status, 529);
  assert.equal(events.some((e) => e.type === "done"), false);
});

test("a per-minute 429 on a streamed call waits and retries once", async () => {
  const provider = await makeProvider();
  const limited = { ok: false, status: 429, headers: new Headers({ "retry-after": "1" }), body: null, text: async () => JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "slow down" } }) };
  const bodies = captureFetch([limited, sseResponse([
    { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 900 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } },
    { type: "message_stop" },
  ])]);
  const events = await collect(provider.streamChat([{ role: "user", content: "x" }], {}));
  assert.equal(bodies.length, 2);
  assert.equal(events.filter((e) => e.type === "text_delta").map((e) => e.content).join(""), "Hello");
  const done = events.find((e) => e.type === "done");
  assert.equal(done.usage.cached_tokens, 900);
  assert.equal(done.usage.prompt_tokens, 910);
});

test("streamed tool-call deltas carry the tool_use id from content_block_start", async () => {
  const provider = await makeProvider();
  captureFetch([sseResponse([
    { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig" } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_abc", name: "os", input: {} } },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{\"cmd\":" } },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "\"ls\"}" } },
    { type: "content_block_stop", index: 1 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 8 } },
    { type: "message_stop" },
  ])]);
  const events = await collect(provider.streamChat([{ role: "user", content: "x" }], {}));
  const deltas = events.filter((e) => e.type === "tool_call_delta");
  assert.equal(deltas.length, 2);
  assert.ok(deltas.every((d) => d.callId === "toolu_abc"));
  const done = events.find((e) => e.type === "done");
  assert.equal(done.reason, "tool_use");
  assert.deepEqual(done.providerBlocks.anthropic, [{ type: "thinking", thinking: "", signature: "sig" }]);
});

test("failed or refused tool results are marked is_error; good ones are not", async () => {
  const provider = await makeProvider();
  const bodies = captureFetch([jsonResponse(OK_MESSAGE)]);
  await provider.chat([
    { role: "system", content: "S" },
    { role: "user", content: "do three things" },
    { role: "assistant", content: "", tool_calls: [
      { id: "t1", type: "function", function: { name: "os", arguments: "{}" } },
      { id: "t2", type: "function", function: { name: "os", arguments: "{}" } },
      { id: "t3", type: "function", function: { name: "os", arguments: "{}" } },
    ] },
    { role: "tool", tool_call_id: "t1", content: JSON.stringify({ ok: true, result: 1 }) },
    { role: "tool", tool_call_id: "t2", content: JSON.stringify({ ok: false, error: "no such file" }) },
    { role: "tool", tool_call_id: "t3", content: JSON.stringify({ refused: true, reason: "not allowed" }) },
  ], {});
  const results = bodies[0].messages.at(-1).content;
  assert.equal(results.length, 3, "all results in one user message");
  assert.equal(results[0].is_error, undefined);
  assert.equal(results[1].is_error, true);
  assert.equal(results[2].is_error, true);
});

test("catalog: Claude ids are valid API ids (hyphens), the retired 3.7 Sonnet is gone, defaults are Haiku 5.5", () => {
  const claude = MODELS_CONFIG.models.filter((m) => m.provider === "anthropic" && m.type === "chat").map((m) => m.id);
  for (const id of claude) assert.match(id, /^claude-[a-z]+-\d+(?:-\d+)?$/u, id);
  assert.ok(claude.includes("claude-haiku-4-5"));
  assert.ok(claude.includes("claude-sonnet-4-6"));
  assert.ok(claude.includes("claude-opus-4-6"));
  assert.equal(claude.includes("claude-3-7-sonnet"), false);
  assert.equal(MODELS_CONFIG.providerDefaults.anthropic.chat, "claude-haiku-5-5");
  assert.equal(MODELS_CONFIG.providerDefaults.anthropic.avatar, "claude-haiku-5-5");
});

test("at max effort the output cap leaves room to think; other levels and explicit caps keep theirs", async () => {
  const p = await makeProvider("claude-haiku-5-5");
  const bodies = captureFetch([jsonResponse(OK_MESSAGE), jsonResponse(OK_MESSAGE), jsonResponse(OK_MESSAGE)]);
  await p.chat([{ role: "user", content: "hi" }], { thinking_level: "max" });
  await p.chat([{ role: "user", content: "hi" }], { thinking_level: "high" });
  await p.chat([{ role: "user", content: "hi" }], { thinking_level: "max", max_tokens: 2000 });
  assert.equal(bodies[0].output_config.effort, "max");
  assert.equal(bodies[0].max_tokens, 64000);
  assert.equal(bodies[1].max_tokens, 4096);
  assert.equal(bodies[2].max_tokens, 2000);
});
