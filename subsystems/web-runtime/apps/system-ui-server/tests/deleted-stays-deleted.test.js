// A deleted conversation stays deleted, whoever writes late: a voice call, a background task, a wake-up, a second
// window, another process, also after a restart. Before, a call went on with the microphone open and its next sentence
// stored the conversation again, and so did the late result of a background task.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import AIAgentService from "../src/server/services/AIAgentService.js";
import { SqliteThreadStore } from "../src/server/ai/memory/SqliteThreadStore.js";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { normalizeProfile, BUILT_IN_PROFILES } from "../src/server/ai/permissions/PermissionProfiles.js";
import { SkillRegistry } from "../src/server/ai/skills/SkillRegistry.js";
import { VoiceMemory } from "../src/server/ai/memory/VoiceMemory.js";
import { ThreadPermissionStore } from "../src/server/ai/permissions/ThreadPermissionStore.js";
import { PermissionProfileStore } from "../src/server/ai/permissions/PermissionProfileStore.js";
import { AgentPermissionService } from "../src/server/ai/permissions/AgentPermissionService.js";
import AiAgentRpc from "../src/server/rpc/AiAgentRpc.js";
import { AssistantDrafts } from "../src/server/ai/memory/AssistantDrafts.js";
import { ThreadRunQueue } from "../src/server/ai/runs/ThreadRunQueue.js";
import { ApprovalRouter } from "../src/server/ai/approvals/ApprovalRouter.js";
import { AgentTriggerStore } from "../src/server/ai/triggers/AgentTriggerStore.js";
import { AgentTriggerRunner } from "../src/server/ai/triggers/AgentTriggerRunner.js";
import { VoiceEngineFactory } from "../src/server/core/voice/engines/VoiceEngineFactory.js";
import { PipeWireVoiceSession } from "../src/server/core/voice/PipeWireVoiceSession.js";
import { RemoteVoice } from "../src/server/ai/remote/RemoteVoice.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const said = (content, role = "user") => [{ role, content, timestamp: Date.now() }];

/** The real service, store, queue, approval records and wake-ups; turns answer with one sentence, without a model. */
async function assistant(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "deleted-stays-"));
  const store = new SqliteThreadStore(dir);
  const permissions = new ThreadPermissionStore(dir), profiles = new PermissionProfileStore(dir);
  const events = [], shown = [];
  const notifications = {
    listNotifications: () => shown,
    addNotification: async (n) => { shown.push(n); },
    dismissNotification: (id) => { shown.splice(0, shown.length, ...shown.filter((n) => n.id !== id)); },
    isDndEnabled: () => false,
  };
  const appServer = { io: { emit: (name, data) => events.push({ name, data }), on() {}, off() {} } };
  const service = new AIAgentService(appServer, {});
  appServer.getService = async (name) => ({ AIAgentService: service, OSNotificationService: notifications })[name] || null;
  Object.assign(service, {
    appServer, log: quiet, _activeControllers: new Map(), eventBus: new EventEmitter(), settingsStore: { read: async () => ({}) },
    toolLoop: { dropSteers: () => 0, pendingApprovals: new Map(), dropPendingApproval() {}, findPendingApprovalByThread: () => null, endTurn() {} },
    _storeForCurrentUser: () => store, _storeForConfigDir: () => store, _restoreInboxOnce: async () => {}, _runAsOwner: (fn) => fn(),
    _compactAfterTurn() {}, _threadPermissionStoreForCurrentUser: () => permissions,
    _subAgents: () => ({ closeThread: async () => {}, childThreadsBelow: async () => [], startAgain() {}, list: async () => [], byChildThread: async () => null }),
    getAgentConfig: async () => ({ enabled: true }),
    permissionPolicyStore: { read: async () => ({ shell: "approval" }) }, _profileStoreForCurrentUser: () => profiles,
  });
  service.approvalRouter = new ApprovalRouter({ userConfigDir: dir, channels: [] });
  service.voiceMemory = new VoiceMemory({ dir: () => dir, summarize: async () => '{"summary":"A call.","facts":[]}', log: quiet });
  service.triggerStore = new AgentTriggerStore(dir);
  service.triggerRunner = new AgentTriggerRunner({ appServer, agentService: service, store: service.triggerStore, log: quiet });
  service.runQueue = new ThreadRunQueue({});
  service._converseNow = async (threadId, text) => {
    await store.append(threadId, said(text));
    const message = { role: "assistant", content: `You said: ${text}`, timestamp: Date.now() };
    await store.append(threadId, [message]);
    return { type: "message", message };
  };
  service._wireSkillEventNotifications();
  t.after(async () => { service.triggerRunner.stop(); await store.close(); await rm(dir, { recursive: true, force: true }); });
  return { dir, store, service, appServer, events, shown, permissions, profiles };
}

