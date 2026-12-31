// A change to a call answers with ids and state. Who calls and what was
// said is given only by the methods for reading. Every method of VoipRpc is called here, with calls whose names, words and
// briefs are marked. A new method has no call below, and the test fails until it has one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import VoipRpc from "../src/server/rpc/VoipRpc.js";
import VoipService from "../src/server/services/VoipService.js";

const MARK = "said-on-the-phone", A = "11111111-1111-4111-8111-111111111111", B = "22222222-2222-4222-8222-222222222222";
const methods = JSON.parse(await readFile(new URL("../../../../../project/agent-contracts/generated/catalogue.json", import.meta.url), "utf8")).sources.rpc.methods.filter((m) => m.id.startsWith("VoipRpc."));

function phone() {
  const account = { id: "line", providerId: "sip-voip", label: "Line", username: "1000", services: { voip: { enabled: true } }, agentAccess: { enabled: true, services: ["voip"] }, config: { server: "pbx.example.test" } };
  const services = { AIAgentService: { getAgent: () => ({ id: "default" }) }, OSNotificationService: { addNotification: async () => {} } };
  const control = { connect: async () => {}, disconnect() {}, invoke: async (command) => (command.startsWith("dial") ? "call id: engine-3" : command.startsWith("appmage_mute") ? "microphone off" : "ok") };
  const stored = [{ callId: A, displayName: MARK, peerUri: "sip:1@pbx.example.test" }];
  const database = { init: async () => {}, close() {}, saveCall: async () => {}, saveOutcome: async () => {}, history: async () => ({ total: 1, calls: stored }), clear: async () => {}, forget: async () => true, deleteCall: async () => true };
  const service = new VoipService({ io: { emit() {}, on() {} }, getService: async (name) => services[name] || null }, { control, database, clock: () => new Date("2026-12-14T18:00:00Z") });
  service.database = database;
  service._systemctl = async () => {};
  service.userAccounts = { listAccounts: () => [account], getCredentials: () => ({ server: "pbx.example.test", username: "1000", password: "x", agentAccess: true }), testConnection: async () => ({ healthy: true }) };
  service.configService = { getSettings: async () => ({}), saveSettings: async () => {} };
  service.accounts.set("line", { accountId: "line", state: "REGISTERED" });
  service.voicemail.set("line", { accountId: "line", waiting: true, newMessages: 1 }); // counts only: a caller or a text would need the mark and "calls"
  const call = (callId, state, more = {}) => service.calls.set(callId, { callId, baresipCallId: `engine-${callId[0]}`, state, direction: "incoming", accountId: "line", peerUri: "sip:1@pbx.example.test", displayName: MARK, intent: MARK, brief: { objective: MARK },
    transcript: [{ speaker: "user", text: MARK }], mediaOwner: "human", createdAt: new Date().toISOString(), ...more });
  return { service, call };
}
const session = () => ({ agentId: "default", close: async () => {}, stop: async () => {}, instruct() {}, release() {} });
const talking = ({ call }) => call(A, "ESTABLISHED"), ringing = ({ call }) => call(A, "INCOMING"), held = ({ call }) => call(A, "HELD", { held: true });
const two = (a, b) => ({ call }) => { call(A, a, a === "HELD" ? { held: true } : {}); call(B, b, b === "HELD" ? { held: true } : {}); };
const one = { callId: A };

/** For every method what there is, and the input of a call that does its work. */
const CALLS = {
  getServiceStatus: [talking, {}], listAccounts: [talking, {}], getAccountStatus: [talking, { accountId: "line" }], listCalls: [talking, {}], getUiState: [talking, {}], getCall: [talking, one], getHistory: [talking, {}],
  getVoicemailStatus: [talking, {}], getAudioRoutes: [talking, {}], getAgentMediaState: [talking, one],
  dial: [() => {}, { target: "+12025550123", accountId: "line" }], agentDial: [() => {}, { target: "+12025550123", accountId: "line", agentId: "default" }],
  answer: [ringing, one], answerWithAgent: [ringing, one], reject: [ringing, one], hangup: [talking, one], hold: [talking, one], resume: [held, one], setForegroundCall: [talking, one],
  holdAndAnswer: [two("ESTABLISHED", "INCOMING"), { activeCallId: A, incomingCallId: B }], endAndAnswer: [two("ESTABLISHED", "INCOMING"), { activeCallId: A, incomingCallId: B }], swapCalls: [two("ESTABLISHED", "HELD"), { foregroundCallId: A, heldCallId: B }],
  setMuted: [talking, { callId: A, muted: true }], sendDtmf: [talking, { callId: A, digits: "1" }], transfer: [talking, { callId: A, target: "+12025550123" }],
  deleteCall: [({ call }) => call(A, "ENDED", { endedAt: new Date().toISOString() }), one], clearHistory: [() => {}, {}], retryRegistration: [() => {}, { accountId: "line" }], testAccount: [() => {}, { accountId: "line" }],
  setInputDevice: [() => {}, { deviceId: 1 }], setOutputDevice: [() => {}, { deviceId: 1 }],
  attachAgent: [({ service, call }) => { call(A, "ESTABLISHED"); service.agentService = {}; service.agentSessions.set(A, session()); }, { callId: A, agentId: "default" }], detachAgent: [({ service, call }) => { call(A, "ESTABLISHED", { mediaOwner: "agent" }); service.agentSessions.set(A, session()); }, one],
  answerConsult: [({ service, call }) => { call(A, "ESTABLISHED", { pendingConsult: { question: MARK, choices: [MARK], resolve() {} } }); service.agentSessions.set(A, session()); }, { callId: A, answer: "yes" }],
};

test("every method that changes a call answers without names and words; only the reading ones give them", { timeout: 60_000 }, async (t) => {
  // Trying an account writes the phone engine's files: into a folder of this test, never the person's session.
  const before = process.env.XDG_RUNTIME_DIR, runtime = process.env.XDG_RUNTIME_DIR = await mkdtemp(path.join(os.tmpdir(), "appmage-voip-answers-"));
  t.after(async () => { if (before === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = before; await rm(runtime, { recursive: true, force: true }); });
  assert.deepEqual(Object.keys(CALLS).sort(), methods.map((m) => m.id.slice(8)).sort());
  const gave = [], reads = [], failed = {};
  for (const [name, [there, input]] of Object.entries(CALLS)) {
    const home = phone(), rpc = new VoipRpc({ appServer: home.service.appServer });
    rpc.service = async () => home.service;
    await there(home);
    const answer = await rpc[name](input).catch((error) => { failed[name] = error.message; return error.message; });
    if (JSON.stringify(answer ?? null).includes(MARK)) (methods.find((m) => m.id === `VoipRpc.${name}`).risk === "read" ? reads : gave).push(name);
  }
  assert.deepEqual(gave, []);
  assert.deepEqual(failed, {});
  // Every read that gives them says so (PrivateReads.js), and no other does.
  assert.deepEqual(methods.filter((m) => m.private === "calls").map((m) => m.id.slice(8)).sort(), reads.sort());
  assert.deepEqual(reads, ["getCall", "getHistory", "getUiState", "listCalls"]);
});
