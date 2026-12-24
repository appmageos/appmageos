// Assistant phone calls P1 (design project/docs/architecture/design/subsystems/voip/
// assistant-phone-calls.md §3-4, §8.2): outgoing calls with briefs, one approval card per plan,
// the plan runner, who answered (person, menu, voicemail, hold), the menu loop guard and the
// speech output filter. The "party" here is simulated in-process; no real call is placed and no
// real phone number is written (SIP addresses and the reserved 555-01xx range only).
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import VoipService from "../src/server/services/VoipService.js";
import AgentVoiceSession from "../src/server/voip/AgentVoiceSession.js";
import { SpeechGuard, forbiddenKinds, luhn } from "../src/server/voip/SpeechGuard.js";
import { normalizeBrief, briefWidening, renderBrief } from "../src/server/voip/CallBrief.js";
import { callOutcome } from "../src/server/voip/CallOutcome.js";
import { classifyAnswer } from "../src/server/voip/AnswerClassifier.js";
import { IvrLoopGuard } from "../src/server/voip/IvrLoopGuard.js";
import { prepareCallPlan, CallPlanRunner } from "../src/server/ai/calls/CallPlanRunner.js";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { CustomRealtimeVoiceEngine } from "../src/server/core/voice/engines/CustomRealtimeVoiceEngine.js";
import { buildAgentPrompt } from "../src/server/ai/prompts/AgentPrompts.js";
import { PROFILES } from "../src/server/ai/tools/AgentProfiles.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";

const log = { info() {}, warn() {}, error() {}, debug() {} };
// The session's own timers are unref'd (they never hold the server open); this keeps the test
// process alive while a simulated call waits on them.
const keepAlive = setInterval(() => {}, 1000);
after(() => clearInterval(keepAlive));
const tick = () => new Promise((r) => setImmediate(r));
// By the clock: 400 turns of the event loop pass in 5 ms, less than one file read takes on a busy machine.
const until = async (fn, what) => { for (const end = Date.now() + 2000; Date.now() < end;) { const v = fn(); if (v) return v; await tick(); } throw new Error(`timed out waiting for ${what}`); };

// A test card number built at run time: a Luhn-valid 16 digits (never a real card).
function testCard() {
  const body = "4000000000000";
  for (let a = 0; a < 1000; a++) { const d = `${body}${String(a).padStart(3, "0")}`; if (luhn(d)) return d; }
  throw new Error("no card");
}

// --- the speech output filter (design §8.2) ---

test("SpeechGuard keeps codes, card, ID and bank numbers, passwords and secrets off the line", () => {
  const guard = new SpeechGuard({ secrets: ["tr0ub4dor-x"] });
  const card = testCard();
  const cases = [
    ["Your verification code is 4 8 2 9 1 3.", "a one-time code"],
    [`The card is ${card.replace(/(\d{4})/gu, "$1 ").trim()}.`, "a card number"],
    ["My social is 123-45-6789.", "an ID number"],
    ["The number is 2345 6789 0123.", "an ID number"],
    ["The tax ID is ABCDE1234F.", "an ID number"],
    ["Pay into GB82 WEST 1234 5698 7654 32.", "a bank account number"],
    ["The password is hunter2!", "a password"],
    ["Use tr0ub4dor-x to sign in.", "a secret"],
  ];
  for (const [said, kind] of cases) {
    const { text, blocked } = guard.filter(said);
    assert.ok(blocked.includes(kind), `${said} -> ${JSON.stringify(blocked)}`);
    assert.doesNotMatch(text, /\d{4}|hunter2|tr0ub4dor|ABCDE/u, text);
  }
  for (const fine of ["Tuesday at 10:30, reference 55821.", "Your booking code is 7741.", "The PIN code is 600001.", "That's 2 tablets, 3 times a day."]) {
    assert.deepEqual(guard.filter(fine).blocked, [], fine);
  }
});

test("SpeechGuard says only what the brief shares; the rest of the person's details stay off the line", () => {
  const { brief } = normalizeBrief({ target: "+15550101", objective: "Book a check-up", share: [{ field: "name", value: "Sam Rivera" }, { field: "callbackNumber", value: "+1 555 0123" }] });
  const guard = SpeechGuard.forBrief(brief, { personal: [{ label: "dateOfBirth", value: "1990-04-12" }, { label: "address", value: "12 Elm Road" }, { label: "callbackNumber", value: "+1 555 0123" }] });
  assert.deepEqual(guard.filter("It's for Sam Rivera; call back on +1 555 0123.").blocked, []);
  const { text, blocked } = guard.filter("Born 1990-04-12, living at 12 Elm Road.");
  assert.deepEqual(blocked.sort(), ["your address", "your dateOfBirth"]);
  assert.doesNotMatch(text, /1990|Elm/u);
});

