// Assistant phone calls P0 (design project/docs/architecture/design/subsystems/voip/
// assistant-phone-calls.md §2.1): the defects in the phone agent's foundations, each pinned by a
// test that fails on the code before the fix. No phone number is written here: the dial-policy
// cases build their numbers at run time from libphonenumber's own example data.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { getCountryCallingCode, getExampleNumber, parsePhoneNumberFromString } from "libphonenumber-js/max";
import mobileExamples from "libphonenumber-js/examples.mobile.json";
import VoipService from "../src/server/services/VoipService.js";
import VoipDatabase from "../src/server/voip/VoipDatabase.js";
import AgentVoiceSession from "../src/server/voip/AgentVoiceSession.js";
import { PcmResampler } from "../src/server/voip/PcmResampler.js";
import { calleeZones, checkAssistantDial, classifyTarget, loadCountryZones } from "../src/server/voip/DialPolicy.js";
import { disclosureLine, personName } from "../src/server/voip/CallDisclosure.js";
import { AgentToolRegistry } from "../src/server/ai/tools/AgentToolRegistry.js";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";

const log = { info() {}, warn() {}, error() {}, debug() {} };
const example = (country) => getExampleNumber(country, mobileExamples).number;
/** A number of one type in a country, found at run time (never written in the repo). */
function numberOfType(country, type) {
  const cc = getCountryCallingCode(country);
  const length = getExampleNumber(country, mobileExamples).nationalNumber.length;
  for (let i = 0; i < 200000; i++) {
    const national = `9${String(Math.floor(Math.random() * 10 ** (length - 1))).padStart(length - 1, "0")}`;
    const phone = parsePhoneNumberFromString(`+${cc}${national}`);
    if (phone?.getType() === type) return phone.number;
  }
  throw new Error(`no ${type} number found for ${country}`);
}

// --- dial policy (design §8.2) ---

test("the Assistant never dials emergency numbers, short codes or premium numbers", async () => {
  const zones = await loadCountryZones();
  const noon = new Date("2026-12-14T06:30:00Z"); // 12:00 in India
  const line = { callerIdNumber: example("IN"), now: noon, zones };
  for (const target of ["112", "911", "100", "108", "sip:112@pbx.example.test"]) {
    assert.equal((await checkAssistantDial(target, line)).code, "EMERGENCY_NUMBER", target);
  }
  assert.equal((await checkAssistantDial("12345", line)).code, "SHORT_CODE");
  assert.equal((await checkAssistantDial(numberOfType("GB", "PREMIUM_RATE"), { ...line, config: { agentAllowInternational: true } })).code, "PREMIUM_NUMBER");
  assert.equal((await checkAssistantDial("777", { ...line, config: { emergencyNumbers: ["777"] } })).code, "EMERGENCY_NUMBER", "the line's own local set");
  // A SIP address that is not a number (the loopback simulator) is not on the phone network.
  assert.equal((await checkAssistantDial("sip:reception@127.0.0.1", line)).allowed, true);
});

test("international numbers only when the line allows them", async () => {
  const zones = await loadCountryZones();
  const now = new Date("2026-12-14T18:00:00Z"); // 13:00 US Eastern, 23:30 India
  const line = { callerIdNumber: example("IN"), now, zones };
  assert.equal((await checkAssistantDial(example("US"), line)).code, "INTERNATIONAL");
  const allowed = await checkAssistantDial(example("US"), { ...line, config: { agentAllowInternational: true } });
  assert.equal(allowed.allowed, true, JSON.stringify(allowed));
  assert.equal(classifyTarget(example("US"), { region: "IN" }).country, "US");
});