/** A call without a microphone or a model: `say` is a sentence that was heard. */
function engines(t) {
  const made = [], create = VoiceEngineFactory.create;
  VoiceEngineFactory.create = async (appServer, context) => {
    const engine = Object.assign(new EventEmitter(), {
      running: false,
      async start() { this.running = true; this.agent = await appServer.getService("AIAgentService"); },
      async stop() { this.running = false; },
      say(text) { return this.running ? this.agent.converse(context.systemContext.threadId, text, { voiceMode: true }) : null; },
    });
    made.push(engine);
    return engine;
  };
  t.after(() => { VoiceEngineFactory.create = create; });
  return made;
}

test("a call from the phone ends with its conversation, and nothing it hears is stored", async (t) => {
  const { store, service, appServer } = await assistant(t);
  const made = engines(t), sent = [];
  service.settingsStore = null;
  const phone = new RemoteVoice({ appServer, send: (message) => sent.push(message) });
  await phone.start({ threadId: "t1" });
  await made[0].say("hello");
  assert.equal((await store.load("t1")).length, 2);
  await service.deleteThread("t1");
  assert.equal(made[0].running, false, "the microphone is closed");
  assert.equal(phone.active, false);
  assert.ok(sent.some((message) => message.kind === "ended"), "the phone is told");
  await made[0].say("and another thing");
  assert.deepEqual(await store.listThreads(), []);
  await assert.rejects(phone.start({ threadId: "t1" }), { code: "THREAD_DELETED" }, "no new call there either");
});

test("a call at the computer ends too, and nothing of it is remembered for the next one", async (t) => {
  const { store, service, appServer } = await assistant(t);
  const made = engines(t), remembered = [];
  service.endVoiceCall = async (threadId) => remembered.push(threadId);
  const call = async () => {
    const session = new PipeWireVoiceSession(appServer, { emit() {} }, { name: "Assistant" }, { threadId: "avatar-live" });
    session._spawnCapture = () => {}; session._spawnPlayback = () => {}; session._awaitSpawn = async () => {}; session._flushPlayback = () => {};
    await session.start();
    return session;
  };
  const session = await call();
  await made[0].say("hello");
  await service.deleteThread("avatar-live");
  await wait(10);
  assert.equal(session.isStopped, true);
  assert.equal(session.endReason, "conversation-deleted");
  assert.deepEqual(remembered, []);
  assert.deepEqual(await store.listThreads(), []);
  await assert.rejects(store.append("avatar-live", said("late")), { code: "THREAD_DELETED" });
  // The Voice conversation has a fixed name: the person's next call starts a new one.
  const next = await call();
  await made[1].say("good morning");
  assert.deepEqual((await store.load("avatar-live")).map((m) => m.content), ["good morning", "You said: good morning"]);
  await next.stop();
});

test("clearing during a call: the call goes on, the cleared text stays away, what comes next is stored", async (t) => {
  const { store, service, appServer } = await assistant(t);
  const made = engines(t);
  service.settingsStore = null;
  const phone = new RemoteVoice({ appServer, send() {} });
  await phone.start({ threadId: "t1" });
  let forgot = false;
  made[0].forgetConversation = () => { forgot = true; };
  await made[0].say("my secret plan");
  await service.clearHistory("t1");
  assert.equal(phone.active, true);
  assert.equal(forgot, true, "the call doesn't carry the last reply over");
  assert.deepEqual(await store.load("t1"), []);
  await made[0].say("something new");
  assert.deepEqual((await store.load("t1")).map((m) => m.content), ["something new", "You said: something new"]);
  await phone.stop();
});