test("the stream filter sees a number split across reply deltas, and the engine never speaks around it", () => {
  const guard = new SpeechGuard();
  const blocked = [];
  const engine = Object.create(CustomRealtimeVoiceEngine.prototype);
  const spoken = [];
  Object.assign(engine, { emit() {}, _openSpeech(turn) { turn.segment = { queue: { push: (t) => spoken.push(t) } }; } });
  engine.setSpeechFilter(() => guard.stream((kinds) => blocked.push(...kinds)));
  const turn = { muted: false, spokenChars: 0 };
  for (const delta of ["Sure. The code they sent is 48", "29 13", ". Anything else?"]) engine._speak(turn, delta);
  engine._flushSpeech(turn);
  assert.equal(spoken.join(""), "Sure. The code they sent is that detail. Anything else?");
  assert.deepEqual(blocked, ["a one-time code"]);
});

// --- the brief (design §3.1) ---

test("a brief never shares payment data, ID numbers or codes, and names a real number", () => {
  const bad = normalizeBrief({ target: "the clinic", objective: "Pay the bill", share: [{ field: "fact", label: "card number", value: "x" }, { field: "fact", label: "Member", value: "123-45-6789" }, { field: "passport", value: "x" }] });
  assert.equal(bad.ok, false);
  assert.equal(bad.errors.length, 4, bad.errors.join("\n"));
  assert.match(bad.errors.join("\n"), /not a phone number or SIP address/u);
  assert.match(bad.errors.join("\n"), /card number is never shared/u);
  assert.match(bad.errors.join("\n"), /looks like an ID number/u);
  assert.match(bad.errors.join("\n"), /"passport" is not shareable/u);
  const good = normalizeBrief({ target: "sip:reception@127.0.0.1", objective: "Book Tuesday", share: [{ field: "name", value: "Sam" }] });
  assert.equal(good.ok, true);
  const prompt = renderBrief(good.brief);
  assert.match(prompt, /name: Sam/u);
  assert.match(prompt, /Say no other personal detail/u);
});

test("widening a brief is named; narrowing it is not", () => {
  const { brief } = normalizeBrief({ target: "+15550101", objective: "Book Tuesday", mayAgree: ["Tuesday 09:00-12:00"], share: [{ field: "name", value: "Sam" }], maxDurationSec: 600 });
  const narrower = { ...brief, mayAgree: [], share: [], maxDurationSec: 300, retry: { attempts: 0, spacingMin: 10 } };
  assert.deepEqual(briefWidening(brief, narrower), []);
  const wider = { ...brief, share: [...brief.share, { field: "email", label: "email", value: "sam@example.test" }], mayAgree: [...brief.mayAgree, "a fee up to 20"], consult: "decide-within-limits", target: { ...brief.target, number: "+15550102" } };
  const reasons = briefWidening(brief, wider);
  for (const expected of [/instead/u, /may also share email/u, /may also agree to "a fee up to 20"/u, /decides more without asking you/u]) assert.ok(reasons.some((r) => expected.test(r)), `${expected} in ${reasons.join("; ")}`);
});

// --- one approval card per plan, in Auto too (design §4.1 step 3, §13.2) ---

