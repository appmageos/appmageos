// A turn cut off by a restart -- the steps that ran stay in the conversation, and a
// turn waiting on an approval is continued so the approval is asked again.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { TurnProgress, interruptedNote, continuationText, stepFingerprint } from "../src/server/ai/runs/TurnProgress.js";
import { SqliteThreadStore } from "../src/server/ai/memory/SqliteThreadStore.js";
import AIAgentService from "../src/server/services/AIAgentService.js";

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

test("steps and the awaited approval are saved while a turn runs, and cleared when it ends", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-progress-"));
  const store = new SqliteThreadStore(dir);
  try {
    const progress = new TurnProgress({ delayMs: 1 });
    progress.start(store, "t1", "tidy my Downloads");
    progress.step("t1", { phase: "started", callId: "c1", toolName: "run_shell_command", description: "Run: ls ~/Downloads" });
    progress.step("t1", { phase: "finished", callId: "c1", toolName: "run_shell_command", description: "Run: ls ~/Downloads", outcome: "executed" });
    progress.step("t1", { phase: "started", callId: "c2", toolName: "write_file", description: "Write ~/Downloads/list.txt" });
    progress.waiting("t1", { toolName: "delete_file", description: "Delete 14 installers" });
    await tick(20);
    const [row] = await store.progressList();
    assert.equal(row.threadId, "t1");
    assert.deepEqual(row.data.steps.map((s) => s.outcome), ["executed", "running"]);
    assert.equal(row.data.waiting.description, "Delete 14 installers");
    progress.finish("t1");
    await tick(20);
    assert.deepEqual(await store.progressList(), []);
  } finally {
    await store.close?.();
    await rm(dir, { recursive: true, force: true });
  }
});

test("the interrupted note lists the steps; a running one is marked interrupted", () => {
  const note = interruptedNote({ steps: [{ callId: "c1", toolName: "a", description: "Run: ls", outcome: "executed" }, { callId: "c2", toolName: "b", description: "Write x", outcome: "running" }] });
  assert.equal(note.interrupted, true);
  assert.deepEqual(note.toolActivity.map((s) => s.outcome), ["executed", "interrupted"]);
  assert.match(note.content, /Write x \(interrupted/u);
  // A cut-off turn continues too (old code: null, the turn was abandoned) ...
  assert.match(continuationText({ steps: [], userText: "build it" }), /Continue the task[\s\S]*original request was: build it/u);
  // ... unless it already died with the process MAX_RESUMES times in a row.
  assert.equal(continuationText({ steps: [], resumes: 3 }), null);
  assert.match(interruptedNote({ steps: [], resumes: 3 }).content, /paused/u);
  assert.match(continuationText({ waiting: { description: "Delete 14 installers" }, userText: "tidy" }), /Delete 14 installers[\s\S]*original request was: tidy/u);
  // a turn waiting on an approval pauses after MAX_RESUMES restarts too (2026-12-11: one was continued 59+
  // times, re-opening the Browser on every service restart)
  assert.equal(continuationText({ waiting: { description: "Open the page" }, resumes: 3 }), null);
  assert.match(interruptedNote({ waiting: { description: "Open the page" }, resumes: 3 }).content, /paused/u);
});

test("after a restart: a note with the steps, and the turn waiting on an approval continues", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-progress-"));
  const store = new SqliteThreadStore(dir);
  try {
    await store.progressPut("t-wait", { userText: "tidy", steps: [{ callId: "c1", toolName: "run_shell_command", description: "Run: ls", outcome: "executed" }], waiting: { toolName: "delete_file", description: "Delete 14 installers" } });
    await store.progressPut("t-cut", { userText: "build", steps: [{ callId: "c9", toolName: "run_shell_command", description: "Run: make", outcome: "running", fp: "fp-make" }] });
    await store.inboxMarkRunning(await store.inboxAdd("t-cut", { kind: "user", payload: { text: "build" } }));
    const service = Object.create(AIAgentService.prototype);
    service.appServer = { io: { emit() {} } };
    service.log = { info() {}, warn() {} };
    const continued = [];
    service.converse = async (threadId, text, options) => { continued.push({ threadId, text, options }); };
    await service._restoreInbox(store);
    const cut = await store.load("t-cut");
    assert.equal(cut.length, 1, "one note, not a second generic one from the inbox row");
    assert.match(cut[0].content, /Run: make \(interrupted/u);
    assert.match(cut[0].content, /continuing where it stopped/u);
    const waited = await store.load("t-wait");
    assert.match(waited[0].content, /waiting for your approval of: Delete 14 installers/u);
    // Both continue. The cut-off one keeps its request, steps (the running one now
    // interrupted) and a guard on that step; old code abandoned it.
    assert.deepEqual(continued.map((c) => [c.threadId, c.options.wakeKind]).sort(), [["t-cut", "job"], ["t-wait", "approval"]]);
    const resumed = continued.find((c) => c.threadId === "t-cut").options.resumeOf;
    assert.equal(resumed.userText, "build");
    assert.equal(resumed.resumes, 1);
    assert.deepEqual(resumed.steps.map((step) => step.outcome), ["interrupted"]);
    assert.deepEqual(resumed.guard, ["fp-make"]);
    assert.deepEqual(await store.progressList(), []);
    assert.deepEqual(await store.inboxList(), []);
  } finally {
    await store.close?.();
    await rm(dir, { recursive: true, force: true });
  }
});

test("concurrent first calls on a new store wait for the schema (no 'no such table')", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-progress-"));
  const store = new SqliteThreadStore(dir);
  try {
    await Promise.all([store.progressList(), store.progressPut("a", { steps: [] }), store.inboxList(), store.listThreads()]);
  } finally {
    await store.close?.();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a queued sub-agent wake restored after a restart re-runs the wake, not its placeholder text", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-progress-"));
  const store = new SqliteThreadStore(dir);
  try {
    await store.inboxAdd("parent", { kind: "subagent", payload: { text: "(sub-agent events)", options: { subAgentWake: true } } });
    await store.inboxAdd("t2", { kind: "user", payload: { text: "hello again" } });
    const service = Object.create(AIAgentService.prototype);
    service.appServer = { io: { emit() {} } };
    service.log = { info() {}, warn() {} };
    const conversed = [], woke = [];
    service.converse = async (threadId, text) => { conversed.push([threadId, text]); };
    service._wakeForSubAgents = async (threadId) => { woke.push(threadId); };
    await service._restoreInbox(store);
    assert.deepEqual(woke, ["parent"]);
    assert.deepEqual(conversed, [["t2", "hello again"]]);
  } finally {
    await store.close?.();
    await rm(dir, { recursive: true, force: true });
  }
});

