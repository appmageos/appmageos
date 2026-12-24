// When a device channel is closed because its access was taken away, the Assistant turns started
// from it end, with their open approval requests, queued messages and sub-agents. Turns started at
// the computer or from another channel go on, also in the same conversation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import AIAgentService from "../src/server/services/AIAgentService.js";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { ApprovalRouter } from "../src/server/ai/approvals/ApprovalRouter.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const until = async (check, what) => { for (let i = 0; i < 400; i++) { if (await check()) return; await new Promise((r) => setTimeout(r, 5)); } assert.fail(`never happened: ${what}`); };
const message = (content, extra = {}) => ({ type: "message", message: { role: "assistant", content, timestamp: Date.now(), ...extra } });

/** The real service, queue, approval router and sub-agents; only the model is made up. */
async function harness() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "appmage-ended-"));
  const svc = new AIAgentService({ getService: async () => null, io: { emit() {} } }, {});
  svc.log = quiet;
  svc.triggerRunner = {};
  svc._activeControllers = new Map();
  svc.identity = { requireCurrentUser: () => ({ home: dir }) };
  svc.osConfig = { getCurrentUserConfigDir: () => dir };
  const history = [];
  svc._storeForCurrentUser = () => ({
    loadAgentContext: async () => [], incrementUnread: async () => {}, listThreads: async () => [],
    append: async (threadId, rows) => history.push(...rows.map((row) => ({ threadId, ...row }))),
  });
  Object.assign(svc, { _autoTitleIfNeeded: async () => {}, resolvePermissionPolicy: () => ({}), _maybeNotifyQualityWarning: async () => {}, _prepareSubAgentThread: async () => {},
    getAgentConfig: async () => ({ enabled: true, systemPrompt: "Base.", provider: "openai", model: "gpt-x" }) });
  svc.approvalRouter = new ApprovalRouter({ file: path.join(dir, "approvals.json") });
  const turns = []; // { threadId, text, signal, finish }
  const pendingApprovals = new Map();
  svc.toolLoop = {
    pendingApprovals,
    isThreadRunning: () => false,
    findPendingApprovalByThread: () => null,
    dropPendingApproval: (id) => { const pending = pendingApprovals.get(id); pendingApprovals.delete(id); return pending || null; },
    startTurn: (ctx, text) => new Promise((resolve) => {
      const turn = { threadId: ctx.threadId, text, signal: ctx.signal, finish: resolve };
      turns.push(turn);
      ctx.signal.addEventListener("abort", () => resolve({ type: "stopped", message: message("", { stopped: true }).message }), { once: true });
    }),
  };
  svc._handleLoopOutcome = async (threadId, _store, outcome) => { svc._broadcastTurnOutcome(threadId, outcome); return outcome; };
  // A turn that fails is seen by the test waiting for it. Left unhandled it ended that test at once, and the wait,
  // still running, then failed whichever test of another file ran two seconds later.
  let failed = null;
  const converse = svc.converse;
  svc.converse = (...args) => { const run = converse.apply(svc, args); run.catch((error) => { failed ||= error; }); return run; };
  const turn = async (text) => {
    await until(() => { if (failed) throw failed; return turns.some((t) => t.text === text); }, `the turn "${text}" starts`);
    return turns.find((t) => t.text === text);
  };
  /** Pauses a turn on an approval, stored in the real router. */
  const ask = async (t, id) => {
    pendingApprovals.set(id, { threadId: t.threadId, toolName: "os", description: "Delete a file" });
    await svc.approvalRouter.request({ id, threadId: t.threadId, toolName: "os" });
    t.finish({ type: "pendingApproval", approval: { id } });
  };
  return { svc, history, turn, ask, pendingApprovals };
}

test("a channel without access: its running and queued turns end, all others go on", async () => {
  const { svc, turn } = await harness();
  const phone = svc.converse("t1", "from the phone", { origin: "chan-a" });
  const other = svc.converse("t2", "from another device", { origin: "chan-b" });
  const local = svc.converse("t3", "at the computer");
  await turn("from the phone"); await turn("from another device"); await turn("at the computer");
  const queued = svc.converse("t3", "phone, behind the computer's turn", { origin: "chan-a" });
  const localQueued = svc.converse("t3", "computer again");
  await until(() => svc.runQueue.status("t3").queued === 2, "both wait");

  assert.deepEqual(await svc.stopTurnsFrom(["chan-a"]), { stopped: 2 });
  assert.equal((await phone).type, "stopped");
  assert.deepEqual(await queued, { type: "cancelled", reason: "access-ended" });
  assert.equal((await turn("from another device")).signal.aborted, false);
  assert.equal((await turn("at the computer")).signal.aborted, false);
  (await turn("from another device")).finish(message("b"));
  (await turn("at the computer")).finish(message("c"));
  (await turn("computer again")).finish(message("d"));
  assert.deepEqual([(await other).message.content, (await local).message.content, (await localQueued).message.content], ["b", "c", "d"]);
  assert.equal((await svc.converse("t1", "one that was still on its way", { origin: "chan-a" })).type, "cancelled", "nothing starts for it afterwards");
  assert.deepEqual(await svc.stopTurnsFrom(["chan-a"]), { stopped: 0 });
});

