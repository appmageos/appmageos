// Assistant phone calls P1: a call joins its conversation's sub-agent mailbox (kind
// "call"), and an unsure answer gets the cheap model's one-word label.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import VoipService from "../src/server/services/VoipService.js";
import AgentVoiceSession from "../src/server/voip/AgentVoiceSession.js";
import { parseAnswerLabel } from "../src/server/voip/AnswerClassifier.js";
import { SubAgentManager } from "../src/server/ai/subagents/SubAgentManager.js";
import { prefixOnlyContact } from "../src/server/voip/CallBrief.js";
import { prepareCallPlan } from "../src/server/ai/calls/CallPlanRunner.js";
import { AgentToolLoop, wrapUpPlan, VOICE_WRAP_UP_NOTE } from "../src/server/ai/tools/AgentToolLoop.js";

const log = { info() {}, warn() {}, error() {}, debug() {} };
const keepAlive = setInterval(() => {}, 1000);
after(() => clearInterval(keepAlive));
const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "appmage-call-mailbox-")), "subagents.json");

function mailbox(overrides = {}) {
  const host = {
    wakes: [], toCall: [], stopped: [], turns: [],
    startChildTurn: async (agent) => { host.turns.push(agent.id); },
    wakeParent: (threadId) => { host.wakes.push(threadId); },
    isRunning: () => false,
    messageToCall: async (agent, text, from) => { host.toCall.push({ callId: agent.callId, text, from }); return "instruction"; },
    stopCall: async (agent) => { host.stopped.push(agent.callId); },
    emit() {},
    ...overrides,
  };
  return { m: new SubAgentManager({ file: tmpFile(), host }), host };
}

test("a call is a mailbox entry: progress is quiet, a question wakes the conversation, a message reaches the call", async () => {
  const { m, host } = mailbox();
  const agent = await m.registerCall("thread-1", { callId: "call-abc12345", name: "Call: clinic", task: "Book Tuesday" });
  assert.equal(agent.kind, "call");
  assert.equal(agent.status, "running");
  assert.equal(host.turns.length, 0, "no model turn of its own: the call's voice engine runs it");

  await m.callEvent("call-abc12345", "progress", "On hold for 6 min");
  assert.equal(host.wakes.length, 0, "progress does not wake the conversation");
  await m.callEvent("call-abc12345", "question", "May I agree to Wednesday 9:00?");
  assert.deepEqual(host.wakes, ["thread-1"]);
  assert.ok((await m.get(agent.agentId)).openQuestion, "the question is open");

  const reply = await m.sendMessage("thread-1", agent.agentId, "Yes, Wednesday is fine.");
  assert.equal(reply.delivered, "instruction");
  assert.deepEqual(host.toCall, [{ callId: "call-abc12345", text: "Yes, Wednesday is fine.", from: "parent" }]);
  assert.equal((await m.get(agent.agentId)).openQuestion, null);

  await assert.rejects(m.update("thread-1", agent.agentId, { model: "x" }), /voip replan/u);
});

test("a call's result is recorded once, already delivered; then it takes no messages", async () => {
  const { m, host } = mailbox();
  const agent = await m.registerCall("thread-1", { callId: "call-1", task: "Ask about the refill" });
  await m.finishCall("call-1", "achieved: refill ready tomorrow");
  const done = await m.get(agent.agentId);
  assert.equal(done.status, "idle");
  assert.equal(done.result, "achieved: refill ready tomorrow");
  assert.equal(await m.takeParentEvents("thread-1"), "", "the plan runner's message is the delivery, never a second one");
  assert.equal(host.wakes.length, 0);
  await assert.rejects(m.sendMessage("thread-1", agent.agentId, "and the price?"), /has ended/u);
  await assert.rejects(m.resume("thread-1", agent.agentId), /place a new call/u);
});

test("stop_agent on a call ends the call; a restart marks a live call failed and never resumes it", async () => {
  const { m, host } = mailbox();
  const a = await m.registerCall("thread-1", { callId: "call-a", task: "x" });
  await m.stop("thread-1", a.agentId);
  assert.deepEqual(host.stopped, ["call-a"]);
  assert.equal((await m.get(a.agentId)).status, "stopped");

  const b = await m.registerCall("thread-1", { callId: "call-b", task: "y" });
  const restored = await m.restore();
  assert.equal((await m.get(b.agentId)).status, "failed");
  assert.equal(restored.resumed, 0);
  assert.equal(host.turns.length, 0);
});