test("the late result of a background task doesn't bring the conversation back and notifies nobody", async (t) => {
  const { store, service, events, shown } = await assistant(t);
  await store.append("t1", said("[general_task] look it up"));
  await service.deleteThread("t1");
  const context = { threadId: "t1", configDir: "any" };
  service.eventBus.emit("skill:completed", { threadId: "t1", skillId: "general_task", message: said("The result", "assistant")[0], context });
  service.eventBus.emit("skill:failed", { threadId: "t1", skillId: "general_task", error: "no answer", context });
  service.eventBus.emit("skill:pendingApproval", { threadId: "t1", skillId: "general_task", approval: { id: "a9", toolName: "run_shell_command" }, context });
  await service.deliverCallSummary({ initiatorThreadId: "t1", callId: "c1", content: "I called them." }).catch(() => {});
  await wait(80);
  assert.deepEqual(await store.listThreads(), []);
  assert.deepEqual(shown, []);
  assert.deepEqual(await service.approvalRouter.list(), []);
  assert.ok(!events.some((e) => e.name === "agent:skill-completed"));
});

test("no writer gets past the store: every kind of row, another process, after a restart", async (t) => {
  const { dir, store, service } = await assistant(t);
  await store.append("t1", said("hello"));
  await store.append("t2", said("another one"));
  await service.deleteThread("t1");
  const again = new SqliteThreadStore(dir); // a second store on the same file, as after a restart
  t.after(() => again.close());
  for (const s of [store, again]) {
    const writes = {
      append: () => s.append("t1", said("late")), setTitle: () => s.setTitle("t1", "Back"), setFlag: () => s.setFlag("t1", "pinned", true),
      setThreadModel: () => s.setThreadModel("t1", { model: "m" }), inboxAdd: () => s.inboxAdd("t1", { kind: "user", payload: {} }), progressPut: () => s.progressPut("t1", {}),
      draft: () => new AssistantDrafts({ store: s }).save({ threadId: "t1", text: "words", files: [], held: [], revision: 0 }),
    };
    for (const [name, write] of Object.entries(writes)) await assert.rejects(write(), { code: "THREAD_DELETED" }, name);
    assert.deepEqual((await s.listThreads()).map((thread) => thread.threadId), ["t2"]);
  }
  await assert.rejects(service.converse("t1", "written in a second window"), { code: "THREAD_DELETED" });
  assert.deepEqual(await service.converse("t1", "[Workflow] done", { wakeKind: "workflow" }), { type: "dropped" });
  assert.deepEqual((await store.listThreads()).map((thread) => thread.threadId), ["t2"]);
});

test("an automation the person set up goes on in a new conversation with its own name; the Assistant's own wake-ups end", async (t) => {
  const { store, service, permissions } = await assistant(t);
  await store.append("t1", said("Tell me the weather every morning"));
  const due = new Date(Date.now() - 1000).toISOString();
  const make = (extra) => service.triggerStore.create({ createdByThreadId: "t1", targetThreadId: "t1", type: "schedule", config: { atISO: due, repeatEveryMs: 86_400_000 }, instruction: "Say the weather", ...extra });
  const mine = await make({ setUpWords: "Tell me the weather every morning", label: "Morning weather" });
  await make({ setUpWords: "", instruction: "Look at the build again" });
  const other = await make({ createdByThreadId: "t2", targetThreadId: "t2", setUpWords: "" });
  await permissions.setProfileState("t1", { mode: "locked" });
  await service.deleteThread("t1");
  const left = await service.triggerStore.list();
  assert.deepEqual(left.map((x) => x.id).sort(), [mine.id, other.id].sort());
  const target = left.find((x) => x.id === mine.id).targetThreadId;
  assert.notEqual(target, "t1");
  assert.equal((await permissions.getProfileState(target)).mode, "locked", "with the permissions it had");
  assert.deepEqual(await store.listThreads(), [], "nothing is in the list until it runs");
  await service.triggerRunner._fire(mine.id, "Scheduled wake-up");
  await wait(80);
  await service.triggerRunner._fire(mine.id, "Scheduled wake-up");
  await wait(80);
  const threads = await store.listThreads();
  assert.deepEqual(threads.map((x) => [x.threadId, x.title]), [[target, "Morning weather"]], "one conversation, not one a day");
  assert.equal((await store.load(target)).length, 4);
});