test("callee-local calling hours (08:00-21:00 by default)", async () => {
  const zones = await loadCountryZones();
  const line = { callerIdNumber: example("IN"), zones };
  assert.equal((await checkAssistantDial(example("IN"), { ...line, now: new Date("2026-12-14T17:30:00Z") })).code, "OUTSIDE_CALLING_HOURS", "23:00 in India");
  assert.equal((await checkAssistantDial(example("IN"), { ...line, now: new Date("2026-12-14T06:30:00Z") })).allowed, true, "12:00 in India");
  assert.equal((await checkAssistantDial(example("IN"), { ...line, now: new Date("2026-12-14T17:30:00Z"), config: { agentCallingHours: { start: "08:00", end: "23:30" } } })).allowed, true, "the line's own hours");
  // A country of several zones is checked in its main ones (Eastern to Pacific for the US).
  const us = calleeZones("US", zones, new Date("2026-12-14T18:00:00Z"));
  assert.ok(us.includes("America/New_York") && us.includes("America/Los_Angeles") && !us.includes("Pacific/Honolulu"), us.join(","));
});

test("minute caps and attempts to one number per day", async () => {
  const zones = await loadCountryZones();
  const line = { callerIdNumber: example("IN"), now: new Date("2026-12-14T06:30:00Z"), zones };
  assert.equal((await checkAssistantDial(example("IN"), { ...line, usage: { attemptsToNumberToday: 2 } })).code, "ATTEMPTS_TODAY");
  assert.equal((await checkAssistantDial(example("IN"), { ...line, usage: { assistantSecondsToday: 3600 } })).code, "DAILY_MINUTES");
  assert.equal((await checkAssistantDial(example("IN"), line)).limitSeconds, 600, "the per-call cap");
  assert.equal((await checkAssistantDial(example("IN"), { ...line, usage: { assistantSecondsToday: 3400 } })).limitSeconds, 200, "what is left of today's minutes");
});

// --- VoipService ---

function voipFixture({ agentService = null, config = {} } = {}) {
  const account = { id: "account-0", providerId: "sip-voip", label: "Line", username: "1000", services: { voip: { enabled: true } }, agentAccess: { enabled: true, services: ["voip"] }, config: { server: "pbx.example.test", transport: "TLS", ...config } };
  const userAccounts = { listAccounts: () => [account], getCredentials: () => ({ server: "pbx.example.test", username: "1000", password: "x", transport: "TLS" }) };
  const commands = [];
  const control = { connect: async () => {}, disconnect() {}, invoke: async (command) => { commands.push(command); return command.startsWith("dialdir ") ? "call id: native-1" : "ok"; } };
  const saved = [];
  const database = { init: async () => {}, close() {}, saveCall() {}, history: () => ({ total: 0, calls: [] }), clear() {}, saveOutcome: async (outcome, transcript) => { saved.push({ outcome, transcript }); }, assistantUsageSince: async () => ({ assistantSecondsToday: 0, attemptsToNumberToday: 0 }), sweep: async () => {} };
  const notifications = { added: [], dismissed: [], addNotification: async (n) => { notifications.added.push(n); }, dismissNotification: (id) => notifications.dismissed.push(id) };
  const services = { UserAccountService: userAccounts, OSNotificationService: notifications, AIAgentService: agentService };
  const service = new VoipService({ io: { emit() {}, on() {}, off() {} }, getService: (name) => services[name] || null }, { control, database, clock: () => new Date("2026-12-14T18:00:00Z") });
  service.userAccounts = userAccounts;
  service.notifications = notifications;
  service.agentService = agentService;
  return { service, commands, saved, notifications, account };
}

test("VoipService refuses an emergency number for the Assistant and never sends it to the engine; the person can still dial it", async () => {
  const { service, commands } = voipFixture();
  await assert.rejects(() => service.dial({ target: "112", accountId: "account-0", mediaOwner: "agent", agentId: "a" }), (e) => e.code === "EMERGENCY_NUMBER");
  assert.equal(commands.filter((c) => c.startsWith("dialdir")).length, 0);
  await service.dial({ target: "112", accountId: "account-0" });
  assert.equal(commands.filter((c) => c.startsWith("dialdir")).length, 1, "a human call is not limited");
});

/** A stand-in for the Assistant's media session (the engine is not under test here). */
const fakeSession = () => ({ closed: 0, agentId: "a", close: async function () { this.closed += 1; }, instruct() {}, hold: () => new Promise(() => {}), release() {}, flushTx() {} });

