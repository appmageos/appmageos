// Compaction sized by the active model's real context window, measured with the
// provider's own usage numbers; summaries that keep decisions, approvals/denials, verified
// outcomes and open tasks; chunked summaries for long tool runs; a manual Compact.
// On the old code every cloud model compacted at a fixed 24k estimate, tool calls and
// results never reached the summarizer, and there was no manual Compact.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { SqliteThreadStore } from "../src/server/ai/memory/SqliteThreadStore.js";
import { HistoryCompactor, SUMMARY_INSTRUCTIONS } from "../src/server/ai/memory/HistoryCompactor.js";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";

const quiet = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const tmpUserDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "ctx-compaction-"));

/** Records every summarization request; replies with `reply(n)` for the n-th call. */
function recordingInference(reply = (n) => `summary ${n}`) {
  const calls = [];
  return { calls, chat: async (provider, model, messages) => { calls.push(messages); return { message: { content: reply(calls.length) } }; } };
}

/** A long tool-heavy thread: each step is a call, its result, and the tool activity record. */
function toolHeavyThread(steps, resultChars = 400) {
  const messages = [{ role: "user", content: "audit the disk usage of my projects" }];
  for (let i = 0; i < steps; i++) {
    messages.push({ role: "assistant", content: null, tool_calls: [{ id: `c${i}`, type: "function", function: { name: "run_shell_command", arguments: JSON.stringify({ command: `du -sh ~/Projects/p${i}` }) } }] });
    messages.push({ role: "tool", tool_call_id: `c${i}`, name: "run_shell_command", content: `${100 + i}M\t/home/k/Projects/p${i}\n${"x".repeat(resultChars)}` });
  }
  messages.push({ role: "assistant", content: "Done. p7 is the largest.", toolActivity: [
    { toolName: "write_file", outcome: "denied", description: "Write ~/report.txt" },
    { toolName: "run_shell_command", outcome: "success", description: "du -sh ~/Projects/p7", resultSummary: "107M /home/k/Projects/p7" },
  ] });
  return messages;
}

async function service(threads = new Map()) {
  const { default: AIAgentService } = await import("../src/server/services/AIAgentService.js");
  const svc = new AIAgentService({ getService: async () => null, io: { emit: () => {} } }, {});
  svc.log = quiet;
  return svc;
}

test("the budget is the active model's real context window, not a fixed 24k", async () => {
  const svc = await service();
  assert.equal(await svc._contextWindowFor({ provider: "anthropic", model: "claude-opus-5-5" }), 1000000);
  assert.equal(svc._compactionBudget(1000000), 200000, "TASK-625: min(200k, window - 25%)");
  // A local engine runs with what its hardware tier allows.
  svc.localOrchestrator = { hardwareProfiler: { getProfile: async () => ({ budget: { maxNCtx: 16384 } }) } };
  assert.equal(await svc._contextWindowFor({ provider: "local-ai-engine", model: "qwen3-8b" }), 16384);
  // A model nobody knows still gets the conservative floor.
  assert.equal(await svc._contextWindowFor({ provider: "mystery", model: "m" }), null);
  assert.equal(svc._compactionBudget(null), 24000);
});

test("the provider-reported context size decides, when known", () => {
  const compactor = new HistoryCompactor({ inference: recordingInference() });
  const rows = [{ seq: 0, message: { role: "user", content: "short" } }];
  assert.equal(compactor.shouldCompact(rows, 1000), false, "the estimate is tiny");
  assert.equal(compactor.shouldCompact(rows, 1000, 5000), true, "the provider said the real prompt is 5000 tokens");
  assert.deepEqual(compactor.contextTokens(rows, { measuredTokens: 5000 }), { tokens: 5000, estimated: false });
});

test("the estimate counts tool calls and results, not just message text", () => {
  const compactor = new HistoryCompactor({ inference: recordingInference() });
  const rows = toolHeavyThread(20).map((message, seq) => ({ seq, message }));
  const { tokens, estimated } = compactor.contextTokens(rows);
  assert.equal(estimated, true);
  assert.ok(tokens > 20 * 100, `tool results are counted (${tokens})`);
});