test("a call plan always asks once on one card, also in Auto; a narrowing edit and stop do not ask", () => {
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, { chat: async () => ({}) }, log);
  const calls = [{ target: "+15550101", objective: "Book a check-up on Tuesday morning", mayAgree: ["Tuesday 09:00-12:00"] }, { target: "+15550102", objective: "Ask whether my refill is ready" }];
  for (const mode of ["assisted", "auto"]) {
    loop.policyByThread.set("t1", { mode, profile: { id: "default", rules: [] } });
    const d = loop._decide("phone_call", { action: "plan", calls }, { threadId: "t1" });
    assert.equal(d.decision, "ask", mode);
    assert.equal(d.everyTime, true, "never covered by an up-front plan or a timed allow");
    assert.match(d.reason, /Make these 2 calls, one after another/u);
    assert.match(d.reason, /1\. \+15550101[\s\S]*Objective: Book a check-up[\s\S]*2\. \+15550102/u);
  }
  loop.policyByThread.set("t1", { mode: "locked", profile: { id: "default", rules: [] } });
  assert.equal(loop._decide("phone_call", { action: "dial", target: "+15550101", intent: "x" }, { threadId: "t1" }).decision, "deny");
  loop.policyByThread.set("t1", { mode: "auto", profile: { id: "default", rules: [] } });

  const runner = new CallPlanRunner({ voip: { dial: () => new Promise(() => {}), waitForOutcome: () => new Promise(() => {}) }, deliver: async () => {} });
  loop.toolRegistry.callPlanRunner = runner;
  const { briefs } = prepareCallPlan({ action: "plan", calls });
  const plan = runner.start({ threadId: "t1", briefs, accountId: null });
  const keep = briefs.map((b) => ({ id: b.id, target: b.target.number, objective: b.objective, mayAgree: b.mayAgree }));
  const narrowed = loop._decide("phone_call", { action: "replan", planId: plan.planId, calls: [{ ...keep[0], mayAgree: [] }, keep[1]] }, { threadId: "t1" });
  assert.equal(narrowed.decision, "allow", narrowed.reason);
  const widened = loop._decide("phone_call", { action: "replan", planId: plan.planId, calls: [keep[0], { ...keep[1], share: [{ field: "dateOfBirth", value: "1990-04-12" }] }] }, { threadId: "t1" });
  assert.equal(widened.decision, "ask");
  assert.match(widened.reason, /Call 2 \(\+15550102\): may also share dateOfBirth/u);
  const added = loop._decide("phone_call", { action: "replan", planId: plan.planId, calls: [...keep, { target: "+15550103", objective: "x" }] }, { threadId: "t1" });
  assert.match(added.reason, /Call 3 \(\+15550103\): a new call/u);
  assert.equal(loop._decide("phone_call", { action: "plan-stop", planId: plan.planId }, { threadId: "t1" }).decision, "allow");
});

// --- the plan runner through VoipService, with a simulated far end ---

function simVoip({ agentService }) {
  const account = { id: "account-0", providerId: "sip-voip", label: "Line", username: "1000", services: { voip: { enabled: true } }, agentAccess: { enabled: true, services: ["voip"] }, config: { server: "pbx.example.test", transport: "TLS" } };
  const userAccounts = { listAccounts: () => [account], getCredentials: () => ({ server: "pbx.example.test", username: "1000", password: "x", transport: "TLS" }) };
  let native = 0;
  const dialled = [];
  const control = { connect: async () => {}, disconnect() {}, invoke: async (command) => { if (command.startsWith("dialdir ")) { dialled.push(command.split(" ")[1]); return `call id: native-${++native}`; } return "ok"; } };
  const saved = [];
  const database = { init: async () => {}, close() {}, saveCall() {}, history: () => ({ total: 0, calls: [] }), clear() {}, saveOutcome: async (outcome, transcript) => { saved.push({ outcome, transcript }); }, assistantUsageSince: async () => ({ assistantSecondsToday: 0, attemptsToNumberToday: 0 }), sweep: async () => {} };
  const notifications = { addNotification: async () => {}, dismissNotification() {} };
  const services = { UserAccountService: userAccounts, OSNotificationService: notifications, AIAgentService: agentService };
  const service = new VoipService({ io: { emit() {}, on() {}, off() {} }, getService: (name) => services[name] || null }, { control, database, clock: () => new Date("2026-12-14T18:00:00Z"), planSleep: async () => {}, planGapSec: 0 });
  Object.assign(service, { userAccounts, notifications, agentService });
  return { service, dialled, saved };
}

/** The simulated far end of the call currently being placed: answers (or not), and the call agent reports. */
async function party(service, nth, script) {
  const call = await until(() => [...service.calls.values()].filter((c) => c.planId)[nth], `call ${nth + 1}`);
  const id = call.baresipCallId || (await until(() => service.getCall(call.callId).baresipCallId, "native id"));
  if (script.busy) return service._handleBaresipEvent({ type: "CALL_CLOSED", payload: { id, peeruri: call.peerUri, param: "486 Busy Here" } });
  await service._handleBaresipEvent({ type: "CALL_ESTABLISHED", payload: { id, peeruri: call.peerUri, direction: "outgoing" } });
  service.getCall(call.callId).transcript.push({ speaker: "user", text: script.heard }, { speaker: "assistant", text: script.said });
  service.reportOutcome(call.callId, script.report);
  await service._handleBaresipEvent({ type: "CALL_CLOSED", payload: { id, peeruri: call.peerUri } });
}

