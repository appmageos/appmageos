// Retry and Regenerate answer the same question again, in its place: the conversation holds it once, an answer that was
// there is not lost when the new attempt fails, and nothing the earlier attempt did is done twice without knowing.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import AIAgentService from "../src/server/services/AIAgentService.js";
import { TurnProgress } from "../src/server/ai/runs/TurnProgress.js";
import { SqliteThreadStore } from "../src/server/ai/memory/SqliteThreadStore.js";

const ID = "question-0001", NEXT = "question-0002";

function assistant({ replies }) {
  const store = new SqliteThreadStore(fs.mkdtempSync(path.join(os.tmpdir(), "appmage-ask-again-")));
  const svc = new AIAgentService({ getService: async () => null, io: { emit() {} } }, {});
  const seen = [], guarded = [];
  Object.assign(svc, {
    log: { info() {}, warn() {}, error() {}, debug() {} }, triggerRunner: {}, turnProgress: new TurnProgress(), identity: { requireCurrentUser: () => ({ home: "/tmp/fake-home" }) },
    _storeForCurrentUser: () => store, _autoTitleIfNeeded: async () => {}, _activeControllers: new Map(), resolvePermissionPolicy: () => ({ shell: "approval" }),
    historyCompactor: { maybeCompact: async () => {} }, getAgentConfig: async () => ({ enabled: true, systemPrompt: "Base", provider: "openai", model: "gpt-x", contextRetrieval: "off" }),
    toolLoop: {
      findPendingApprovalByThread: () => null, isThreadRunning: () => false, pendingApprovals: new Map(),
      guardRepeats: (_thread, done) => guarded.push(done),
      startTurn: async (input, text) => {
        seen.push({ text, history: input.history.map((m) => m.content) });
        const next = replies.shift();
        if (next?.steps) { for (const step of next.steps) input.onToolActivity(step); throw next.error; }
        if (next instanceof Error) throw next;
        return typeof next === "function" ? next(store) : { type: "message", message: { role: "assistant", ...next } };
      },
    },
  });
  const shown = async () => (await svc.getHistoryPage("t1")).messages.map((m) => `${m.role}: ${m.error ? "(failed)" : m.content}`);
  return { svc, store, seen, shown, guarded };
}

const failure = () => Object.assign(new Error("ECONNRESET"), { code: "ECONNRESET" });

test("Retry after a failure keeps the question once, with its answer", async () => {
  const { svc, seen, shown } = assistant({ replies: [failure(), { content: "It is Paris." }] });
  await svc.converse("t1", "What is the capital of France?", { messageId: ID });
  assert.deepEqual(await shown(), ["user: What is the capital of France?", "assistant: (failed)"]);
  const reply = await svc.converse("t1", "What is the capital of France?", { retry: { messageId: ID } });
  assert.equal(reply.message.content, "It is Paris.");
  assert.deepEqual(await shown(), ["user: What is the capital of France?", "assistant: It is Paris."]);
  assert.deepEqual(seen[1].history, [], "the model is not shown the failed attempt");
});

test("Regenerate replaces the answer; when it fails the earlier answer is still there", async () => {
  const { svc, store, shown } = assistant({ replies: [{ content: "First." }, { content: "Second." }, failure()] });
  await svc.converse("t1", "Tell me something", { messageId: ID });
  await svc.converse("t1", "Tell me something", { retry: { messageId: ID, regenerate: true } });
  assert.deepEqual(await shown(), ["user: Tell me something", "assistant: Second."]);
  const kept = await store.lastRows("t1");
  const reply = await svc.converse("t1", "Tell me something", { retry: { messageId: ID, regenerate: true } });
  assert.deepEqual([reply.type, reply.reason, reply.message.error], ["notReplaced", "failed", true]);
  assert.deepEqual(await store.lastRows("t1"), kept);
  assert.equal((await store.searchMessages("Second")).length, 1, "and search finds it once");
  assert.equal((await store.searchMessages("First")).length, 0);
});

test("a message found by its place in the history is retried the same way (one stored before messages had ids)", async () => {
  const { svc, store, shown } = assistant({ replies: [{ content: "Better." }] });
  await store.append("t1", [{ role: "user", content: "Old question" }, { role: "assistant", content: "Bad answer" }]);
  await svc.converse("t1", "Old question", { retry: { seq: 0, regenerate: true } });
  assert.deepEqual(await shown(), ["user: Old question", "assistant: Better."]);
});

test("a question that never arrived is asked now; one that was answered after all is not asked again", async () => {
  const { svc, seen, shown } = assistant({ replies: [{ content: "Here." }] });
  await svc.converse("t1", "Are you there?", { retry: { messageId: ID } });
  assert.deepEqual(await shown(), ["user: Are you there?", "assistant: Here."]);
  const reply = await svc.converse("t1", "Are you there?", { retry: { messageId: ID } });
  assert.equal(reply.message.content, "Here.");
  assert.equal(seen.length, 1);
});

test("when the conversation went on, nothing is taken out and nothing runs", async () => {
  const { svc, seen, shown } = assistant({ replies: [{ content: "One." }, { content: "Two." }] });
  await svc.converse("t1", "First question", { messageId: ID });
  await svc.converse("t1", "Second question", { messageId: NEXT });
  assert.deepEqual(await svc.converse("t1", "First question", { retry: { messageId: ID, regenerate: true } }), { type: "notReplaced", reason: "moved" });
  assert.equal((await shown()).length, 4);
  assert.equal(seen.length, 2);
});