test("a turn of that channel waiting on an approval: the request is closed and nothing runs", async () => {
  const { svc, history, turn, ask, pendingApprovals } = await harness();
  const phone = svc.converse("t1", "from the phone", { origin: "chan-a" });
  const local = svc.converse("t2", "at the computer");
  await ask(await turn("from the phone"), "ap-phone");
  await ask(await turn("at the computer"), "ap-local");
  await Promise.all([phone, local]);

  assert.deepEqual(await svc.stopTurnsFrom(["chan-a"]), { stopped: 1 });
  assert.deepEqual([...pendingApprovals.keys()], ["ap-local"]);
  assert.equal((await svc.approvalRouter.get("ap-phone")).status, "interrupted");
  assert.equal((await svc.approvalRouter.get("ap-local")).status, "pending");
  assert.ok(history.some((row) => row.threadId === "t1" && /no longer has access/.test(row.content)), "the conversation says why");
});

test("a turn approved at the computer is still the phone's turn", async () => {
  const { svc, turn, ask } = await harness();
  const phone = svc.converse("t1", "from the phone", { origin: "chan-a" });
  await ask(await turn("from the phone"), "ap1");
  await phone;
  let signal = null;
  svc.toolLoop.resumeApproval = (...args) => new Promise((resolve) => { svc.toolLoop.pendingApprovals.delete(args[0]); signal = args[6]; signal?.addEventListener("abort", () => resolve({ type: "stopped", message: {} })); });
  const resumed = svc._queueApprovalResume("t1", "ap1", true, {});
  await until(() => signal, "the approved step runs");
  assert.deepEqual(await svc.stopTurnsFrom(["chan-a"]), { stopped: 1 });
  assert.equal((await resumed).type, "stopped");
});

test("a sub-agent the phone's turn started ends with it, and its end wakes nothing", async () => {
  const { svc, turn } = await harness();
  const phone = svc.converse("t1", "from the phone", { origin: "chan-a" });
  const parent = await turn("from the phone");
  const agent = await svc._subAgents().spawn("t1", { task: "count the files" });
  const child = await turn("count the files");
  parent.finish(message("started"));
  await phone;
  assert.deepEqual(await svc.stopTurnsFrom(["chan-a"]), { stopped: 1 }, "also after the parent's turn is over");
  assert.equal(child.signal.aborted, true);
  await until(async () => (await svc._subAgents().get(agent.agentId)).status === "stopped", "the sub-agent is stopped");
  assert.equal((await svc._wakeForSubAgents("t1")).type, "dropped");
});

test("Stop reaches the step that runs after an approval, and one that has not begun does not begin", async () => {
  for (const early of [false, true]) {
    let calls = 0;
    const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, { chat: async () => { calls += 10; return { message: { role: "assistant", content: "went on" } }; } }, quiet);
    loop.toolRegistry = { settle: (_t, a) => a, getToolDefinitions: () => [], describeAction: () => "a step", formatInput: () => "", formatOutput: () => "", auditArgs: () => ({}),
      checkExclusion: () => ({ excluded: false }), execute: () => { calls += 1; stop.abort(); return new Promise((r) => setTimeout(() => r({ ok: true }), 20)); } };
    const stop = new AbortController();
    if (early) stop.abort();
    loop.pendingApprovals.set("ap", { threadId: "t1", config: { provider: "p", model: "m", systemPrompt: "" }, messages: [{ role: "user", content: "x" }], toolCallId: "c1", toolName: "delete_file", args: { path: "/tmp/x" }, scope: { userText: "x", turnRecord: [] }, iteration: 1, maxIterations: 5, toolActivity: [] });
    const outcome = await loop.resumeApproval("ap", true, null, {}, null, () => {}, stop.signal);
    assert.equal(outcome.type, "stopped");
    assert.equal(calls, early ? 0 : 1, "no model call after the stop");
  }
});