test("sim: a clinic + pharmacy plan runs both calls in order, reports each outcome with its facts, then a summary", async () => {
  const reports = [];
  const { service, dialled, saved } = simVoip({ agentService: { deliverCallSummary: async (r) => { reports.push(r); } } });
  service.attachAgent = async () => {}; // the media session is not under test here
  const { briefs } = prepareCallPlan({ action: "plan", calls: [
    { target: "sip:reception@clinic.example.test", objective: "Book a check-up on Tuesday morning", mayAgree: ["Tuesday 09:00-12:00"], share: [{ field: "name", value: "Sam" }] },
    { target: "sip:counter@pharmacy.example.test", objective: "Ask whether the refill is ready" },
  ] });
  const plan = service.callPlans.start({ threadId: "thread-1", briefs, accountId: "account-0" });

  await party(service, 0, { heard: "Clinic reception.", said: "Tuesday at 10:30 for Sam, thank you.", report: { status: "achieved", summary: "Booked for Tuesday.", facts: [{ label: "Appointment", value: "Tue 16 Dec 10:30" }, { label: "Reference", value: "55821" }] } });
  await until(() => [...service.calls.values()].filter((c) => c.planId).length === 2, "the second call");
  assert.equal(dialled.length, 2, "the pharmacy is called only after the clinic call ended");
  await party(service, 1, { heard: "Pharmacy.", said: "Thanks, tomorrow after 4 pm then.", report: { status: "achieved", summary: "Refill ready tomorrow.", facts: [{ label: "Refill", value: "ready tomorrow after 4 pm" }] } });
  await service.callPlans.get(plan.planId).done;

  assert.deepEqual(dialled.map((uri) => uri.split(";")[0]), ["sip:reception@clinic.example.test", "sip:counter@pharmacy.example.test"]);
  assert.equal(reports.length, 3, "one report per call, then one for the plan");
  assert.match(reports[0].content, /Call 1 of 2, sip:reception@clinic\.example\.test: achieved[\s\S]*Appointment: Tue 16 Dec 10:30[\s\S]*Reference: 55821[\s\S]*Next: call 2 of 2/u);
  assert.deepEqual(reports[0].result.facts.map((f) => f.value), ["Tue 16 Dec 10:30", "55821"]);
  assert.deepEqual(reports[0].result.shared, ["name"], "what personal data was said");
  assert.match(reports[1].content, /Call 2 of 2[\s\S]*Refill: ready tomorrow after 4 pm/u);
  assert.match(reports[2].content, /All calls are done\.[\s\S]*clinic[\s\S]*achieved \(Appointment Tue 16 Dec 10:30, Reference 55821\)[\s\S]*pharmacy[\s\S]*achieved/u);
  assert.deepEqual(saved.map((s) => s.outcome.status), ["achieved", "achieved"]);
  assert.equal(saved[0].outcome.brief.id, briefs[0].id, "the outcome is stored with its brief");
  assert.equal(service.callPlans.get(plan.planId).status, "done");
});

test("sim: a busy line is retried as the brief says, with no new card; a call the agent did not report is partial", async () => {
  const reports = [];
  const { service, dialled } = simVoip({ agentService: { deliverCallSummary: async (r) => { reports.push(r); } } });
  service.attachAgent = async () => {};
  const { briefs } = prepareCallPlan({ action: "plan", calls: [{ target: "sip:reception@clinic.example.test", objective: "Book Tuesday", retry: { attempts: 1, spacingMin: 5 } }] });
  const plan = service.callPlans.start({ threadId: "thread-1", briefs, accountId: "account-0" });
  await party(service, 0, { busy: true });
  await until(() => [...service.calls.values()].filter((c) => c.planId).length === 2, "the retry");
  await party(service, 1, { heard: "Clinic.", said: "Thanks.", report: undefined });
  await service.callPlans.get(plan.planId).done;
  assert.equal(dialled.length, 2);
  assert.match(reports[0].content, /busy; trying again in 5 min \(same approved brief\)/u);
  assert.equal(reports.at(-1).result.attempts, 2);
  assert.equal(reports.at(-1).result.status, "partial");
});