test("VoipService: a placed call registers, its consult asks through the mailbox, and the conversation's answer goes back to the call", async () => {
  const { m, host } = mailbox();
  const account = { id: "account-0", providerId: "sip-voip", label: "Line", username: "1000", services: { voip: { enabled: true } }, agentAccess: { enabled: true, services: ["voip"] }, config: { server: "pbx.example.test", transport: "TLS" } };
  const userAccounts = { listAccounts: () => [account], getCredentials: () => ({ server: "pbx.example.test", username: "1000", password: "x", transport: "TLS" }) };
  const control = { connect: async () => {}, disconnect() {}, invoke: async (c) => (c.startsWith("dialdir ") ? "call id: native-1" : "ok") };
  const database = { init: async () => {}, close() {}, saveCall() {}, history: () => ({ total: 0, calls: [] }), clear() {}, saveOutcome: async () => {}, assistantUsageSince: async () => ({ assistantSecondsToday: 0, attemptsToNumberToday: 0 }), sweep: async () => {} };
  const notifications = { addNotification: async () => {}, dismissNotification() {} };
  const agentService = { _subAgents: () => m, deliverCallSummary: async () => {} };
  const services = { UserAccountService: userAccounts, OSNotificationService: notifications, AIAgentService: agentService };
  const service = new VoipService({ io: { emit() {}, on() {}, off() {} }, getService: (n) => services[n] || null }, { control, database, clock: () => new Date("2026-12-14T18:00:00Z"), planSleep: async () => {}, planGapSec: 0 });
  Object.assign(service, { userAccounts, notifications, agentService });
  service.attachAgent = async () => {};
  host.messageToCall = async (agent, text, from) => service.messageToCall(agent.callId, text, from);

  const { normalizeBrief } = await import("../src/server/voip/CallBrief.js");
  const { brief } = normalizeBrief({ target: "sip:reception@clinic.example.test", objective: "Book Tuesday" });
  const placed = await service.assistantDial({ brief, accountId: "account-0", threadId: "thread-1" });
  const [entry] = await m.list({ parentThreadId: "thread-1" });
  assert.equal(entry.kind, "call");
  assert.equal(entry.callId, placed.callId);

  const released = [];
  const instructed = [];
  service.agentSessions.set(placed.callId, { hold: () => new Promise(() => {}), release: (why, o) => released.push(o.instruction), instruct: (t) => instructed.push(t) });
  await service.consult(placed.callId, "May I agree to Wednesday?", { options: ["Yes", "No"] });
  for (let i = 0; i < 300 && !host.wakes.length; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(host.wakes, ["thread-1"], "the question wakes the conversation");
  assert.match(await m.takeParentEvents("thread-1"), /question[\s\S]*May I agree to Wednesday\?[\s\S]*never answer it yourself/u);

  assert.equal((await m.sendMessage("thread-1", entry.id, "Yes")).delivered, "answer");
  assert.match(released[0], /answered your question[\s\S]*"Yes"/u);
  assert.equal((await m.sendMessage("thread-1", entry.id, "Also ask about parking")).delivered, "instruction");
  assert.match(instructed[0], /\[Your conversation says, not the other party\] Also ask about parking/u);
});

test("the answer label: an unsure greeting asks the cheap model briefly; a bad, slow or failed reply keeps the heuristic", async () => {
  assert.equal(parseAnswerLabel("Voicemail."), "voicemail");
  assert.equal(parseAnswerLabel("I think it is a person"), null);
  const make = (labelAnswer) => new AgentVoiceSession({ appServer: {}, call: { callId: "c", direction: "outgoing", transcript: [] }, runtimeDir: "/nonexistent", agentService: {}, control: {}, agentId: "a", log, labelAnswer, labelTimeoutMs: 40 });
  const unsure = { kind: "human", confident: false, why: "a person's greeting", heard: "thanks for calling the riverside office where we care about every single one of our patients today" };
  const asked = [];
  assert.deepEqual(await make(async (w) => { asked.push(w); return "ivr"; })._labelled(unsure), { ...unsure, kind: "ivr", confident: true, why: "a person's greeting; the model says ivr" });
  assert.equal(asked[0], unsure.heard);
  assert.equal((await make(async () => "maybe")._labelled(unsure)).kind, "human");
  assert.equal((await make(() => new Promise(() => {}))._labelled(unsure)).kind, "human", "a slow model is not waited for");
  assert.equal((await make(async () => { throw new Error("offline"); })._labelled(unsure)).kind, "human");
  const sure = { kind: "voicemail", confident: true, why: "a voicemail greeting", heard: "leave a message" };
  let called = false;
  assert.equal(await make(async () => { called = true; return "human"; })._labelled(sure), sure);
  assert.equal(called, false, "a confident answer is not second-guessed");
});

test("regression: a calls.db from before P1 gets the outcome columns, so outcomes are stored", async () => {
  const { default: VoipDatabase } = await import("../src/server/voip/VoipDatabase.js");
  const { DatabaseSync } = await import("node:sqlite");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-calls-db-"));
  const old = new DatabaseSync(path.join(dir, "calls.db"));
  old.exec("CREATE TABLE call_outcomes (call_id TEXT PRIMARY KEY, account_id TEXT, direction TEXT NOT NULL, peer_uri TEXT, normalized_peer TEXT, initiator_thread_id TEXT, intent TEXT, status TEXT NOT NULL, summary TEXT, facts_json TEXT, handoffs_json TEXT, assistant_seconds INTEGER NOT NULL DEFAULT 0, duration_seconds INTEGER NOT NULL DEFAULT 0, started_at TEXT NOT NULL, ended_at TEXT);");
  old.close();
  const db = new VoipDatabase({ baseDir: dir });
  try {
    await db.init();
    await db.saveOutcome({ callId: "c1", direction: "outgoing", status: "achieved", commitments: ["Tue 10:30"], brief: { objective: "Book" }, startedAt: new Date().toISOString() }, [{ speaker: "assistant", text: "Hi" }]);
    const stored = await db.getOutcome("c1");
    assert.equal(stored.status, "achieved");
    assert.deepEqual(stored.commitments, ["Tue 10:30"]);
    assert.equal(stored.brief.objective, "Book");
  } finally { await db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("regression: the call agent of an answered outgoing call opens as the session's user (no request context there)", async () => {
  const account = { id: "account-0", providerId: "sip-voip", label: "Line", username: "1000", services: { voip: { enabled: true } }, agentAccess: { enabled: true, services: ["voip"] }, config: { server: "pbx.example.test", transport: "TLS" } };
  const userAccounts = { listAccounts: () => [account], getCredentials: () => ({ server: "pbx.example.test", username: "1000", password: "x", transport: "TLS" }) };
  const control = { connect: async () => {}, disconnect() {}, invoke: async (c) => (c.startsWith("dialdir ") ? "call id: native-1" : "ok") };
  const database = { init: async () => {}, close() {}, saveCall() {}, history: () => ({ total: 0, calls: [] }), clear() {}, saveOutcome: async () => {}, assistantUsageSince: async () => ({ assistantSecondsToday: 0, attemptsToNumberToday: 0 }), sweep: async () => {} };
  let asOwner = false;
  const agentService = { deliverCallSummary: async () => {}, _runAsOwner: async (fn) => { asOwner = true; try { return await fn(); } finally { asOwner = false; } } };
  const services = { UserAccountService: userAccounts, OSNotificationService: { addNotification: async () => {}, dismissNotification() {} }, AIAgentService: agentService };
  const service = new VoipService({ io: { emit() {}, on() {}, off() {} }, getService: (n) => services[n] || null }, { control, database, clock: () => new Date("2026-12-14T18:00:00Z"), planSleep: async () => {}, planGapSec: 0 });
  Object.assign(service, { userAccounts, notifications: services.OSNotificationService, agentService });
  const opened = [];
  const original = AgentVoiceSession.prototype.open;
  AgentVoiceSession.prototype.open = async function () { opened.push(asOwner); };
  try {
    const { normalizeBrief } = await import("../src/server/voip/CallBrief.js");
    const { brief } = normalizeBrief({ target: "sip:reception@clinic.example.test", objective: "Book Tuesday" });
    const placed = await service.assistantDial({ brief, accountId: "account-0", threadId: "thread-1" });
    const call = service.getCall(placed.callId);
    await service._handleBaresipEvent({ type: "CALL_ESTABLISHED", payload: { id: call.baresipCallId || "native-1", peeruri: call.peerUri, direction: "outgoing" } });
    for (let i = 0; i < 100 && !opened.length; i++) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(opened, [true]);
  } finally { AgentVoiceSession.prototype.open = original; }
});

test("regression: a slow ringing event that finishes after the answer does not erase it (a talked call is not 'no answer')", async () => {
  const control = { connect: async () => {}, disconnect() {}, invoke: async (c) => (c.startsWith("dialdir ") ? "call id: native-1" : "ok") };
  const database = { init: async () => {}, close() {}, saveCall() {}, history: () => ({ total: 0, calls: [] }), clear() {}, saveOutcome: async () => {}, assistantUsageSince: async () => ({ assistantSecondsToday: 0, attemptsToNumberToday: 0 }), sweep: async () => {} };
  const service = new VoipService({ io: { emit() {}, on() {}, off() {} }, getService: () => null }, { control, database });
  const peeruri = "sip:clinic@192.0.2.10:5090";
  service.calls.set("c1", { callId: "c1", baresipCallId: "n1", state: "DIALING", direction: "outgoing", peerUri: peeruri, mediaOwner: "human", createdAt: new Date().toISOString() });
  service.baresipCallIds.set("n1", "c1");
  let release;
  const slow = new Promise((r) => { release = r; });
  let lookups = 0;
  service._resolveContact = async () => { lookups += 1; if (lookups === 1) await slow; return null; };
  const ringing = service._handleBaresipEvent({ type: "CALL_RINGING", payload: { id: "n1", peeruri, direction: "outgoing" } });
  await service._handleBaresipEvent({ type: "CALL_ESTABLISHED", payload: { id: "n1", peeruri, direction: "outgoing" } });
  assert.equal(service.getCall("c1").state, "ESTABLISHED");
  release();
  await ringing;
  const call = service.getCall("c1");
  assert.equal(call.state, "ESTABLISHED", "the late ringing event does not move the call back");
  assert.ok(call.establishedAt, "the answer time is kept");
});

test("regression: on a phone call the far end's words that repeat the Assistant's are theirs, not echo", async () => {
  const { CustomRealtimeVoiceEngine } = await import("../src/server/core/voice/engines/CustomRealtimeVoiceEngine.js");
  const rig = (context) => {
    const engine = new CustomRealtimeVoiceEngine({}, context);
    engine.log = log;
    let callbacks = null;
    const heard = [];
    engine.on("transcript", (t) => { if (t.speaker === "user") heard.push(t.text); });
    engine._flushUserTurn = () => {};
    engine.stopSpeaking = () => {};
    engine.aiInfManager = { async startLiveTranscription(_m, opts) { callbacks = opts.callbacks; return { sendAudio() {}, close() {} }; } };
    return { engine, heard, hear: (d) => callbacks.onTranscript(d), open: () => engine._openSTT() };
  };
  for (const [context, expected] of [[{ mode: "phoneCall" }, ["Tuesday, 10:30 it is."]], [{}, []]]) {
    const { engine, heard, hear, open } = rig(context);
    await open();
    const now = Date.now();
    engine._sttClock = [[0, now - 3000]];
    engine._sttAudioSec = 3;
    engine._botAudioSpans = [[now - 2500, now + 3000]];
    engine._botAudioUntil = now + 3000;
    engine.botSpeaking = true;
    engine._speak({ muted: false, segment: { queue: { push() {} } }, spokenChars: 0 }, "Tuesday at 10:30 works, please book it.");
    hear({ text: "Tuesday, 10:30 it is.", isFinal: true, speechFinal: false, start: 0.6, duration: 1.4 });
    assert.deepEqual(heard, expected, context.mode ? "a call keeps the other side's words" : "the desktop still drops its own echo");
    clearTimeout(engine.speechFinalTimer);
    engine.isStopped = true;
  }
});

test("regression: words heard during the disclosure neither cut it nor start a reply; they are passed on after it", async () => {
  const { normalizeBrief } = await import("../src/server/voip/CallBrief.js");
  const { brief } = normalizeBrief({ target: "sip:reception@clinic.example.test", objective: "Book Tuesday" });
  let gate = null;
  const said = [];
  const told = [];
  let flushes = 0;
  const engine = Object.assign(new (await import("node:events")).EventEmitter(), {
    inputSampleRate: 16000, begun: 0,
    protectedWhileSaying: null,
    setTurnGate(fn) { gate = fn; }, setSpeechFilter() {}, setSpeechProtected(on) { this.protectedNow = on; },
    async sayFixed(text) {
      this.protectedWhileSaying = this.protectedNow;
      // The late greeting arrives while the disclosure plays, and the engine's barge-in stops speech.
      const held = gate ? gate("Good morning, Riverside clinic.") === false : false;
      this.emit("speech_stopped");
      said.push({ text, held });
    },
    systemTurn(text) { told.push(text); }, beginOutboundCall() { this.begun += 1; }, writeAudioFrame() {},
  });
  const session = new AgentVoiceSession({
    appServer: {}, call: { callId: "c1", baresipCallId: "n1", direction: "outgoing", brief, intent: brief.objective, transcript: [] }, runtimeDir: "/nonexistent",
    agentService: {}, control: { invoke: async () => { flushes += 1; return "ok"; } }, agentId: "a", log, disclosure: "Hi, this is Sam's AI assistant.", answerListenMs: 20,
  });
  session.engine = engine;
  session._wireEngine();
  await session._begin();
  assert.deepEqual(said, [{ text: "Hi, this is Sam's AI assistant.", held: true }], "the greeting was held, not answered over the disclosure");
  assert.equal(flushes, 0, "the disclosure's audio is not flushed");
  assert.equal(engine.protectedWhileSaying, true, "barge-in is off while it is said");
  assert.equal(engine.protectedNow, false, "and on again after");
  assert.equal(engine.begun, 1);
  assert.match(told.join(" "), /They answered: "Good morning, Riverside clinic\."/u);
});

test("regression: one call gets one agent session, even when the answer is seen twice at once", async () => {
  const account = { id: "account-0", providerId: "sip-voip", label: "Line", username: "1000", services: { voip: { enabled: true } }, agentAccess: { enabled: true, services: ["voip"] }, config: { server: "pbx.example.test", transport: "TLS" } };
  const userAccounts = { listAccounts: () => [account], getCredentials: () => ({ server: "pbx.example.test", username: "1000", password: "x", transport: "TLS" }) };
  const control = { connect: async () => {}, disconnect() {}, invoke: async (c) => (c.startsWith("dialdir ") ? "call id: native-1" : "ok") };
  const database = { init: async () => {}, close() {}, saveCall() {}, history: () => ({ total: 0, calls: [] }), clear() {}, saveOutcome: async () => {}, assistantUsageSince: async () => ({ assistantSecondsToday: 0, attemptsToNumberToday: 0 }), sweep: async () => {} };
  const agentService = { deliverCallSummary: async () => {} };
  const services = { UserAccountService: userAccounts, OSNotificationService: { addNotification: async () => {}, dismissNotification() {} }, AIAgentService: agentService };
  const service = new VoipService({ io: { emit() {}, on() {}, off() {} }, getService: (n) => services[n] || null }, { control, database, planSleep: async () => {}, planGapSec: 0 });
  Object.assign(service, { userAccounts, notifications: services.OSNotificationService, agentService });
  let opened = 0;
  const original = AgentVoiceSession.prototype.open;
  AgentVoiceSession.prototype.open = async function () { opened += 1; };
  try {
    const { normalizeBrief } = await import("../src/server/voip/CallBrief.js");
    const { brief } = normalizeBrief({ target: "sip:reception@clinic.example.test", objective: "Book Tuesday" });
    const placed = await service.assistantDial({ brief, accountId: "account-0", threadId: "thread-1" });
    const call = service.getCall(placed.callId);
    const id = call.baresipCallId || "native-1";
    await Promise.all([
      service._handleBaresipEvent({ type: "CALL_RINGING", payload: { id, peeruri: call.peerUri, direction: "outgoing" } }),
      service._handleBaresipEvent({ type: "CALL_ESTABLISHED", payload: { id, peeruri: call.peerUri, direction: "outgoing" } }),
      service.attachAgent(placed.callId),
    ]);
    for (let i = 0; i < 50; i++) await new Promise((r) => setTimeout(r, 5));
    assert.equal(opened, 1);
  } finally { AgentVoiceSession.prototype.open = original; }
});

test("regression: the answer is decided on words that come late: a voicemail greeting is not taken for a person", async () => {
  let gate = null;
  const engine = { inputSampleRate: 16000, setTurnGate(fn) { gate = fn; }, writeAudioFrame() {} };
  const session = new AgentVoiceSession({ appServer: {}, call: { callId: "c", direction: "outgoing", transcript: [] }, runtimeDir: "/nonexistent", agentService: {}, control: {}, agentId: "a", log, answerListenMs: 40 });
  session.engine = engine;
  session.sampleRate = 16000;
  const loud = Buffer.alloc(640);
  for (let i = 0; i < 320; i++) loud.writeInt16LE(i % 2 ? 9000 : -9000, i * 2);
  const talking = setInterval(() => session._receiveRemoteAudio(loud), 20);
  try {
    const listening = session._listenForAnswer();
    await new Promise((r) => setTimeout(r, 150)); // past answerListenMs: sound, no words yet
    gate("Hi. You've reached Riverside Clinic.");
    await new Promise((r) => setTimeout(r, 150)); // unsure, and the line is still talking
    gate("Please leave a message after the tone.");
    const answer = await listening;
    assert.equal(answer.kind, "voicemail");
    assert.match(answer.heard, /reached Riverside Clinic\. Please leave a message/u);
  } finally { clearInterval(talking); }
  // Silence: still decided at answerListenMs, as a person.
  const quiet = new AgentVoiceSession({ appServer: {}, call: { callId: "d", direction: "outgoing", transcript: [] }, runtimeDir: "/nonexistent", agentService: {}, control: {}, agentId: "a", log, answerListenMs: 40 });
  quiet.engine = { inputSampleRate: 16000, setTurnGate() {}, writeAudioFrame() {} };
  const started = Date.now();
  assert.equal((await quiet._listenForAnswer()).kind, "human");
  assert.ok(Date.now() - started < 1000);
});

test("regression: a call hung up on before its report gets its outcome from the transcript, not 'partial'", async () => {
  const run = async (reply) => {
    const account = { id: "account-0", providerId: "sip-voip", label: "Line", username: "1000", services: { voip: { enabled: true } }, agentAccess: { enabled: true, services: ["voip"] }, config: { server: "pbx.example.test", transport: "TLS" } };
    const userAccounts = { listAccounts: () => [account], getCredentials: () => ({ server: "pbx.example.test", username: "1000", password: "x", transport: "TLS" }) };
    const control = { connect: async () => {}, disconnect() {}, invoke: async (c) => (c.startsWith("dialdir ") ? "call id: native-1" : "ok") };
    const saved = [];
    const database = { init: async () => {}, close() {}, saveCall() {}, history: () => ({ total: 0, calls: [] }), clear() {}, saveOutcome: async (o) => { saved.push(o); }, assistantUsageSince: async () => ({ assistantSecondsToday: 0, attemptsToNumberToday: 0 }), sweep: async () => {} };
    const asked = [];
    const agentService = { deliverCallSummary: async () => {}, reportCallFromTranscript: async (brief, transcript) => { asked.push({ brief, transcript }); return reply; } };
    const services = { UserAccountService: userAccounts, OSNotificationService: { addNotification: async () => {}, dismissNotification() {} }, AIAgentService: agentService };
    const service = new VoipService({ io: { emit() {}, on() {}, off() {} }, getService: (n) => services[n] || null }, { control, database, planSleep: async () => {}, planGapSec: 0 });
    Object.assign(service, { userAccounts, notifications: services.OSNotificationService, agentService });
    service.attachAgent = async () => {};
    const { normalizeBrief } = await import("../src/server/voip/CallBrief.js");
    const { brief } = normalizeBrief({ target: "sip:reception@clinic.example.test", objective: "Book Tuesday morning" });
    const placed = await service.assistantDial({ brief, accountId: "account-0", threadId: "thread-1" });
    const call = service.calls.get(placed.callId);
    const id = call.baresipCallId || "native-1";
    await service._handleBaresipEvent({ type: "CALL_ESTABLISHED", payload: { id, peeruri: call.peerUri, direction: "outgoing" } });
    service.calls.get(placed.callId).assistantInvolved = true;
    service.calls.get(placed.callId).transcript = [{ speaker: "assistant", text: "Tuesday at 10:30, please." }, { speaker: "user", text: "Tuesday at 10:30 it is. Your reference is 55821. Bye." }];
    await service._handleBaresipEvent({ type: "CALL_CLOSED", payload: { id, peeruri: call.peerUri, param: "Connection reset by peer" } });
    for (let i = 0; i < 100 && !saved.length; i++) await new Promise((r) => setTimeout(r, 10));
    return { saved, asked };
  };
  const good = await run('{"status":"achieved","summary":"Booked Tuesday 10:30.","facts":[{"label":"Reference","value":"55821"}],"commitments":["Tuesday 10:30"]}');
  assert.equal(good.saved[0].status, "achieved");
  assert.deepEqual(good.saved[0].facts, [{ label: "Reference", value: "55821" }]);
  assert.match(good.asked[0].transcript.at(-1).text, /55821/u);
  const bad = await run("I think it went fine");
  assert.equal(bad.saved[0].status, "partial", "an unreadable reply keeps the honest 'no report'");
});

// A message cut short ("call Da") matched a contact by the start of its name, and the brief went
// ahead with that contact (simulator run on default, 2026-12-12): such a call is asked about first.
test("a contact named only by the start of its name is asked about before any call card", () => {
  const dana = { contactId: "c1", label: "Dana Whitlock", number: "+15550111" };
  assert.equal(prefixOnlyContact(dana, "call Da"), true);
  assert.equal(prefixOnlyContact(dana, "call Whit about Friday"), true);
  assert.equal(prefixOnlyContact(dana, "call Dana about Friday"), false, "a whole word of the name");
  assert.equal(prefixOnlyContact(dana, "call +1 555 0111"), false, "the number itself");
  assert.equal(prefixOnlyContact(dana, "call the clinic"), false, "no part of the name at all");
  assert.equal(prefixOnlyContact({ ...dana, confirmed: true }, "call Da"), false, "confirmed by the person");

  const contactOf = (n) => (n === "+15550111" ? { contactId: "c1", label: "Dana Whitlock" } : null);
  const args = { action: "plan", calls: [{ target: "+15550111", objective: "Ask about Friday" }] };
  const refused = prepareCallPlan(args, { said: "call Da", contactOf });
  assert.equal(refused.ok, false);
  assert.match(refused.errors[0], /only part of a name; ask whether they mean Dana Whitlock/u);
  assert.equal(prepareCallPlan(args, { said: "call Dana", contactOf }).ok, true);
  assert.equal(prepareCallPlan({ action: "plan", calls: [{ target: { number: "+15550111", confirmed: true }, objective: "Ask about Friday" }] }, { said: "yes", contactOf }).ok, true);

  // the permission decision: no approval card for the guessed contact; the tool says what to ask
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, { chat: async () => ({}) }, log);
  loop.policyByThread.set("t1", { mode: "auto", profile: { id: "default", rules: [] } });
  loop.toolRegistry.callContactOf = contactOf;
  assert.equal(loop._decide("phone_call", args, { threadId: "t1", userText: "call Da" }).decision, "allow");
  assert.equal(loop._decide("phone_call", args, { threadId: "t1", userText: "call Dana" }).decision, "ask");
});

test("a call turn near its step budget is told to speak only to the other party, never to hand off", () => {
  const onCall = wrapUpPlan({ voiceMode: true, onCall: true, maxIterations: 12 });
  assert.equal(onCall.at, 9);
  assert.doesNotMatch(onCall.note, /agent spawn|background agent/u);
  assert.match(onCall.note, /only your next line to the other party/u);
  assert.equal(wrapUpPlan({ voiceMode: true, maxIterations: 12 }).note, VOICE_WRAP_UP_NOTE, "a voice conversation keeps its hand-off note");
});