test("an automation that starts a new conversation each time keeps its maker's permissions when that is deleted", async (t) => {
  const { store, service, permissions } = await assistant(t);
  await store.append("t1", said("Tell me the weather every morning"));
  await permissions.setProfileState("t1", { mode: "locked" });
  const { id } = await service.triggerStore.create({ createdByThreadId: "t1", targetThreadId: null, type: "schedule", config: { atISO: new Date(Date.now() + 86_400_000).toISOString(), repeatEveryMs: 86_400_000 },
    instruction: "Say the weather", setUpWords: "Tell me the weather every morning", label: "Morning weather" });
  await service.deleteThread("t1");
  for (let run = 0; run < 2; run += 1) { await service.triggerRunner._fire(id, "Scheduled wake-up"); await wait(80); }
  const threads = await store.listThreads();
  assert.equal(threads.length, 2, "a new one each time, as before");
  for (const { threadId } of threads) assert.equal((await permissions.getProfileState(threadId)).mode, "locked");
});

test("other windows are told; notifications and the words of its approval requests go", async (t) => {
  const { dir, store, service, events, shown } = await assistant(t);
  await store.append("t1", said("hello"));
  service._routeReply("t1", { type: "message", message: { content: "Here is your private answer", timestamp: 5 } }, { wakeKind: "job" });
  shown.push({ id: "old", appId: "org.appmage.Agent", data: { threadId: "t1", kind: "result" } }, { id: "mail", appId: "org.appmage.Mail", data: { threadId: "t1" } }, { id: "other", appId: "org.appmage.Agent", data: { threadId: "t2" } });
  await wait(30);
  assert.ok(shown.some((n) => /private answer/u.test(n.text || "")));
  await service.approvalRouter.request({ id: "a1", threadId: "t1", toolName: "run_shell_command", description: "Delete the folder Divorce", rule: { kind: "command", pattern: "rm -r Divorce" } });
  await service.approvalRouter.answer("a1", true, { channel: "thread" });
  await service.approvalRouter.request({ id: "a2", threadId: "t2", toolName: "run_shell_command", description: "Read a file" });
  await service.deleteThread("t1");
  assert.deepEqual(events.filter((e) => e.name === "agent:thread-deleted").map((e) => e.data), [{ threadId: "t1" }]);
  assert.deepEqual(shown.map((n) => n.id), ["mail", "other"]);
  const [a1, a2] = await service.approvalRouter.list();
  assert.deepEqual([a1.description, a1.rule, a1.status, a2.description], ["", null, "approved", "Read a file"]);
  assert.doesNotMatch(await readFile(path.join(dir, "ai-agent", "approval-requests.json"), "utf8"), /Divorce/u);
});

test("a password typed after a No elsewhere opens nothing, not even for a moment", async (t) => {
  const { service } = await assistant(t);
  const revoked = [], given = [];
  service._elevationService = async () => ({ giveToAssistant: (id) => { given.push(id); }, verifyElevationToken: () => ({ elevationId: "e1", expiresAt: Date.now() + 60_000, endsAt: performance.now() + 60_000 }), revokeElevationToken: async (token) => { revoked.push(token); return true; } });
  service.approvedRootJobs = async () => null;
  const ask = async (id) => {
    service.toolLoop.pendingApprovals.set(id, { threadId: "t1", elevation: "agent.run-privileged", toolName: "run_privileged", args: { argv: ["id"] } });
    await service.approvalRouter.request({ id, threadId: "t1", toolName: "run_privileged", description: "Run id", elevation: "agent.run-privileged" });
  };
  service._queueApprovalResume = async () => ({ type: "resumed" });
  await ask("a1");
  await service.approvalRouter.answer("a1", false, { channel: "notification" });
  let kept = 0;
  const grants = service._grantMap(), set = grants.set;
  grants.set = function (...args) { kept += 1; return set.apply(this, args); };
  const late = await service.resumeToolApproval("t1", "a1", true, {}, { elevationToken: "tok" });
  assert.equal(late.type, "approvalAnswered");
  assert.equal(kept, 0);
  assert.deepEqual(given, [], "the Assistant never had it");
  assert.deepEqual(revoked, ["tok"], "and the password's own window is closed");
  await ask("a2");
  assert.equal((await service.resumeToolApproval("t1", "a2", true, {}, { elevationToken: "tok2" })).type, "resumed");
  assert.equal(kept, 1, "a Yes that counts keeps it, as before");
  assert.deepEqual(given, ["e1"]);
});