test("takeover sends no summary; the real end sends exactly one, and stores the outcome", async () => {
  const summaries = [];
  const { service, saved } = voipFixture({ agentService: { deliverCallSummary: async (s) => { summaries.push(s); } } });
  const { callId } = await service.dial({ target: "sip:clinic@pbx.example.test", accountId: "account-0", mediaOwner: "agent", agentId: "a", intent: "Book Tuesday", initiatorThreadId: "thread-1" });
  const call = service.calls.get(callId);
  call.state = "ESTABLISHED"; call.establishedAt = new Date().toISOString();
  service.agentSessions.set(callId, fakeSession()); call.agentAttachedAt = Date.now();
  call.transcript.push({ speaker: "assistant", text: "Hi, this is an AI assistant." });

  await service.detachAgent(callId); // the person takes over
  assert.equal(summaries.length, 0, "the call goes on: nothing is reported");
  assert.deepEqual(call.handoffs.map((h) => h.to), ["person"]);

  await service.hangup(callId);
  await service._handleBaresipEvent({ type: "CALL_CLOSED", payload: { id: "native-1" } }); // a late close event
  await new Promise((r) => setImmediate(r));
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].outcome, "handed-to-person");
  assert.match(summaries[0].content, /You took the call over/);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].outcome.status, "handed-to-person");
  assert.equal(saved[0].transcript[0].text, "Hi, this is an AI assistant.");
});

test("a call the Assistant answered (no initiating conversation) is still stored with its transcript", async () => {
  const { service, saved } = voipFixture({ agentService: { deliverCallSummary: async () => { throw new Error("no thread to report to"); } }, config: { agentIncomingPolicy: "agent-auto" } });
  service.accountIdentities.set("account-0", { username: "1000", inboundUsers: ["1000"] });
  await service._handleBaresipEvent({ type: "CALL_INCOMING", payload: { id: "native-in", direction: "incoming", accountaor: "sip:1000@pbx.example.test", peeruri: "sip:caller@example.test" } });
  const call = service.listCalls()[0];
  const live = service.calls.get(call.callId);
  live.state = "ESTABLISHED"; live.establishedAt = new Date().toISOString();
  service.agentSessions.set(call.callId, fakeSession()); live.assistantInvolved = true; live.agentAttachedAt = Date.now() - 5000;
  live.transcript.push({ speaker: "user", text: "Please tell them I called." });
  await service._handleBaresipEvent({ type: "CALL_CLOSED", payload: { id: "native-in" } });
  await new Promise((r) => setImmediate(r));
  assert.equal(saved.length, 1);
  assert.equal(saved[0].outcome.direction, "incoming");
  assert.ok(saved[0].outcome.assistantSeconds >= 4);
  assert.equal(saved[0].transcript[0].text, "Please tell them I called.");
});

test("handoff and consult reach the person's notifications; their answer goes back to the call agent", async () => {
  const { service, notifications } = voipFixture();
  const { callId } = await service.dial({ target: "sip:clinic@pbx.example.test", accountId: "account-0", mediaOwner: "agent", agentId: "a", intent: "x" });
  const released = [];
  service.agentSessions.set(callId, { ...fakeSession(), release: (reason, opts) => released.push({ reason, ...opts }) });
  await service.requestHandoff(callId, "They want to speak to you");
  assert.deepEqual(notifications.added.at(-1).actions.map((a) => a.rpc), ["VoipRpc.detachAgent", "VoipRpc.hangup"]);
  await service.consult(callId, "Accept Wednesday?", { options: ["Accept", "Decline"] });
  assert.deepEqual(notifications.added.at(-1).actions.map((a) => a.label), ["Accept", "Decline", "Take over"]);
  service.answerConsult(callId, "Accept");
  assert.equal(released[0].reason, "answered");
  assert.match(released[0].instruction, /answered your question \("Accept Wednesday\?"\): "Accept"/u);
  assert.throws(() => service.answerConsult(callId, "again"), /not waiting/u);
});

// --- in-call commands: callId from the thread, never an approval card (defects 1, 2) ---

