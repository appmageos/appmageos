// Constructing AIAgentService directly (BaseService's constructor is cheap -- it
// never calls initialize()) and stubbing only what each method under test actually
// touches, the same technique the codebase already uses for other heavy services in
// tests/voip-service.test.js's fixture(). Avoids standing up the real identity/config/
// inference/thread-store stack just to test three focused, pure-ish behaviors:
// listThreads() filtering, the callIntent system-prompt injection, and
// deliverCallSummary's persist+notify pattern.
import { test } from "node:test";
import assert from "node:assert/strict";
import AIAgentService from "../src/server/services/AIAgentService.js";

function fakeLog() {
  return { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
}

function service() {
  const svc = new AIAgentService({ getService: async () => null, io: { emit: () => {} } }, {});
  svc.log = fakeLog();
  return svc;
}

test("listThreads lists the Voice conversation and excludes voip-* call threads", async () => {
  const svc = service();
  const allThreads = [
    { threadId: "avatar-live", title: "New Chat" },
    { threadId: "voip-call-abc123", title: "some call" },
    { threadId: "t1756_xyz", title: "Hello, how is appmageos?" },
  ];
  svc._storeForCurrentUser = () => ({ listThreads: async () => allThreads });

  const visible = await svc.listThreads();

  assert.deepEqual(visible.map((t) => t.threadId), ["avatar-live", "t1756_xyz"]);
  assert.deepEqual([visible[0].title, visible[0].voice], ["Voice", true]);
});

test("listThreads passes through normal threads untouched when there's nothing to exclude", async () => {
  const svc = service();
  const allThreads = [{ threadId: "t1" }, { threadId: "t2" }];
  svc._storeForCurrentUser = () => ({ listThreads: async () => allThreads });

  assert.deepEqual((await svc.listThreads()).map((t) => t.threadId), ["t1", "t2"]);
});

function converseHarness({ systemPrompt = "Base prompt" } = {}) {
  const svc = service();
  svc.triggerRunner = {}; // short-circuits _ensureTriggerRunner()
  svc.identity = { requireCurrentUser: () => ({ home: "/tmp/fake-home" }) };
  const appended = [];
  const fakeStore = {
    loadAgentContext: async () => [],
    append: async (threadId, messages) => appended.push(...messages),
    incrementUnread: async () => {},
  };
  svc._storeForCurrentUser = () => fakeStore;
  svc._autoTitleIfNeeded = async () => {};
  svc._activeControllers = new Map();
  svc.resolvePermissionPolicy = () => ({ shell: "approval" });
  svc.historyCompactor = { maybeCompact: async () => {} };
  svc.getAgentConfig = async () => ({ enabled: true, systemPrompt, provider: "openai", model: "gpt-x" });
  let capturedCtx = null;
  svc.toolLoop = {
    startTurn: async (ctx) => {
      capturedCtx = ctx;
      return { type: "message", message: { role: "assistant", content: "ok" } };
    },
  };
  return { svc, getCtx: () => capturedCtx };
}

// A phone call gets the phone profile's prompt: the objective and how to end the
// call. The user's Assistant persona is not used -- the agent speaks to someone else.
test("converse gives a phone call its objective section and the call's own commands", async () => {
  const { svc, getCtx } = converseHarness({ systemPrompt: "You are a helpful assistant." });

  await svc.converse("voip-call-1", "[SYSTEM: call connected]", { callIntent: "Confirm tomorrow's 3pm appointment." });

  const prompt = getCtx().config.systemPrompt;
  assert.doesNotMatch(prompt, /You are a helpful assistant\./, "the persona is for the user, not the other party");
  assert.match(prompt, /## You are on a phone call/);
  assert.match(prompt, /Confirm tomorrow's 3pm appointment\./);
  assert.match(prompt, /short closing line that repeats the key facts, and call hangup/); // wrap up once resolved
  assert.match(prompt, /call hangup/);
  // Design §7.1: honest about being an AI, every time; the disclosure is already said by code.
  assert.match(prompt, /always answer truthfully that you are an AI assistant/);
  assert.match(prompt, /opening line already said you are their AI assistant/);
  assert.match(prompt, /call wait/);
  assert.match(prompt, /call consult/);
  assert.match(prompt, /call handoff/);
});

test("converse does not add the call-objective section when no callIntent is given", async () => {
  const { svc, getCtx } = converseHarness({ systemPrompt: "You are a helpful assistant." });

  await svc.converse("t1", "hi", {});

  assert.doesNotMatch(getCtx().config.systemPrompt, /You are on a phone call/);
  assert.match(getCtx().config.systemPrompt, /You are a helpful assistant\./);
});

test("a phone call in voice mode is still the phone profile, not the user's voice card", async () => {
  const { svc, getCtx } = converseHarness({ systemPrompt: "Base." });

  await svc.converse("voip-call-1", "hi", { voiceMode: true, callIntent: "Take a message." });

  const prompt = getCtx().config.systemPrompt;
  assert.match(prompt, /## You are on a phone call/);
  assert.match(prompt, /Take a message\./);
  assert.doesNotMatch(prompt, /voice card/);
});

function deliverHarness() {
  const svc = service();
  svc.identity = { requireCurrentUser: () => ({ home: "/tmp/fake-home" }) };
  svc.osConfig = { getCurrentUserConfigDir: () => "/tmp/fake-config" };
  const appended = [];
  let unreadBumped = 0;
  const fakeStore = {
    append: async (threadId, messages) => appended.push({ threadId, messages }),
    incrementUnread: async () => { unreadBumped++; },
  };
  svc._storeForConfigDir = () => fakeStore;
  const emitted = [];
  const notifications = [];
  svc.appServer = {
    io: { emit: (event, payload) => emitted.push({ event, payload }) },
    getService: async (name) => (name === "OSNotificationService" ? { addNotification: async (n) => notifications.push(n) } : null),
  };
  return { svc, appended, emitted, notifications, unreadBumped: () => unreadBumped };
}

test("deliverCallSummary appends an assistant-authored summary message into the initiator thread's own history", async () => {
  const { svc, appended, emitted, notifications, unreadBumped } = deliverHarness();

  await svc.deliverCallSummary({
    initiatorThreadId: "thread-abc",
    callId: "call-1",
    intent: "confirm appointment",
    target: "sip:+15551212@example.test",
    transcript: [{ speaker: "assistant", text: "Hi, calling to confirm your appointment." }, { speaker: "user", text: "Yes, that works." }],
    outcome: "Completed",
    duration: 47,
  });

  assert.equal(appended.length, 1);
  assert.equal(appended[0].threadId, "thread-abc");
  const [message] = appended[0].messages;
  assert.equal(message.role, "assistant");
  assert.match(message.content, /sip:\+15551212@example\.test/);
  assert.match(message.content, /confirm appointment/);
  assert.match(message.content, /Completed/);
  assert.match(message.content, /47s/);
  assert.match(message.content, /Hi, calling to confirm your appointment\./);
  assert.equal(unreadBumped(), 1);
  assert.ok(emitted.some((e) => e.event === "agent:call-completed" && e.payload.threadId === "thread-abc"));
  assert.equal(notifications.length, 1);
  assert.match(notifications[0].text, /confirm appointment|Completed/);
});

test("deliverCallSummary is a no-op (no throw, nothing appended) when there is no initiatorThreadId", async () => {
  const { svc, appended, emitted, notifications } = deliverHarness();

  await svc.deliverCallSummary({ initiatorThreadId: null, callId: "call-1", outcome: "Completed", duration: 1, transcript: [] });

  assert.equal(appended.length, 0);
  assert.equal(emitted.length, 0);
  assert.equal(notifications.length, 0);
});

test("deliverCallSummary handles an empty transcript without crashing", async () => {
  const { svc, appended } = deliverHarness();

  await svc.deliverCallSummary({ initiatorThreadId: "thread-abc", callId: "call-1", outcome: "Failed (busy)", duration: 0, transcript: [] });

  assert.match(appended[0].messages[0].content, /no speech was exchanged/);
});

test("deliverCallSummary swallows its own internal errors (e.g. store failure) rather than throwing into the caller", async () => {
  const { svc } = deliverHarness();
  svc._storeForConfigDir = () => ({ append: async () => { throw new Error("disk full"); } });

  await assert.doesNotReject(() => svc.deliverCallSummary({ initiatorThreadId: "thread-abc", callId: "call-1", outcome: "Completed", duration: 1, transcript: [] }));
});