/** One call in the Voice conversation, as the engine stores it. */
const spoken = (id, text) => [{ role: "user", content: text, voiceSessionId: id, timestamp: Date.now() }, { role: "assistant", content: "Done.", voiceSessionId: id, timestamp: Date.now() }];
/** Answers with the words of the call as its summary; `hold` keeps an answer back until it is released. */
function summaries(service) {
  const state = { asked: 0, hold: null };
  service._memoryAllowed = async () => true;
  service.voiceMemory.summarize = async (messages) => {
    state.asked += 1;
    const answer = JSON.stringify({ summary: messages[1].content, facts: [`Fact ${state.asked}`] });
    await state.hold;
    return answer;
  };
  return state;
}

for (const act of ["deleteThread", "clearHistory"]) {
  test(`${act}: what is remembered from the voice calls goes with the Voice conversation, and only with it`, async (t) => {
    const { dir, store, service } = await assistant(t);
    summaries(service);
    const kept = () => readFile(path.join(dir, "voice-memory.json"), "utf8").catch(() => "");
    await store.append("avatar-live", spoken("vs_1", "my secret plan"));
    await store.append("t1", said("typed"));
    await service.endVoiceCall("avatar-live");
    assert.match(await kept(), /my secret plan/u);
    await service[act]("t1");
    assert.match(await kept(), /my secret plan/u, "another conversation leaves it alone");
    await service[act]("avatar-live");
    assert.equal(await kept(), "");
    assert.equal((await service.voiceMemory.kept()).block, "");
  });

  test(`${act}: a summary that is still being written doesn't come back`, async (t) => {
    const { store, service } = await assistant(t);
    const state = summaries(service);
    let release;
    state.hold = new Promise((resolve) => { release = resolve; });
    await store.append("avatar-live", spoken("vs_1", "my secret plan"));
    const ending = service.endVoiceCall("avatar-live");
    for (let i = 0; i < 100 && !state.asked; i += 1) await wait(10);
    assert.equal(state.asked, 1, "the summary is being written");
    await service[act]("avatar-live");
    release();
    assert.equal(await ending, null);
    assert.deepEqual(await service.voiceMemory.read(), { calls: [], facts: [] });
  });
}

test("clearing during a call: its summary holds only what was said afterwards", async (t) => {
  const { store, service } = await assistant(t);
  summaries(service);
  await store.append("avatar-live", spoken("vs_1", "my secret plan"));
  await service.clearHistory("avatar-live");
  await store.append("avatar-live", spoken("vs_1", "what's the weather"));
  await service.endVoiceCall("avatar-live");
  const { calls } = await service.voiceMemory.read();
  assert.equal(calls.length, 1);
  assert.match(calls[0].summary, /weather/u);
  assert.doesNotMatch(calls[0].summary, /secret/u);
});