test("call hangup / call digits on a voip-<id> thread act on that call, with no callId given", async () => {
  const done = [];
  const voip = { hangup: async (id) => { done.push(["hangup", id]); return { success: true }; }, sendDtmf: async (id, d) => { done.push(["dtmf", id, d]); return { success: true }; } };
  const tools = new AgentToolRegistry({ getService: async (n) => (n === "VoipService" ? voip : null) }, log);
  const scope = { threadId: "voip-call-7" };
  const registry = createCommandRegistry();
  for (const cmd of ["call hangup", "call digits 1#"]) {
    const op = (await registry.resolve({ cmd }, scope)).ops[0];
    assert.equal(op.tool, "phone_call");
    assert.equal((await tools.execute(op.tool, op.args, scope)).ok, true, cmd);
  }
  assert.deepEqual(done, [["hangup", "call-7"], ["dtmf", "call-7", "1#"]]);
  assert.match((await tools.execute("phone_call", { action: "hangup", callId: "other-call" }, scope)).error, /only act on that call/u);
  assert.match((await tools.execute("phone_call", { action: "wait" }, { threadId: "t1" })).error, /only works on a call's own thread/u);
});

test("the call agent's own call never asks for approval; another conversation still does", () => {
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, { chat: async () => ({}) }, log);
  for (const action of ["hangup", "dtmf", "wait", "handoff", "consult", "report"]) {
    assert.equal(loop._decide("phone_call", { action }, { threadId: "voip-call-7" }).decision, "allow", action);
  }
  assert.notEqual(loop._decide("phone_call", { action: "hangup", callId: "other" }, { threadId: "voip-call-7" }).decision, "allow");
  assert.notEqual(loop._decide("phone_call", { action: "dial", target: "+15550101", intent: "y" }, { threadId: "t1" }).decision, "allow");
});

// --- media path: resampler, no sync I/O per frame, paced TX (defects 6, 7, 8) ---

function tone(hz, rate, ms, amplitude = 10000) {
  const n = Math.round((rate * ms) / 1000);
  const b = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(amplitude * Math.sin((2 * Math.PI * hz * i) / rate)), i * 2);
  return b;
}
const rms = (b) => { let s = 0; const n = b.length / 2; for (let i = 0; i < n; i++) s += b.readInt16LE(i * 2) ** 2; return Math.sqrt(s / n); };

test("48 kHz to 16 kHz does not alias: a 12 kHz tone is filtered out, speech-band audio kept", () => {
  const out = [];
  const resampler = new PcmResampler(48000, 16000);
  const input = tone(12000, 48000, 400);
  for (let o = 0; o < input.length; o += 1920) out.push(resampler.process(input.subarray(o, o + 1920)));
  const high = Buffer.concat(out).subarray(400); // past the filter's start-up
  assert.ok(rms(high) < 200, `12 kHz folded into the speech band at RMS ${rms(high).toFixed(0)}`);
  const keep = new PcmResampler(48000, 16000);
  const speech = Buffer.concat([0, 1, 2, 3, 4].map(() => keep.process(tone(1000, 48000, 20)))).subarray(400);
  assert.ok(Math.abs(rms(speech) / 7071 - 1) < 0.1, `1 kHz kept at RMS ${rms(speech).toFixed(0)}`);
  assert.equal(Buffer.concat(out).length, (input.length / 3) | 0, "one third of the samples, across frames");
});

test("the frame path does no synchronous file I/O", () => {
  const session = new AgentVoiceSession({ appServer: {}, call: { callId: "c1", baresipCallId: "n1" }, runtimeDir: "/tmp", agentService: {}, control: { invoke: async () => "ok" }, agentId: "a", log });
  const frames = [];
  session.engine = { inputSampleRate: 16000, writeAudioFrame: (f) => frames.push(f) };
  const calls = [];
  const original = { existsSync: fs.existsSync, readFileSync: fs.readFileSync, statSync: fs.statSync };
  for (const name of Object.keys(original)) fs[name] = (...a) => { calls.push(name); return original[name](...a); };
  try { for (let i = 0; i < 50; i++) session._receiveRemoteAudio(Buffer.alloc(1920)); }
  finally { Object.assign(fs, original); }
  assert.deepEqual(calls, []);
  assert.equal(frames.length, 50);
});

