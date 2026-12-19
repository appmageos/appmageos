// Voice-mode approvals. 2026-08-29: a paused voice turn hung with no surface to answer
// it, so voice turns refused instead. That was replaced: the approval router delivers
// the request to the thread card and a desktop notification, the voice engine says it is
// on screen, and the turn pauses exactly like a typed one (approvals are never spoken).
//
// The command is one no built-in profile rule allows (the Default profile now
// lets read-only commands such as `ls` run without asking).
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
  return fs.mkdtempSync(path.join(os.tmpdir(), "appmage-voicemode-"));
}

// Voice has the one os tool and no shell; a calendar change is its kind of action.
test("A tool call needing approval pauses in voice mode too (the router puts it on screen), not auto-refused", async () => {
  const toolCallResponse = { message: { role: "assistant", content: null, tool_calls: [{ id: "call-1", function: { name: "os", arguments: JSON.stringify({ cmd: "calendar create", args: { title: "Dentist", start: "2026-12-11T10:00:00+05:30" } }) } }] } };
  let callCount = 0;
  const inference = { chat: async () => (callCount++ === 0 ? toolCallResponse : { message: { role: "assistant", content: "done" } }) };
  const events = [];
  const loop = new AgentToolLoop(fakeAppServer(), inference, fakeLog());
  loop.policyByThread.set("t1", { osCfg: "approval" });
  loop._decide = () => ({ decision: "ask", source: "profile" });

  const outcome = await loop.startTurn(
    { threadId: "t1", config: { provider: "openai", model: "x", systemPrompt: "be helpful" }, history: [], homeDir: tmpHome(), onToolActivity: (e) => events.push(e), voiceMode: true },
    "add a dentist appointment",
  );

  assert.equal(outcome.type, "pendingApproval");
  assert.equal(outcome.approval.toolName, "os_rpc_call");
  assert.ok(!events.some((e) => e.outcome === "refused"), "nothing is refused just because the turn is spoken");
});

test("the exact same tool call pauses on pendingApproval outside voice mode", async () => {
  const toolCallResponse = { message: { role: "assistant", content: null, tool_calls: [{ id: "call-1", function: { name: "run_shell_command", arguments: JSON.stringify({ command: "touch notes.txt" }) } }] } };
  let callCount = 0;
  const inference = { chat: async () => (callCount++ === 0 ? toolCallResponse : { message: { role: "assistant", content: "done" } }) };
  const loop = new AgentToolLoop(fakeAppServer(), inference, fakeLog());
  loop.policyByThread.set("t1", { shell: "approval" });

  const outcome = await loop.startTurn(
    { threadId: "t1", config: { provider: "openai", model: "x", systemPrompt: "be helpful" }, history: [], homeDir: tmpHome(), voiceMode: false },
    "run ls",
  );

  assert.equal(outcome.type, "pendingApproval");
});

test("a tool call already allowed by policy (auto) still auto-executes in voice mode -- the guard only affects tools that would otherwise pause", async () => {
  // Voice reads files through os (it does not write them).
  const home = tmpHome();
  fs.writeFileSync(path.join(home, "note.txt"), "hi");
  const toolCallResponse = { message: { role: "assistant", content: null, tool_calls: [{ id: "call-1", function: { name: "os", arguments: JSON.stringify({ cmd: "files read", args: { paths: [path.join(home, "note.txt")] } }) } }] } };
  const finalResponse = { message: { role: "assistant", content: "done" } };
  let callCount = 0;
  const inference = { chat: async () => (callCount++ === 0 ? toolCallResponse : finalResponse) };
  const events = [];
  const loop = new AgentToolLoop(fakeAppServer(), inference, fakeLog());
  loop.policyByThread.set("t1", { fileRead: "auto" });

  const outcome = await loop.startTurn(
    { threadId: "t1", config: { provider: "openai", model: "x", systemPrompt: "be helpful" }, history: [], homeDir: home, onToolActivity: (e) => events.push(e), voiceMode: true },
    "read my note",
  );

  assert.equal(outcome.type, "message");
  assert.equal(events[events.length - 1].outcome, "executed");
  assert.equal(events[events.length - 1].toolName, "read_file");
});

// 2026-12-05: a failing spawn sent a voice turn round and round (86 model calls in 90 s).
test("a voice turn stops after a dozen model calls and says so in one short sentence", async () => {
  const { VOICE_MAX_ITERATIONS } = await import("../src/server/ai/tools/AgentToolLoop.js");
  let calls = 0;
  const inference = { chat: async () => { calls += 1; return { message: { role: "assistant", content: null, tool_calls: [{ id: `c${calls}`, function: { name: "os", arguments: JSON.stringify({ cmd: "no such command" }) } }] } }; } };
  const loop = new AgentToolLoop(fakeAppServer(), inference, fakeLog());
  loop._decide = () => ({ decision: "allow", source: "profile" });
  const outcome = await loop.startTurn(
    { threadId: "t-loop", config: { provider: "openai", model: "x", systemPrompt: "be helpful" }, history: [], homeDir: tmpHome(), voiceMode: true },
    "play the video",
  );
  assert.equal(calls, VOICE_MAX_ITERATIONS);
  assert.equal(outcome.message.iterationLimitReached, true);
  assert.match(outcome.message.content, /^Sorry, I couldn't get that done/);
});