test("a question still being worked on, or waiting for an approval, is left alone", async () => {
  const { svc, seen } = assistant({ replies: [] });
  svc.toolLoop.isThreadRunning = () => true;
  assert.deepEqual(await svc.converse("t1", "Working?", { retry: { messageId: ID } }), { type: "running" });
  svc.toolLoop.findPendingApprovalByThread = () => ({ id: "a1" });
  assert.deepEqual(await svc.converse("t1", "Working?", { retry: { messageId: ID } }), { type: "pendingApproval", approval: { id: "a1" } });
  assert.equal(seen.length, 0);
});

test("what the person added while it worked is asked again too, and the model hears what was already done", async () => {
  const { svc, store, seen, shown } = assistant({ replies: [
    async (s) => { await s.append("t1", [{ role: "user", content: "and in blue", steered: true }]);
      return { type: "message", message: { role: "assistant", content: "Stopped half way", error: true, toolActivity: [{ callId: "c1", toolName: "write_file", description: "Write poster.png", outcome: "executed" }] } }; },
    failure(), { content: "Done." }] });
  await svc.converse("t1", "Make a poster", { messageId: ID });
  await svc.converse("t1", "Make a poster", { retry: { messageId: ID } });
  await svc.converse("t1", "Make a poster", { retry: { messageId: ID } });
  assert.deepEqual(await shown(), ["user: Make a poster\n\nand in blue", "assistant: Done."]);
  for (const turn of seen.slice(1)) {
    assert.equal(turn.text, "Make a poster\n\nand in blue");
    assert.equal(turn.history.length, 1);
    assert.match(turn.history[0], /do not repeat[\s\S]*Write poster\.png \(executed\)/);
  }
  const note = (await store.lastRows("t1"))[0].message;
  assert.equal(note.source, "earlier-attempt", "its words never count as the person's");
});

test("a full disk while the old attempt is taken out loses nothing", async () => {
  const { svc, store, seen, shown } = assistant({ replies: [{ content: "Kept." }] });
  await svc.converse("t1", "Keep this", { messageId: ID });
  const batch = store.sqlite.batch;
  store.sqlite.batch = async function (ops) { return batch.call(this, [...ops, { type: "run", sql: "INSERT INTO no_room VALUES (1)", params: [] }]); };
  await assert.rejects(svc.converse("t1", "Keep this", { retry: { messageId: ID, regenerate: true } }));
  store.sqlite.batch = batch;
  assert.deepEqual(await shown(), ["user: Keep this", "assistant: Kept."]);
  assert.equal(seen.length, 1);
});

const step = (callId, args, phase = "finished") => ({ phase, callId, toolName: "write_file", args, description: `Write ${args.path}`, ...(phase === "finished" ? { outcome: "executed" } : {}) });
const brokenOff = () => ({ steps: [step("c1", { path: "a.txt" }), step("c2", { path: "b.txt" }, "started")], error: failure() });
const print = async (args) => (await import("../src/server/ai/runs/TurnProgress.js")).stepFingerprint("write_file", args);

test("a turn that breaks off after some steps says which ones, and Retry knows them", async () => {
  const { svc, store, seen, guarded } = assistant({ replies: [brokenOff(), failure(), { content: "Done." }] });
  const reply = await svc.converse("t1", "Write two files", { messageId: ID });
  assert.equal(reply.message.error, true);
  assert.deepEqual(reply.message.toolActivity.map((s) => [s.description, s.outcome]), [["Write a.txt", "executed"], ["Write b.txt", "interrupted"]], "also the one without an outcome");
  assert.deepEqual((await store.lastRows("t1")).at(-1).message.toolActivity, reply.message.toolActivity);
  for (let i = 0; i < 2; i += 1) await svc.converse("t1", "Write two files", { retry: { messageId: ID } });
  const both = [await print({ path: "a.txt" }), await print({ path: "b.txt" })];
  assert.deepEqual(guarded, [both, both], "asked before they are done again, on the second Retry too");
  assert.match(seen[2].history[0], /Write a\.txt \(executed\)\n- Write b\.txt \(interrupted\)/);
});

test("a Regenerate that breaks off after a step: the earlier answer is back, and the step is still known", async () => {
  const { svc, seen, shown, guarded } = assistant({ replies: [{ content: "First." }, brokenOff(), { content: "Second." }] });
  await svc.converse("t1", "Write two files", { messageId: ID });
  const again = () => svc.converse("t1", "Write two files", { retry: { messageId: ID, regenerate: true } });
  assert.equal((await again()).type, "notReplaced");
  assert.deepEqual(await shown(), ["user: Write two files", "assistant: First."]);
  await again();
  assert.deepEqual(await shown(), ["user: Write two files", "assistant: Second."]);
  assert.equal(guarded[0].length, 2);
  assert.match(seen[2].history[0], /Write a\.txt \(executed\)/);
});

test("an approval answered from another conversation goes on in the one that asked", async () => {
  const { svc, store, shown } = assistant({ replies: [] });
  await store.append("t2", [{ role: "user", content: "Something else" }]);
  svc.toolLoop.pendingApprovals.set("a1", { threadId: "t1", toolName: "write_file" });
  svc.toolLoop.resumeApproval = async () => ({ type: "message", message: { role: "assistant", content: "Written." } });
  svc._approvalRouter = () => ({ answer: async () => ({ ok: true }), get: async () => ({ threadId: "t1" }) });
  await svc.resumeToolApproval("t2", "a1", true, {});
  assert.deepEqual(await shown(), ["assistant: Written."]);
  assert.equal((await store.lastRows("t2")).length, 1);
  svc.toolLoop.pendingApprovals.clear();
  await svc.resumeToolApproval("t2", "a1", true, {}); // known to the request list only
  assert.equal((await store.lastRows("t2")).length, 1);
});
