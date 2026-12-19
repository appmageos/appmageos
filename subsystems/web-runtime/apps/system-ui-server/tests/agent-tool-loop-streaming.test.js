// Regression coverage for a real, live-confirmed issue (2026-08-27): this dev
// environment's networking intermittently drops a long-lived streamed HTTP connection
// ("socket connection closed unexpectedly") in a way an ordinary short-lived request
// doesn't hit -- confirmed live by the identical request succeeding immediately after
// over the plain (non-streaming) path. Streaming a turn must never let that one-off
// failure lose the whole turn (reported live as it appearing to hang).
import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";

function fakeLog() {
  return { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
}

function fakeAppServer() {
  return { getService: async () => null, io: { emit: () => {} } };
}

test("startTurn with onTextDelta streams text chunks live and returns the assembled message", async () => {
  async function* fakeStream() {
    yield { type: "text_delta", content: "Hello" };
    yield { type: "text_delta", content: " world" };
    yield { type: "done", reason: "stop" };
  }
  const inference = { streamChat: () => fakeStream(), chat: async () => { throw new Error("should not be called"); } };
  const loop = new AgentToolLoop(fakeAppServer(), inference, fakeLog());
  const chunks = [];
  const outcome = await loop.startTurn(
    { threadId: "t1", config: { provider: "gemini", model: "x", systemPrompt: "be helpful" }, history: [], homeDir: "/home/x", onTextDelta: (d) => chunks.push(d) },
    "hi",
  );
  assert.equal(outcome.type, "message");
  assert.equal(outcome.message.content, "Hello world");
  assert.deepEqual(chunks, ["Hello", " world"]);
});

test("a streaming turn that throws mid-stream falls back to one non-streaming retry instead of failing the whole turn", async () => {
  async function* failingStream() {
    yield { type: "text_delta", content: "partial" };
    throw new Error("socket connection closed unexpectedly");
  }
  let chatCalled = false;
  const inference = {
    streamChat: () => failingStream(),
    chat: async () => { chatCalled = true; return { message: { role: "assistant", content: "recovered via fallback" } }; },
  };
  const loop = new AgentToolLoop(fakeAppServer(), inference, fakeLog());
  const outcome = await loop.startTurn(
    { threadId: "t1", config: { provider: "gemini", model: "x", systemPrompt: "be helpful" }, history: [], homeDir: "/home/x", onTextDelta: () => {} },
    "hi",
  );
  assert.equal(chatCalled, true);
  assert.equal(outcome.type, "message");
  assert.equal(outcome.message.content, "recovered via fallback");
});

test("an aborted signal during streaming is NOT treated as a network failure -- no fallback retry, returns a clean stopped outcome", async () => {
  const controller = new AbortController();
  async function* abortedStream() {
    yield { type: "text_delta", content: "partial" };
    controller.abort();
    // A second yield so the consuming for-await loop actually re-enters and hits the
    // abort check -- a real aborted fetch stream ends/throws rather than just
    // stopping silently, so this mirrors that (the exact event type here doesn't
    // matter; the abort check runs before it's inspected).
    yield { type: "text_delta", content: " more (should not be reached)" };
  }
  let chatCalled = false;
  const inference = {
    streamChat: () => abortedStream(),
    chat: async () => { chatCalled = true; return { message: { role: "assistant", content: "should not reach here" } }; },
  };
  const loop = new AgentToolLoop(fakeAppServer(), inference, fakeLog());
  const outcome = await loop.startTurn(
    { threadId: "t1", config: { provider: "gemini", model: "x", systemPrompt: "be helpful" }, history: [], homeDir: "/home/x", onTextDelta: () => {}, signal: controller.signal },
    "hi",
  );
  assert.equal(chatCalled, false); // no non-streaming fallback for a user-initiated stop
  assert.equal(outcome.type, "stopped");
  assert.equal(outcome.message.stopped, true);
  assert.equal(outcome.message.content, "partial");
});

test("startTurn without onTextDelta never touches streamChat at all (non-streaming callers unaffected)", async () => {
  let streamCalled = false;
  const inference = {
    streamChat: () => { streamCalled = true; },
    chat: async () => ({ message: { role: "assistant", content: "plain reply" } }),
  };
  const loop = new AgentToolLoop(fakeAppServer(), inference, fakeLog());
  const outcome = await loop.startTurn(
    { threadId: "t1", config: { provider: "gemini", model: "x", systemPrompt: "be helpful" }, history: [] },
    "hi",
  );
  assert.equal(streamCalled, false);
  assert.equal(outcome.message.content, "plain reply");
});
