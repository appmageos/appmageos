// local-ai-engine-architecture.md §8.3: a real gap the user caught directly -- "the model just
// silently started, nothing popped up externally telling me it's a low-end model."
// AIBackendManager._computeQualityWarnings() already computed the right signal
// (getSystemCapabilities().qualityWarnings), but nothing ever consumed it: no in-thread note, no
// external notification, no client rendering. This tests AIAgentService.converse()'s new
// _maybeNotifyQualityWarning() call, which fixes both halves.
import { test } from "node:test";
import assert from "node:assert/strict";
import AIAgentService from "../src/server/services/AIAgentService.js";

function fakeLog() {
  return { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
}

/** Mirrors ai-agent-service-calls-and-threads.test.js's own converseHarness()/deliverHarness()
 * fixture technique -- BaseService's constructor is cheap, stub only what converse() touches. */
function harness({ historyLength = 0, qualityWarnings = [], dismissed = {} } = {}) {
  const svc = new AIAgentService({ getService: async () => null, io: { emit: () => {} } }, {});
  svc.log = fakeLog();
  svc.triggerRunner = {};
  svc.identity = { requireCurrentUser: () => ({ home: "/tmp/fake-home" }) };

  const appended = [];
  const fakeStore = {
    loadAgentContext: async () => Array.from({ length: historyLength }, (_, i) => ({ role: "user", content: `msg ${i}` })),
    append: async (threadId, messages) => appended.push(...messages),
    incrementUnread: async () => {},
  };
  svc._storeForCurrentUser = () => fakeStore;
  svc._autoTitleIfNeeded = async () => {};
  svc._activeControllers = new Map();
  svc.resolvePermissionPolicy = () => ({ shell: "approval" });
  svc.historyCompactor = { maybeCompact: async () => {} };
  svc.getAgentConfig = async () => ({ enabled: true, systemPrompt: "Base.", provider: "openai", model: "gpt-x" });
  svc.toolLoop = { startTurn: async () => ({ type: "message", message: { role: "assistant", content: "ok" } }) };

  svc.settingsStore = { read: async () => ({ qualityWarningsDismissed: dismissed }) };
  svc.backendManager = {
    resolveBackend: async () => ({ backendId: "local-ai-engine", name: "Qwen3 0.6B", providerId: "local-ai-engine", model: "qwen3-0.6b" }),
    getSystemCapabilities: async () => ({ qualityWarnings }),
  };

  const emitted = [];
  const notifications = [];
  svc.appServer = {
    io: { emit: (event, payload) => emitted.push({ event, payload }) },
    getService: async (name) => (name === "OSNotificationService" ? { addNotification: async (n) => { notifications.push(n); return n; } } : null),
  };

  return { svc, appended, emitted, notifications };
}

const MINIMAL_CHAT_WARNING = { activity: "chat", tier: "minimal", reason: "Qwen3 0.6B is a lightweight model for this activity." };

test("a new thread resolving to a minimal-tier model gets an in-thread system note AND a real OS notification", async () => {
  const { svc, appended, emitted, notifications } = harness({ historyLength: 0, qualityWarnings: [MINIMAL_CHAT_WARNING] });

  await svc.converse("t1", "hi", {});
  await new Promise((r) => setImmediate(r)); // let the fire-and-forget OS notification settle

  const note = appended.find((m) => m.qualityNote);
  assert.ok(note, "expected a qualityNote system message to be appended to the thread");
  assert.equal(note.role, "system");
  assert.match(note.content, /Qwen3 0\.6B/);
  assert.match(note.content, /lightweight on-device model/);

  assert.ok(emitted.some((e) => e.event === "agent:quality-warning" && e.payload.threadId === "t1"), "expected agent:quality-warning to be broadcast");

  assert.equal(notifications.length, 1);
  assert.match(notifications[0].text, /Qwen3 0\.6B/);
  assert.equal(notifications[0].appId, "org.appmage.Agent");
});

test("a NON-new thread (existing history) never gets the note again -- shown once per new thread, not every message", async () => {
  const { svc, appended, notifications } = harness({ historyLength: 3, qualityWarnings: [MINIMAL_CHAT_WARNING] });

  await svc.converse("t1", "another message", {});

  assert.ok(!appended.some((m) => m.qualityNote));
  assert.equal(notifications.length, 0);
});

test("a user who dismissed the chat quality warning never sees it again, even on a brand new thread", async () => {
  const { svc, appended, notifications } = harness({ historyLength: 0, qualityWarnings: [MINIMAL_CHAT_WARNING], dismissed: { chat: true } });

  await svc.converse("t1", "hi", {});

  assert.ok(!appended.some((m) => m.qualityNote));
  assert.equal(notifications.length, 0);
});

test("a non-minimal-tier backend (no warning present) never triggers a note", async () => {
  const { svc, appended, notifications } = harness({ historyLength: 0, qualityWarnings: [] });

  await svc.converse("t1", "hi", {});

  assert.ok(!appended.some((m) => m.qualityNote));
  assert.equal(notifications.length, 0);
});

test("a quality warning for a DIFFERENT activity (e.g. embeddings) doesn't trigger the chat note", async () => {
  const { svc, appended, notifications } = harness({ historyLength: 0, qualityWarnings: [{ activity: "embeddings", tier: "minimal", reason: "x" }] });

  await svc.converse("t1", "hi", {});

  assert.ok(!appended.some((m) => m.qualityNote));
  assert.equal(notifications.length, 0);
});

test("a failure inside the quality-warning check never breaks the actual turn", async () => {
  const { svc } = harness({ historyLength: 0, qualityWarnings: [MINIMAL_CHAT_WARNING] });
  svc.backendManager.getSystemCapabilities = async () => { throw new Error("boom"); };

  const outcome = await svc.converse("t1", "hi", {});

  assert.equal(outcome.type, "message");
  assert.equal(outcome.message.content, "ok");
});

// The user's own correction: "i think even the performance message must be universal it is not
// specific to agent" -- this used to be hardcoded to requestedActivity === "chat" everywhere.
// The avatar-live thread resolves to activity "avatar" (AIAgentService.converse's own
// threadId === "avatar-live" special-case), so it must get the note too, keyed by "avatar", not
// silently dropped because the warning/dismiss lookup was hardcoded to "chat".
test("a NON-chat activity (avatar-live thread) also gets the note -- the warning is universal, not chat-only", async () => {
  const AVATAR_WARNING = { activity: "avatar", tier: "minimal", reason: "Qwen3 0.6B is a lightweight model for this activity." };
  const { svc, appended, emitted } = harness({ historyLength: 0, qualityWarnings: [AVATAR_WARNING] });

  await svc.converse("avatar-live", "hi", {});

  const note = appended.find((m) => m.qualityNote);
  assert.ok(note, "expected a qualityNote system message on the avatar-live thread");
  assert.equal(note.qualityNoteActivity, "avatar");
  assert.ok(emitted.some((e) => e.event === "agent:quality-warning" && e.payload.activity === "avatar"));
});

test("dismissing the avatar activity doesn't suppress the chat activity's warning, and vice versa", async () => {
  const AVATAR_WARNING = { activity: "avatar", tier: "minimal", reason: "x" };
  const { svc, appended } = harness({ historyLength: 0, qualityWarnings: [MINIMAL_CHAT_WARNING, AVATAR_WARNING], dismissed: { chat: true } });

  await svc.converse("avatar-live", "hi", {});

  const note = appended.find((m) => m.qualityNote);
  assert.ok(note, "avatar warning should still fire even though chat is dismissed");
  assert.equal(note.qualityNoteActivity, "avatar");
});

test("dismissQualityWarning() persists the dismissal for the given activity via the settings store", async () => {
  const { svc } = harness({});
  const calls = [];
  svc.settingsStore.dismissQualityWarning = async (activity, user) => { calls.push({ activity, user }); return { qualityWarningsDismissed: { [activity]: true } }; };

  await svc.dismissQualityWarning("avatar");

  assert.equal(calls.length, 1);
  assert.equal(calls[0].activity, "avatar");
});