test("summaries see tool calls, results and denials, and are told to keep them", async () => {
  const store = new SqliteThreadStore(tmpUserDir());
  await store.append("t1", toolHeavyThread(15));
  const inference = recordingInference();
  const compactor = new HistoryCompactor({ inference, keepRecent: 4 });
  const result = await compactor.maybeCompact(store, "t1", { provider: "openai", model: "x" }, { budgetTokens: 100 });
  assert.equal(result.compacted, true);
  const [system, transcript] = inference.calls[0];
  assert.equal(system.content, SUMMARY_INSTRUCTIONS);
  assert.match(system.content, /Approvals and denials/u);
  assert.match(system.content, /Verified outcomes/u);
  assert.match(system.content, /Open tasks/u);
  assert.match(transcript.content, /called run_shell_command\(.*du -sh ~\/Projects\/p0/u);
  assert.match(transcript.content, /tool result \(run_shell_command\): 100M/u);
  await store.close();
});

test("a denial in the summarized part reaches the summarizer", async () => {
  const store = new SqliteThreadStore(tmpUserDir());
  await store.append("t1", [...toolHeavyThread(3), ...Array.from({ length: 10 }, (_, i) => ({ role: "user", content: `later ${i}` }))]);
  const inference = recordingInference();
  await new HistoryCompactor({ inference, keepRecent: 4 }).maybeCompact(store, "t1", { provider: "openai", model: "x" }, { budgetTokens: 10 });
  assert.match(inference.calls[0][1].content, /tool write_file \[DENIED by the user\] Write ~\/report\.txt/u);
  assert.match(inference.calls[0][1].content, /-> 107M \/home\/k\/Projects\/p7/u);
  await store.close();
});

test("a long tool run is summarized in chunks, then merged into one summary", async () => {
  const store = new SqliteThreadStore(tmpUserDir());
  await store.append("t1", toolHeavyThread(60, 1500));
  const inference = recordingInference((n) => `part summary ${n}`);
  const compactor = new HistoryCompactor({ inference, keepRecent: 4, chunkChars: 20000 });
  const result = await compactor.maybeCompact(store, "t1", { provider: "openai", model: "x" }, { budgetTokens: 100 });
  assert.ok(result.chunks > 1, `split into ${result.chunks} chunks`);
  assert.equal(inference.calls.length, result.chunks + 1, "one call per chunk plus the merge");
  assert.match(inference.calls.at(-1)[1].content, /\[Part 1 of \d+\]\npart summary 1/u);
  const context = await store.loadAgentContext("t1");
  assert.equal(context[0].content, `[Earlier conversation summary]\npart summary ${result.chunks + 1}`);
  // The kept tail starts with a whole tool exchange, never an orphaned result.
  assert.notEqual(context[1].role, "tool");
  await store.close();
});

test("manual Compact runs under the budget, keeps the last few messages, and leaves a marker", async () => {
  const store = new SqliteThreadStore(tmpUserDir());
  await store.append("t1", Array.from({ length: 12 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `m${i}` })));
  const compactor = new HistoryCompactor({ inference: recordingInference() });
  assert.equal((await compactor.maybeCompact(store, "t1", { provider: "openai", model: "x" })).compacted, false, "under the automatic trigger");
  const result = await compactor.maybeCompact(store, "t1", { provider: "openai", model: "x" }, { force: true });
  assert.deepEqual([result.compacted, result.summarizedCount, result.keptCount, result.manual], [true, 6, 6, true]);
  const full = await store.load("t1");
  assert.deepEqual(full.at(-1), { ...full.at(-1), role: "compaction", manual: true, summarizedCount: 6 });
  const thread = await store.getThread("t1");
  assert.ok(thread.compactedAt > 0);
  assert.equal(thread.contextTokens, null, "the measured size is stale after compaction");
  await store.close();
});