test("the Assistant's audio is written at most ~100 ms ahead, and an interrupt drops the rest", async () => {
  const commands = [];
  const session = new AgentVoiceSession({ appServer: {}, call: { callId: "c1", baresipCallId: "n1" }, runtimeDir: "/tmp", agentService: {}, control: { invoke: async (c) => { commands.push(c); return "ok"; } }, agentId: "a", log });
  const written = [];
  session.tx = { write: (b) => { written.push(b.length); return true; }, destroy() {} };
  session.engine = { outputSampleRate: 48000, stop: async () => {}, removeAllListeners() {} };
  await session._writeEngineAudio(Buffer.alloc(96000)); // one second at 48 kHz
  const ahead = written.reduce((a, b) => a + b, 0) / 96; // ms
  assert.ok(ahead <= 120, `${ahead} ms written into the FIFO at once`);
  session.flushTx();
  assert.equal(session._txQueuedBytes, 0);
  assert.ok(commands.includes("appmage_media_flush n1"));
  await session.close({ restoreHuman: false });
});

// --- disclosure (design §7.1) ---

test("the opening line says it is an AI assistant, and that the call is transcribed", () => {
  assert.equal(personName({ addressAs: { mode: "name" }, user: { username: "sam", gecos: "Sam Rivera,,," } }), "Sam");
  assert.equal(personName({ addressAs: { mode: "nickname", nickname: "Boss" }, user: { username: "sam" } }), "Boss");
  assert.equal(personName({ addressAs: { mode: "none" }, user: { username: "sam" } }), null);
  assert.equal(disclosureLine({ entry: "outgoing", name: "Sam", transcribed: true }), "Hi, this is Sam's AI assistant, calling on their behalf. This call is transcribed for Sam.");
  assert.match(disclosureLine({ entry: "incoming", name: "Sam" }), /^Hi, you've reached Sam\. I'm their AI assistant\. Who's calling, please\?$/u);
  assert.match(disclosureLine({ entry: "takeover", name: null }), /an AI assistant\. I'll take it from here\./u);
  assert.equal(disclosureLine({ setting: "off" }), null);
});

test("the disclosure is said before the call agent's first turn", async () => {
  const order = [];
  const session = new AgentVoiceSession({ appServer: {}, call: { callId: "c1", baresipCallId: "n1", direction: "outgoing", intent: "Book Tuesday" }, runtimeDir: "/tmp", agentService: {}, control: { invoke: async () => "ok" }, agentId: "a", log, disclosure: "Hi, this is Sam's AI assistant." });
  session.engine = Object.assign(new EventEmitter(), { sayFixed: async (t) => { order.push(`say:${t}`); }, beginOutboundCall: () => order.push("objective") });
  await session._begin();
  assert.deepEqual(order, ["say:Hi, this is Sam's AI assistant.", "objective"]);
});

// --- persistence and retention (design §8.4) ---

test("outcomes and transcripts are stored and swept after 30 days", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-voip-db-"));
  const db = new VoipDatabase({ baseDir: dir });
  t.after(async () => { await db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  await db.init();
  const old = new Date(Date.now() - 31 * 86_400_000).toISOString();
  await db.saveOutcome({ callId: "old", direction: "incoming", status: "ended", assistantSeconds: 60, startedAt: old }, [{ speaker: "user", text: "old words" }]);
  await db.saveOutcome({ callId: "new", accountId: "account-0", direction: "outgoing", normalizedPeer: "n", status: "ended", assistantSeconds: 90, startedAt: new Date().toISOString() }, [{ speaker: "assistant", text: "Hi" }, { speaker: "user", text: "Hello" }]);
  assert.equal((await db.getOutcome("new")).transcript.length, 2);
  const usage = await db.assistantUsageSince(new Date(Date.now() - 3_600_000).toISOString(), { accountId: "account-0", normalizedPeer: "n" });
  assert.deepEqual(usage, { assistantSecondsToday: 90, attemptsToNumberToday: 1 });
  await db.sweep(30);
  assert.equal(await db.getOutcome("old"), null);
  assert.equal((await db.db.all("SELECT * FROM call_transcripts WHERE call_id = 'old'")).length, 0);
  assert.ok(await db.getOutcome("new"));
  await db.clear();
  assert.equal(await db.getOutcome("new"), null, "deleting history deletes the transcripts");
});