for (const deletes of [true, false]) {
  test(deletes ? "a background task stops with its conversation: the step under way may finish, the next one doesn't run" : "a background task whose conversation stays does all its steps", async (t) => {
    const { dir, store, service, appServer, events } = await assistant(t);
    const move = (id, slot) => ({ message: { role: "assistant", content: null, tool_calls: [{ id, function: { name: "os", arguments: JSON.stringify({ cmd: "do rpc:DesktopWindowRpc.placeWindow", args: { slot } }) } }] } });
    const replies = [move("a", "right"), move("b", "left"), { message: { role: "assistant", content: "Both moved." } }];
    const loop = new AgentToolLoop(appServer, { chat: async () => replies.shift() }, quiet);
    loop.toolRegistry.sandbox = false;
    loop._rpcRisk = new Map([["DesktopWindowRpc.placeWindow", { risk: "local-write" }]]);
    const ran = [];
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    loop.toolRegistry._osRpcCall = async ({ method, params }) => {
      ran.push(params?.slot ?? "step");
      if (ran.length === 1) await held;
      return { ok: true, method, dispatched: true, verified: false, result: { ok: true, verified: true, app: "org.appmage.TextEditor" } };
    };
    service.toolLoop = loop;
    service.skillRegistry = new SkillRegistry({ toolLoop: loop, eventBus: service.eventBus, log: quiet, skillsDir: path.join(dir, "none") });
    service.identity = { requireCurrentUser: () => ({ uid: 1000, home: dir }) };
    service.osConfig = { getCurrentUserConfigDir: () => dir };
    service._autoTitleIfNeeded = async () => {};
    service.resolvePermissionPolicy = async () => ({ mode: "assisted", profile: normalizeProfile(BUILT_IN_PROFILES.find((p) => p.id === "default")) });
    const { jobId } = await service.runSkill("t1", "general_task", "move the text editor window to the right, then to the left", true);
    const job = service.skillRegistry.jobRunner.getJob(jobId);
    for (let i = 0; i < 200 && !ran.length; i += 1) await wait(10);
    assert.equal(ran.length, 1, "the first step is under way");
    if (deletes) await service.deleteThread("t1");
    release();
    for (let i = 0; i < 300 && job.status === "running"; i += 1) await wait(10);
    await wait(50);
    assert.equal(ran.length, deletes ? 1 : 2);
    assert.equal(job.status, deletes ? "stopped" : "completed");
    assert.equal(events.some((event) => event.name === "agent:skill-completed"), !deletes);
    assert.equal((await store.listThreads()).length, deletes ? 0 : 1);
  });
}

/** The person's own automation, in this conversation. */
const automation = (service, threadId, label = "Morning weather") => service.triggerStore.create({ createdByThreadId: threadId, targetThreadId: threadId, type: "schedule",
  config: { atISO: new Date(Date.now() + 86_400_000).toISOString(), repeatEveryMs: 86_400_000 }, instruction: "Say the weather", setUpWords: "Tell me the weather every morning", label });
const permissionFile = (permissions, threadId) => permissions._pathFor(threadId);

test("an automation gets its permissions before it is stored under its new conversation", async (t) => {
  const { store, service, permissions } = await assistant(t);
  await store.append("t1", said("Tell me the weather every morning"));
  await permissions.setProfileState("t1", { mode: "locked" });
  await automation(service, "t1");
  const order = [];
  const write = service.triggerStore._writeAll.bind(service.triggerStore), set = permissions.setProfileState.bind(permissions);
  service.triggerStore._writeAll = async (rows) => { order.push("stored"); return write(rows); };
  permissions.setProfileState = async (threadId, patch) => { if (threadId.startsWith("trigger-")) order.push("permissions"); return set(threadId, patch); };
  await service.deleteThread("t1");
  assert.deepEqual(order, ["permissions", "stored"]);
});

for (const [what, spoil] of [
  ["can't be copied", async ({ service }) => { service.inheritPermissions = async () => { throw new Error("the disk is full"); }; }],
  ["are damaged", async ({ permissions }) => writeFile(permissionFile(permissions, "t1"), "{ not json")],
  ["name a profile copy that is gone", async ({ permissions }) => writeFile(permissionFile(permissions, "t1"), JSON.stringify({ profileRef: "a".repeat(64), mode: "locked" }))],
]) {
  test(`an automation whose permissions ${what} is paused, and the person is told`, async (t) => {
    const all = await assistant(t);
    const { store, service, permissions, shown } = all;
    await store.append("t1", said("Tell me the weather every morning"));
    await permissions.setProfileState("t1", { mode: "locked" });
    const { id } = await automation(service, "t1");
    await spoil(all);
    await service.deleteThread("t1");
    const [left] = await service.triggerStore.list();
    assert.equal(left.id, id);
    assert.equal(left.enabled, false);
    assert.match(left.endReason, /^Paused/u);
    await service.triggerRunner._fire(id, "Scheduled wake-up");
    await wait(50);
    assert.deepEqual(await store.listThreads(), [], "it doesn't run");
    const told = shown.filter((n) => /paused/u.test(n.title));
    assert.equal(told.length, 1);
    assert.match(told[0].text, /Morning weather/u);
  });
}