test("between turns the estimate keeps the system prompt and tools the provider counted last time", async () => {
  const store = new SqliteThreadStore(tmpUserDir());
  await store.append("t1", Array.from({ length: 12 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `message ${i}` })));
  await store.setContextTokens("t1", 4800, { overheadTokens: 4700 });
  const compactor = new HistoryCompactor({ inference: recordingInference() });
  await compactor.maybeCompact(store, "t1", { provider: "openai", model: "x" }, { force: true });
  const thread = await store.getThread("t1");
  const { summaryMessage, recent } = await store._loadAgentContextRows("t1");
  const { tokens, estimated } = compactor.contextTokens(recent, { summaryMessage, measuredTokens: thread.contextTokens, overheadTokens: thread.contextOverheadTokens });
  assert.equal(estimated, true);
  assert.ok(tokens > 4700 && tokens < 4800, `about the real size, not just the message text (${tokens})`);
  await store.close();
});

test("the provider's usage is summed over a turn's model calls; the last call is the context size", async () => {
  const replies = [
    { message: { role: "assistant", content: null, tool_calls: [{ id: "c1", function: { name: "t", arguments: "{}" } }] }, usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 } },
    { message: { role: "assistant", content: "done" }, usage: { prompt_tokens: 1200, completion_tokens: 30, total_tokens: 1230 } },
  ];
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit: () => {} } }, { chat: async () => replies.shift() }, quiet);
  loop._platformBootstrap = async () => "";
  loop._decide = () => ({ decision: "allow", source: "test" });
  loop.toolRegistry = {
    settle: (_tool, args) => args,
    getToolDefinitions: () => [], describeAction: () => "t", formatInput: () => "", formatOutput: () => "",
    auditArgs: () => ({}), checkExclusion: () => ({ excluded: false }), execute: async () => ({ ok: true }),
  };
  const outcome = await loop.startTurn({ threadId: "t1", config: { provider: "p", model: "m", systemPrompt: "" }, history: [], homeDir: "/tmp" }, "go");
  assert.equal(outcome.message.content, "done");
  assert.deepEqual(outcome.usage, { prompt_tokens: 2200, completion_tokens: 80, total_tokens: 2280, cached_tokens: 0, context_tokens: 1230, calls: 2, fullContext: true });
});

test("the context meter reads the measured size, the window and the compaction point", async () => {
  const store = new SqliteThreadStore(tmpUserDir());
  await store.append("t1", [{ role: "user", content: "hello" }]);
  await store.setContextTokens("t1", 42000);
  const svc = await service();
  svc._storeForCurrentUser = () => store;
  svc.getAgentConfig = async () => ({ provider: "anthropic", model: "claude-opus-5-5" });
  svc.historyCompactor = new HistoryCompactor({ inference: recordingInference() });
  const usage = await svc.getContextUsage("t1");
  assert.deepEqual(
    { used: usage.usedTokens, estimated: usage.estimated, window: usage.contextWindow, at: usage.compactAtTokens, compacted: usage.compacted },
    { used: 42000, estimated: false, window: 1000000, at: 200000, compacted: false },
  );
  await store.close();
});

test("manual Compact is refused while a reply is running", async () => {
  const svc = await service();
  svc.getActiveTurnStatus = async () => ({ status: "generating" });
  await assert.rejects(svc.compactThread("t1"), { code: "THREAD_BUSY" });
});

// A long voice thread (228 messages, ~500 KB) showed "3.8k / 1M". A voice call
// sends only the call and a memory block, and its small usage overwrote the thread's measured
// size; the meter text also showed the model's whole window, not where compaction happens.
function longRows(n = 200, chars = 800) {
  return Array.from({ length: n }, (_, seq) => ({ seq, message: { role: seq % 2 ? "assistant" : "user", content: `${seq} ${"w".repeat(chars)}` } }));
}

test("a short measurement after a long history never lowers the context size", () => {
  const compactor = new HistoryCompactor({ inference: recordingInference() });
  const rows = longRows();
  const messages = compactor.messageTokens(rows);
  const { tokens, estimated } = compactor.contextTokens(rows, { measuredTokens: 5300, measuredThroughSeq: 199 });
  assert.ok(tokens >= messages, `the conversation's own text is ${messages} tokens; shown ${tokens}`);
  assert.equal(estimated, true);
});