test("callOutcome trusts the call over the report: unanswered is no-answer, busy is busy", () => {
  const report = { status: "achieved", summary: "x", facts: [] };
  assert.equal(callOutcome({ callId: "c", state: "ENDED", reason: "486 Busy Here" }, { report }).status, "busy");
  assert.equal(callOutcome({ callId: "c", state: "ENDED" }, { report }).status, "no-answer");
  assert.equal(callOutcome({ callId: "c", state: "FAILED", reason: "network down" }, { report }).status, "failed");
  assert.equal(callOutcome({ callId: "c", state: "ENDED", establishedAt: "t", endReason: { status: "not-achieved", summary: "menu loop" } }, { report }).status, "not-achieved");
});

// --- who answered, menus, voicemail, hold (design §4.1 steps 5-8) ---

test("the answer classifier: person, menu or recording, voicemail, hold; unsure is a person", () => {
  assert.equal(classifyAnswer({ words: "Good morning, Riverside clinic, Ana speaking." }).kind, "human");
  assert.equal(classifyAnswer({ words: "Thank you for calling. For appointments, press 1." }).kind, "ivr");
  assert.equal(classifyAnswer({ words: "At the tone, the time will be ten thirty." }).kind, "ivr");
  assert.equal(classifyAnswer({ words: "Hi, you've reached Sam. Please leave a message after the tone." }).kind, "voicemail");
  assert.equal(classifyAnswer({ words: "", beep: true }).kind, "voicemail");
  assert.equal(classifyAnswer({ words: "All of our representatives are currently busy. Please hold." }).kind, "hold");
  assert.equal(classifyAnswer({ words: "" }).kind, "silence");
  const loop = new IvrLoopGuard();
  const menu = "For appointments press 1. For the pharmacy press 2. To repeat this menu press 9.";
  assert.deepEqual([loop.hear(menu).loop, loop.hear("Sorry, I didn't get that. " + menu).loop, loop.hear("Please wait.").menu, loop.hear(menu).loop], [false, false, false, true]);
});

/** An in-process engine and far end for AgentVoiceSession: what is said, and what the agent is told. */
function simSession({ objective = "Book Tuesday", ifVoicemail = "leave-message", voicemailMessage = null } = {}) {
  const { brief } = normalizeBrief({ target: "sip:reception@clinic.example.test", objective, ifVoicemail, voicemailMessage, ifHold: { maxWaitMin: 1 } });
  const engine = new EventEmitter();
  const said = [];
  Object.assign(engine, {
    inputSampleRate: 16000, gate: null, begun: 0, told: [],
    setTurnGate(fn) { this.gate = fn; }, setSpeechFilter() {},
    async sayFixed(text) { said.push(text); }, systemTurn(text) { this.told.push(text); }, beginOutboundCall() { this.begun += 1; },
    writeAudioFrame() {},
  });
  const commands = [];
  const ended = [];
  const session = new AgentVoiceSession({
    appServer: {}, call: { callId: "c1", baresipCallId: "n1", direction: "outgoing", brief, intent: brief.objective, transcript: [] }, runtimeDir: "/nonexistent",
    agentService: {}, control: { invoke: async (c) => { commands.push(c); return "ok"; } }, agentId: "a", log, disclosure: "Hi, this is Sam's AI assistant, calling on their behalf.",
    onEnd: (status, summary) => ended.push({ status, summary }), answerListenMs: 30,
  });
  session.engine = engine;
  /** The far end says something: through the session's gate, as the engine would. Returns whether the agent answers it. */
  const hear = (text) => (engine.gate ? engine.gate(text) !== false : true);
  return { session, engine, said, commands, ended, hear };
}

test("sim: a person answers -> the disclosure, then the objective", async () => {
  const { session, engine, said, hear } = simSession();
  const begun = session._begin();
  hear("Good morning, Riverside clinic, Ana speaking.");
  await begun;
  assert.equal(session.answer.kind, "human");
  assert.deepEqual(said, ["Hi, this is Sam's AI assistant, calling on their behalf."]);
  assert.equal(engine.begun, 1);
});

test("sim: silence is treated as a person (polite to a machine rather than talking over someone)", async () => {
  const { session, engine, said } = simSession();
  await session._begin();
  assert.equal(session.answer.kind, "human");
  assert.equal(said.length, 1);
  assert.equal(engine.begun, 1);
});