test("a store that can't delete leaves the conversation with its automations and their permissions", async (t) => {
  const { store, service, permissions } = await assistant(t);
  await store.append("t1", said("Tell me the weather every morning"));
  await permissions.setProfileState("t1", { mode: "locked" });
  await automation(service, "t1");
  await service.triggerStore.create({ createdByThreadId: "t1", targetThreadId: "t1", type: "schedule", config: { atISO: new Date(Date.now() + 86_400_000).toISOString() }, instruction: "Look again" });
  const before = await service.triggerStore.list();
  const deletes = store.deleteThread;
  store.deleteThread = async () => { throw new Error("database is locked"); };
  await assert.rejects(service.deleteThread("t1"), /locked/u);
  store.deleteThread = deletes;
  assert.deepEqual(await service.triggerStore.list(), before);
  assert.equal((await permissions.getProfileState("t1")).mode, "locked");
  assert.equal((await store.load("t1")).length, 1);
});

test("an automation takes mode, profile and refusals along, and no yes that was given in the conversation only", async (t) => {
  const { store, service, permissions, profiles } = await assistant(t);
  const rule = (pattern, action) => ({ kind: "command", pattern, action });
  const mine = await profiles.save({ id: "mine", name: "Mine", rules: [rule("git status", "allow"), rule("make *", "ask")] });
  await store.append("t1", said("Tell me the weather every morning"));
  await permissions.setOverride("t1", "shell", "auto");
  await permissions.setProfileState("t1", { mode: "locked", profile: { ...mine, sourceId: "mine", sourceVersion: mine.version,
    rules: [rule("git status", "allow"), rule("make *", "allow"), rule("rm -r Old", "allow"), rule("curl *", "deny")] } });
  await automation(service, "t1");
  await service.deleteThread("t1");
  const [{ targetThreadId }] = await service.triggerStore.list();
  const state = await permissions.getProfileState(targetThreadId);
  assert.equal(state.mode, "locked");
  assert.equal(state.profile.sourceId, "mine");
  assert.deepEqual(state.profile.rules.map((r) => [r.pattern, r.action]), [["git status", "allow"], ["make *", "ask"], ["curl *", "deny"]]);
  assert.deepEqual(await permissions.getOverrides(targetThreadId), {});
});

/** Every place that keeps something by conversation, and those that hold no yes. A new Map is in this test by itself. */
function placesByConversation(service) {
  const loop = service.toolLoop;
  loop.guardRepeats("x", []); loop.guardResumed("x", []);
  const notAYes = new Set(["loop.pendingApprovals", "loop._steers", "loop._runState", "loop._usage", "loop._lastCallUsage", "loop._modelCalls", "loop._callInfo",
    "registry._sandboxBySession", "registry.callContacts", "loop._rpcRisk", "service.pendingApprovals", "secrets.usedByThread" /* the values that are hidden */,
    "loop._runReads" /* by workflow run, never by conversation, and only while its step runs */]);
  const owners = { loop, registry: loop.toolRegistry, plan: loop.planApprovals, secrets: loop.toolRegistry.secrets(), service: service.permissionService };
  return Object.entries(owners).flatMap(([name, owner]) => Object.entries(owner || {}).filter(([field, value]) => value instanceof Map && !notAYes.has(`${name}.${field}`))
    .map(([field, map]) => ({ name: `${name}.${field}`, map })));
}

for (const [act, threadId] of [["deleteThread", "avatar-live"], ["deleteThread", "t1"], ["clearHistory", "avatar-live"]]) {
  test(`${act} ${threadId}: no yes that was given in the conversation is left in memory`, async (t) => {
    const { store, service, appServer } = await assistant(t);
    service.toolLoop = new AgentToolLoop(appServer, { chat: async () => ({}) }, quiet);
    service.permissionService = new AgentPermissionService(appServer, {});
    await store.append(threadId, said("hello"));
    const places = placesByConversation(service);
    for (const name of ["loop._timedAllows", "loop.fileScopes", "loop.policyByThread", "registry._sandboxGrants", "registry._approvedOsCfg", "plan.byThread", "plan.resources", "plan.folders", "secrets.createdByThread"]) {
      assert.ok(places.some((place) => place.name === name), name);
    }
    for (const { name, map } of places) { map.set(name === "plan.held" ? `${threadId}:call` : threadId, new Map()); map.set("t9", new Map()); }
    await service[act](threadId);
    assert.deepEqual(places.filter(({ map }) => [...map.keys()].some((key) => String(key).startsWith(threadId))).map(({ name }) => name), []);
    assert.deepEqual(places.filter(({ map }) => !map.has("t9")).map(({ name }) => name), [], "another conversation keeps its own");
  });
}