test("messages after the measurement are estimated on top of it", () => {
  const compactor = new HistoryCompactor({ inference: recordingInference() });
  const rows = longRows(40, 200);
  const measured = compactor.messageTokens(rows.slice(0, 30)) + 3000;
  const { tokens, estimated } = compactor.contextTokens(rows, { measuredTokens: measured, measuredThroughSeq: 29 });
  assert.ok(tokens > measured, `the 10 later messages count (${tokens} > ${measured})`);
  assert.equal(estimated, true);
  assert.deepEqual(compactor.contextTokens(rows.slice(0, 30), { measuredTokens: measured, measuredThroughSeq: 29 }), { tokens: measured, estimated: false });
});

test("only a turn that sent the whole conversation measures it; a voice-call turn does not", async () => {
  const reply = () => ({ message: { role: "assistant", content: "ok" }, usage: { prompt_tokens: 3700, completion_tokens: 100, total_tokens: 3800 } });
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit: () => {} } }, { chat: async () => reply() }, quiet);
  loop._platformBootstrap = async () => "";
  loop.toolRegistry = { getToolDefinitions: () => [], describeAction: () => "", formatInput: () => "", formatOutput: () => "", auditArgs: () => ({}), checkExclusion: () => ({ excluded: false }), execute: async () => ({}) };
  const voice = await loop.startTurn({ threadId: "v", config: { provider: "p", model: "m", systemPrompt: "" }, history: [], homeDir: "/tmp", voiceMode: true, fullContext: false }, "hi");
  assert.equal(voice.usage.fullContext, false);
  const text = await loop.startTurn({ threadId: "t", config: { provider: "p", model: "m", systemPrompt: "" }, history: [], homeDir: "/tmp" }, "hi");
  assert.equal(text.usage.fullContext, true);

  const store = new SqliteThreadStore(tmpUserDir());
  await store.append("v", longRows(60, 800).map((r) => r.message));
  await store.setContextTokens("v", 60000, { overheadTokens: 4000, throughSeq: 59 });
  const svc = await service();
  svc.historyCompactor = new HistoryCompactor({ inference: recordingInference() });
  svc._compactAfterTurn = () => {};
  svc._broadcastTurnOutcome = () => {};
  await svc._handleLoopOutcome("v", store, { type: "message", message: { role: "assistant", content: "ok" }, usage: { ...voice.usage, context_tokens: 3800 } }, { provider: "p", model: "m", crossConversationMemory: false }, { isVoiceMode: true });
  const thread = await store.getThread("v");
  assert.deepEqual([thread.contextTokens, thread.contextTokensSeq], [60000, 59], "the voice turn left the full measurement");
  await svc._handleLoopOutcome("v", store, { type: "message", message: { role: "assistant", content: "ok" }, usage: { ...text.usage, context_tokens: 64000 } }, { provider: "p", model: "m", crossConversationMemory: false });
  const after = await store.getThread("v");
  assert.deepEqual([after.contextTokens, after.contextTokensSeq], [64000, 61], "a full-context turn measures, through its last message");
  await store.close();
});

test("the compaction trigger uses the same corrected size", async () => {
  const store = new SqliteThreadStore(tmpUserDir());
  await store.append("v", longRows(200, 4000).map((r) => r.message));
  await store.setContextTokens("v", 5300, { overheadTokens: 0 });
  const compactor = new HistoryCompactor({ inference: recordingInference() });
  // The old turn handler passed the last call's usage straight to the trigger.
  const passed = await compactor.maybeCompact(store, "v", { provider: "p", model: "m" }, { budgetTokens: 150000, measuredTokens: 5300 });
  assert.equal(passed.compacted, true, "about 200k tokens of messages compact at 150k, despite a 5.3k measurement");
  await store.close();
  const stored = new SqliteThreadStore(tmpUserDir());
  await stored.append("v", longRows(200, 4000).map((r) => r.message));
  await stored.setContextTokens("v", 5300, { overheadTokens: 0 });
  const fromStore = await compactor.maybeCompact(stored, "v", { provider: "p", model: "m" }, { budgetTokens: 150000 });
  assert.equal(fromStore.compacted, true, "the stored measurement is corrected the same way");
  await stored.close();
});