// A turn cut off before its first step runs again; old code dropped it with a note.
test("a running inbox turn with no recorded steps is run again, not dropped", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-progress-"));
  const store = new SqliteThreadStore(dir);
  try {
    await store.inboxMarkRunning(await store.inboxAdd("t-early", { kind: "user", payload: { text: "make me a theme" } }));
    const service = Object.create(AIAgentService.prototype);
    service.appServer = { io: { emit() {} } };
    service.log = { info() {}, warn() {} };
    const conversed = [];
    service.converse = async (threadId, text) => { conversed.push([threadId, text]); };
    await service._restoreInbox(store);
    assert.deepEqual(conversed, [["t-early", "make me a theme"]]);
    assert.match((await store.load("t-early"))[0].content, /running it again/u);
    assert.ok(service._continuedThreads.has("t-early"));
  } finally {
    await store.close?.();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a step's fingerprint is recorded when it starts and names the exact call", async () => {
  const progress = new TurnProgress({ delayMs: 1 });
  const saved = [];
  progress.start({ progressPut: async (threadId, data) => saved.push(structuredClone(data)) }, "t", "mail Ann");
  progress.step("t", { phase: "started", callId: "c1", toolName: "os", args: { cmd: "mail send", to: "a@x" }, description: "Send" });
  progress.step("t", { phase: "finished", callId: "c1", toolName: "os", args: { cmd: "mail send", to: "a@x" }, description: "Send", outcome: "executed" });
  await tick(20);
  const step = saved.at(-1).steps[0];
  assert.equal(step.fp, stepFingerprint("os", { cmd: "mail send", to: "a@x" }));
  assert.notEqual(step.fp, stepFingerprint("os", { cmd: "mail send", to: "b@x" }));
  assert.equal(step.outcome, "executed");
});