test("what the person writes after the Voice conversation was deleted starts a new one, without the old permissions", async (t) => {
  const { store, service, permissions } = await assistant(t);
  const rpc = Object.assign(Object.create(AiAgentRpc.prototype), { appServer: { getService: async () => service } });
  await store.append("avatar-live", said("hello"));
  await service.deleteThread("avatar-live");
  await permissions.setProfileState("avatar-live", { mode: "auto" }); // its file could not be removed then
  await rpc.chat({ threadId: "avatar-live", message: "good morning" });
  assert.deepEqual((await store.load("avatar-live")).map((m) => m.content), ["good morning", "You said: good morning"]);
  await assert.rejects(readFile(permissionFile(permissions, "avatar-live")), { code: "ENOENT" });
  await store.append("t1", said("hello"));
  await service.deleteThread("t1");
  await assert.rejects(rpc.chat({ threadId: "t1", message: "again" }), { code: "THREAD_DELETED" }, "any other one stays deleted");
});

test("the notification of a failed background task names its conversation, so it goes with it", async (t) => {
  const { store, service, shown } = await assistant(t);
  await store.append("t1", said("look it up"));
  service.eventBus.emit("skill:failed", { threadId: "t1", skillId: "general_task", error: "no answer", context: { threadId: "t1", configDir: "any" } });
  await wait(50);
  assert.equal(shown.length, 1);
  shown[0].id = "n1";
  await service.deleteThread("t1");
  assert.deepEqual(shown, []);
});

for (const act of ["deleteThread", "clearHistory"]) {
  test(`${act}: when the store fails, the error says that the memory of the calls is gone`, async (t) => {
    const { store, service } = await assistant(t);
    await store.append("avatar-live", said("hello"));
    await store.append("t1", said("hello"));
    const forgotten = [];
    service._forgetApprovals = (ids) => forgotten.push(...ids);
    store.deleteThread = store.clear = async () => { throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); };
    await assert.rejects(service[act]("avatar-live"), { code: "VOICE_MEMORY_DELETED" });
    await assert.rejects(service[act]("t1"), { code: "ENOSPC" }, "another conversation has no such memory");
    if (act === "clearHistory") assert.deepEqual(forgotten, ["avatar-live", "t1"], "what was allowed ends before anything can fail");
  });
}

test("a message and a call while the Voice conversation's deletion finishes wait for it, and nothing of the new one is taken along", async (t) => {
  const { store, service, permissions, events } = await assistant(t);
  await store.append("avatar-live", said("hello"));
  let release, reached;
  const held = new Promise((resolve) => { release = resolve; }), there = new Promise((resolve) => { reached = resolve; });
  const forget = service._forgetTraces.bind(service);
  service._forgetTraces = async (...args) => { reached(); await held; return forget(...args); };
  const deletion = service.deleteThread("avatar-live");
  await there;
  const rpc = Object.assign(Object.create(AiAgentRpc.prototype), { appServer: { getService: async () => service } });
  const stopped = [];
  const written = rpc.chat({ threadId: "avatar-live", message: "good morning" });
  const call = service.voiceCallStarted("avatar-live", { stop: async (reason) => stopped.push(reason) });
  await wait(50);
  assert.equal(await store.isDeleted("avatar-live"), true, "nothing starts before the deletion is done");
  release();
  await deletion; await written; (await call)();
  await permissions.setProfileState("avatar-live", { mode: "auto" });
  assert.deepEqual(stopped, []);
  assert.deepEqual((await store.load("avatar-live")).map((m) => m.content), ["good morning", "You said: good morning"]);
  assert.deepEqual(events.filter((e) => e.name === "agent:thread-deleted").map((e) => e.data), [{ threadId: "avatar-live", startsAgain: true }]);
  events.length = 0;
  await service.deleteThread("avatar-live");
  assert.deepEqual(events.filter((e) => e.name === "agent:thread-deleted").map((e) => e.data), [{ threadId: "avatar-live" }]);
});