test("sim: an IVR menu is navigated by DTMF, a person then hears the disclosure; a 3-pass menu ends as not-achieved", async () => {
  const menu = "Thank you for calling Riverside clinic. For appointments press 1. For the pharmacy press 2.";
  const { session, engine, said, commands, hear, ended } = simSession();
  const begun = session._begin();
  hear(menu);
  await begun;
  assert.equal(session.answer.kind, "ivr");
  assert.deepEqual(said, [], "no introduction to a menu");
  assert.match(engine.told[0], /phone menu or recording[\s\S]*call digits/u);
  await session.sendDtmf("1"); // the agent picks appointments (call digits 1)
  assert.ok(commands.includes("appmage_dtmf n1 1"));
  assert.equal(hear("Appointments, this is Ana, how can I help?"), false, "held until the disclosure is said");
  await until(() => engine.told.length === 2, "the agent told a person answered");
  assert.deepEqual(said, ["Hi, this is Sam's AI assistant, calling on their behalf."]);
  assert.match(engine.told[1], /A person answered/u);

  const loop = simSession();
  const started = loop.session._begin();
  loop.hear(menu);
  await started;
  loop.hear("Sorry, I didn't understand. " + menu);
  assert.equal(loop.ended.length, 0);
  loop.hear(menu);
  assert.deepEqual(loop.ended, [{ status: "not-achieved", summary: "The phone menu kept repeating (menu loop)." }]);
  assert.equal(ended.length, 0);
});

function tone(hz, rate, ms) {
  const n = Math.round((rate * ms) / 1000);
  const b = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(12000 * Math.sin((2 * Math.PI * hz * i) / rate)), i * 2);
  return b;
}

test("sim: voicemail -> wait for the tone, leave the message once with the disclosure, then end as voicemail-left", { timeout: 20000 }, async () => {
  const { session, said, hear, ended } = simSession({ voicemailMessage: "Sam would like to book a check-up on Tuesday; please call back." });
  const begun = session._begin();
  hear("Hi, you've reached Riverside clinic. Please leave a message after the tone.");
  await until(() => session.answer && session._beep, "listening for the tone");
  assert.deepEqual(said, [], "nothing is said before the tone");
  session._receiveRemoteAudio(tone(1000, 48000, 400));
  await begun;
  assert.equal(said.length, 1, "one message");
  assert.equal(said[0], "Hi, this is Sam's AI assistant, calling on their behalf. Sam would like to book a check-up on Tuesday; please call back.");
  assert.deepEqual(ended.map((e) => e.status), ["voicemail-left"]);

  const hangUp = simSession({ ifVoicemail: "hang-up" });
  const started = hangUp.session._begin();
  hangUp.hear("Please leave a message after the beep.");
  await started;
  assert.deepEqual(hangUp.said, []);
  assert.deepEqual(hangUp.ended.map((e) => e.status), ["not-achieved"]);
});

test("sim: hold -> silent, then a person comes on and hears the disclosure first", async () => {
  const { session, engine, said, hear } = simSession();
  const begun = session._begin();
  hear("All of our representatives are currently busy. Your call is important to us, please hold.");
  await begun;
  assert.equal(session.answer.kind, "hold");
  assert.equal(session.holding, "hold");
  assert.equal(hear("Your call is important to us. Please stay on the line."), false, "hold messages are not answered");
  assert.deepEqual(said, []);
  assert.equal(hear("Hello, pharmacy, Raj speaking."), false);
  await until(() => engine.told.length, "the agent told a person answered");
  assert.deepEqual(said, ["Hi, this is Sam's AI assistant, calling on their behalf."]);
  assert.match(engine.told[0], /A person answered[\s\S]*Raj speaking/u);
  assert.equal(session.holding, null);
});

// --- the call agent's prompt and commands ---

test("the call agent's prompt is its brief; it reports before hanging up", () => {
  const { brief } = normalizeBrief({ target: "+15550101", objective: "Book a check-up on Tuesday", mayAgree: ["Tuesday 09:00-12:00"], share: [{ field: "name", value: "Sam" }] });
  const prompt = buildAgentPrompt({ profile: PROFILES.phone, commands: createCommandRegistry(), callBrief: brief });
  assert.match(prompt, /Your brief \(the user approved it/u);
  assert.match(prompt, /You may agree to: Tuesday 09:00-12:00/u);
  assert.match(prompt, /call report/u);
  assert.match(prompt, /Never read out or confirm a one-time code/u);
});
