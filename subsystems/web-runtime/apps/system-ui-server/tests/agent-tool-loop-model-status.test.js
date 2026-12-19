// First-time-trigger UX fix: LocalAiOrchestrator.ensureRunner() already computed real
// download/load-model progress (onStatus), but nothing above LocalAIProvider ever supplied one --
// a fresh machine's first message (or a message needing a bigger model than what's resident)
// sat behind a generic pending indicator for however long a real, multi-hundred-MB model
// download took, with zero explanation. This threads `ctx.onModelStatus` through to
// `inference.chat()`/`streamChat()`'s `options.onStatus`, exactly like `onTextDelta`/
// `onToolActivity` are already threaded.
import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";

function fakeLog() {
  return { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
}

function fakeAppServer() {
  return { getService: async () => null, io: { emit: () => {} } };
}

test("non-streaming chat() call receives onModelStatus as options.onStatus", async () => {
  const capturedOptions = [];
  const inference = {
    chat: async (provider, model, messages, options) => {
      capturedOptions.push(options);
      options.onStatus?.({ phase: "downloading", percent: 42, kind: "llm" });
      return { message: { role: "assistant", content: "hi" } };
    },
  };
  const loop = new AgentToolLoop(fakeAppServer(), inference, fakeLog());
  const statuses = [];
  const outcome = await loop.startTurn(
    { threadId: "t1", config: { provider: "gemini", model: "x", systemPrompt: "be helpful" }, history: [], homeDir: "/home/x", onModelStatus: (s) => statuses.push(s) },
    "hi",
  );
  assert.equal(outcome.type, "message");
  assert.equal(typeof capturedOptions[0].onStatus, "function");
  assert.deepEqual(statuses, [{ phase: "downloading", percent: 42, kind: "llm" }]);
});

test("streaming (streamChat) call also receives onModelStatus as options.onStatus", async () => {
  async function* fakeStream(options) {
    options.onStatus?.({ phase: "loading_model", percent: null, kind: "llm" });
    yield { type: "text_delta", content: "hi" };
    yield { type: "done", reason: "stop" };
  }
  const inference = {
    streamChat: (provider, model, messages, options) => fakeStream(options),
    chat: async () => { throw new Error("should not be called"); },
  };
  const loop = new AgentToolLoop(fakeAppServer(), inference, fakeLog());
  const statuses = [];
  const outcome = await loop.startTurn(
    { threadId: "t1", config: { provider: "gemini", model: "x", systemPrompt: "be helpful" }, history: [], homeDir: "/home/x", onTextDelta: () => {}, onModelStatus: (s) => statuses.push(s) },
    "hi",
  );
  assert.equal(outcome.type, "message");
  assert.deepEqual(statuses, [{ phase: "loading_model", percent: null, kind: "llm" }]);
});

test("no onModelStatus given (e.g. a CLI/skill caller that doesn't pass one) never throws", async () => {
  const inference = {
    chat: async (provider, model, messages, options) => {
      // A real provider without a download in progress never calls onStatus at all --
      // simulate that (not calling it), proving the loop doesn't require it to exist.
      assert.equal(typeof options.onStatus, "undefined");
      return { message: { role: "assistant", content: "hi" } };
    },
  };
  const loop = new AgentToolLoop(fakeAppServer(), inference, fakeLog());
  const outcome = await loop.startTurn(
    { threadId: "t1", config: { provider: "gemini", model: "x", systemPrompt: "be helpful" }, history: [], homeDir: "/home/x" },
    "hi",
  );
  assert.equal(outcome.type, "message");
});
