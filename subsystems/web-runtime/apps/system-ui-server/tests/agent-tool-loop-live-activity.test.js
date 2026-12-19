// Live per-tool-call activity coverage (2026-08-28): `onToolActivity` is what lets the
// chat UI show a tool call actually running (a spinner chip) WHILE it executes, instead
// of only finding out about it once the whole turn is done and toolActivity rides along
// on the final message -- for a slow tool (a shell command, a network call) that could
// be many seconds of the UI looking like nothing is happening at all.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";

function fakeLog() {
  return { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
}

function fakeAppServer() {
  return { getService: async () => null, io: { emit: () => {} } };
}

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "appmage-toolactivity-"));
}

test("an auto-executed (no-approval) tool call reports started then finished with a matching callId", async () => {
  const events = [];
  const toolCallResponse = { message: { role: "assistant", content: null, tool_calls: [{ id: "call-1", function: { name: "avatar_control", arguments: JSON.stringify({ action: "speak", text: "hi" }) } }] } };
  const finalResponse = { message: { role: "assistant", content: "done" } };
  let callCount = 0;
  const inference = { chat: async () => (callCount++ === 0 ? toolCallResponse : finalResponse) };
  const loop = new AgentToolLoop(fakeAppServer(), inference, fakeLog());

  const outcome = await loop.startTurn(
    { threadId: "t1", config: { provider: "openai", model: "x", systemPrompt: "be helpful" }, history: [], homeDir: tmpHome(), onToolActivity: (e) => events.push(e) },
    "make the avatar say hi",
  );

  assert.equal(outcome.type, "message");
  assert.equal(events.length, 2);
  assert.equal(events[0].phase, "started");
  assert.equal(events[0].callId, "call-1");
  assert.equal(events[0].toolName, "avatar_control");
  assert.equal(events[1].phase, "finished");
  assert.equal(events[1].callId, "call-1");
  assert.equal(events[1].outcome, "executed");
});

test("a hard-exclusion-refused tool call reports only a finished/refused event -- no started (it never ran)", async () => {
  const events = [];
  const toolCallResponse = { message: { role: "assistant", content: null, tool_calls: [{ id: "call-1", function: { name: "run_shell_command", arguments: JSON.stringify({ command: "rm -rf /" }) } }] } };
  const finalResponse = { message: { role: "assistant", content: "done" } };
  let callCount = 0;
  const inference = { chat: async () => (callCount++ === 0 ? toolCallResponse : finalResponse) };
  const loop = new AgentToolLoop(fakeAppServer(), inference, fakeLog());

  await loop.startTurn(
    { threadId: "t1", config: { provider: "openai", model: "x", systemPrompt: "be helpful" }, history: [], homeDir: tmpHome(), onToolActivity: (e) => events.push(e) },
    "delete everything",
  );

  assert.equal(events.length, 1);
  assert.equal(events[0].phase, "finished");
  assert.equal(events[0].outcome, "refused");
});

test("resumeApproval reports started/finished for an approved call, and finished/denied for a denied one", async () => {
  const events = [];
  const toolCallResponse = { message: { role: "assistant", content: null, tool_calls: [{ id: "call-1", function: { name: "write_file", arguments: JSON.stringify({ path: "note.txt", content: "hi" }) } }] } };
  const finalResponse = { message: { role: "assistant", content: "done" } };
  let callCount = 0;
  const inference = { chat: async () => (callCount++ === 0 ? toolCallResponse : finalResponse) };
  const home = tmpHome();
  const loop = new AgentToolLoop(fakeAppServer(), inference, fakeLog());
  loop.policyByThread.set("t1", { fileWrite: "approval" });

  const paused = await loop.startTurn(
    { threadId: "t1", config: { provider: "openai", model: "x", systemPrompt: "be helpful" }, history: [], homeDir: home },
    "write a note",
  );
  assert.equal(paused.type, "pendingApproval");

  const resumed = await loop.resumeApproval(paused.approval.id, true, (e) => events.push(e));
  assert.equal(resumed.type, "message");
  assert.equal(events.length, 2);
  assert.equal(events[0].phase, "started");
  assert.equal(events[1].phase, "finished");
  assert.equal(events[1].outcome, "executed");
  assert.equal(fs.readFileSync(path.join(home, "note.txt"), "utf8"), "hi");
});

test("resumeApproval on a denied call reports a finished/denied event with no started event", async () => {
  const events = [];
  const toolCallResponse = { message: { role: "assistant", content: null, tool_calls: [{ id: "call-1", function: { name: "write_file", arguments: JSON.stringify({ path: "note.txt", content: "hi" }) } }] } };
  const finalResponse = { message: { role: "assistant", content: "acknowledged the denial" } };
  let callCount = 0;
  const inference = { chat: async () => (callCount++ === 0 ? toolCallResponse : finalResponse) };
  const loop = new AgentToolLoop(fakeAppServer(), inference, fakeLog());
  loop.policyByThread.set("t1", { fileWrite: "approval" });

  const paused = await loop.startTurn(
    { threadId: "t1", config: { provider: "openai", model: "x", systemPrompt: "be helpful" }, history: [], homeDir: tmpHome() },
    "write a note",
  );

  await loop.resumeApproval(paused.approval.id, false, (e) => events.push(e));
  assert.equal(events.length, 1);
  assert.equal(events[0].phase, "finished");
  assert.equal(events[0].outcome, "denied");
});

test("findPendingApprovalByThread rediscovers an outstanding approval by threadId, and returns null once resolved", async () => {
  const toolCallResponse = { message: { role: "assistant", content: null, tool_calls: [{ id: "call-1", function: { name: "write_file", arguments: JSON.stringify({ path: "note.txt", content: "hi" }) } }] } };
  const finalResponse = { message: { role: "assistant", content: "done" } };
  let callCount = 0;
  const inference = { chat: async () => (callCount++ === 0 ? toolCallResponse : finalResponse) };
  const home = tmpHome();
  const loop = new AgentToolLoop(fakeAppServer(), inference, fakeLog());
  loop.policyByThread.set("t1", { fileWrite: "approval" });

  assert.equal(loop.findPendingApprovalByThread("t1"), null);

  const paused = await loop.startTurn(
    { threadId: "t1", config: { provider: "openai", model: "x", systemPrompt: "be helpful" }, history: [], homeDir: home },
    "write a note",
  );
  assert.equal(paused.type, "pendingApproval");

  const found = loop.findPendingApprovalByThread("t1");
  assert.equal(found.id, paused.approval.id);
  assert.equal(found.toolName, "write_file");
  assert.equal(loop.findPendingApprovalByThread("some-other-thread"), null);

  await loop.resumeApproval(paused.approval.id, true);
  assert.equal(loop.findPendingApprovalByThread("t1"), null);
});
