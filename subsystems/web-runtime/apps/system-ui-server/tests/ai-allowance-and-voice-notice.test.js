// Tell a new person honestly about the AI experience (first-run spec §3, §4).
// - Voice signed out says it needs an AI account that supports voice (the AppMage Account, or one's
//   own with a voice provider) with Sign in, before any chime; an own account without voice says so.
//   The AppMage Account is the easiest way, never presented as the only one.
// - AppMage Cloud's allowance: one notice at ~80% of the window that runs out first, once per
//   period; a turn refused because it is used up says which window and when it's back, shown and
//   spoken, never "payment required" or the gateway's words.
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { computeAssistantReadiness, VOICE_SENTENCES } from "../src/server/ai/AssistantReadiness.js";
import { appMageCloudBackend } from "../src/server/ai/AppMageCloudBackend.js";
import {
  allowanceWindows, nearestLimit, allowanceRefusal, completeRefusal, allowanceSentence, AiAllowanceNotifier, ALLOWANCE_SENTENCES,
} from "../src/server/ai/aiAllowance.js";
import { SENTENCES } from "../src/server/ai/providerFailure.js";
import { billingFailure, accountCooldownMs, ALLOWANCE_USED } from "../src/server/helpers/model-account-health.js";
import WakeActivationService from "../src/server/services/WakeActivationService.js";
import AIAgentService, { failoverNotice } from "../src/server/services/AIAgentService.js";
import OSNotificationService from "../src/server/services/OSNotificationService.js";
import AppMageAccountService from "../src/server/services/AppMageAccountService.js";
import { CustomRealtimeVoiceEngine } from "../src/server/core/voice/engines/CustomRealtimeVoiceEngine.js";
import { screenLock } from "./helpers/screen-lock.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const LOCAL_OFF = { id: "local-ai-engine", type: "local", providerId: "local-ai-engine", capabilities: ["chat", "tool-agent"], health: "off" };
const OWN_CHAT_ONLY = { id: "openai-1", type: "cloud_api", providerId: "openai", capabilities: ["chat", "tool-agent"], health: "healthy" };
const CLOUD_CHAT_ONLY = { plan: "Free", models: [{ id: "appmage-basic", weight: 1 }] };
const NOW = Date.parse("2026-12-16T10:00:00Z");

// ── voice readiness ─────────────────────────────────────────────────────────────────────────

test("voice readiness: signed out says voice needs an AI account that supports voice (AppMage or one's own), with Sign in", () => {
  const r = computeAssistantReadiness({ connectivity: { state: "available" }, backends: [LOCAL_OFF] });
  assert.equal(r.voiceMessage, "Voice needs your AppMage Account or your own Deepgram account.");
  assert.equal(r.voiceAction, "account-sign-in");
});

test("voice readiness: signed out and offline / behind a network sign-in page say that, not 'sign in'", () => {
  const off = computeAssistantReadiness({ connectivity: { state: "unavailable" }, backends: [LOCAL_OFF] });
  assert.deepEqual([off.voiceMessage, off.voiceAction], [SENTENCES.offline, "network-settings"]);
  const portal = computeAssistantReadiness({ connectivity: { state: "blocked" }, backends: [LOCAL_OFF] });
  assert.deepEqual([portal.voiceMessage, portal.voiceAction], [SENTENCES.captivePortal, "network-sign-in"]);
});

test("voice readiness: an own AI account that can chat but not talk says so; AppMage Cloud without voice never says 'sign in'", () => {
  const own = computeAssistantReadiness({ connectivity: { state: "available" }, backends: [OWN_CHAT_ONLY] });
  assert.deepEqual([own.chat, own.voice, own.reason], [true, false, "ready"]);
  assert.equal(own.voiceMessage, VOICE_SENTENCES.needsDeepgram);
  assert.equal(own.voiceAction, "account-sign-in");
  const cloud = computeAssistantReadiness({ connectivity: { state: "available" }, backends: [appMageCloudBackend(CLOUD_CHAT_ONLY)] });
  assert.equal(cloud.voiceMessage, VOICE_SENTENCES.cloudNoVoice);
  assert.equal(cloud.voiceAction, null);
});

test("voice readiness: signed in but offline on the on-device model says offline, not 'sign in'", () => {
  const local = { ...LOCAL_OFF, health: "healthy" };
  const r = computeAssistantReadiness({ connectivity: { state: "unavailable" }, backends: [appMageCloudBackend(CLOUD_CHAT_ONLY), local] });
  assert.equal(r.reason, "local-only");
  assert.deepEqual([r.voiceMessage, r.voiceAction], [SENTENCES.offline, "network-settings"]);
});

test("regression: the wake word signed out says voice needs an AI account that supports voice, + Sign in, and no chime", async () => {
  const launches = [];
  let chimes = 0;
  const readiness = computeAssistantReadiness({ connectivity: { state: "available" }, backends: [LOCAL_OFF] });
  const services = new Map([
    ["AudioFocusService", { requestActivation: () => ({ allowed: true }) }],
    ["OSConfigurationService", { getSettings: async () => ({}) }],
    ["DesktopAppRegistryService", { launchApp: async (id, opts) => { launches.push({ id, opts }); return { success: true }; } }],
    ["AIAgentService", {
      settingsStore: { read: async () => ({ wakeWord: { enabled: true, routes: { assistant: { enabled: true } } } }) },
      backendManager: { getReadiness: async () => readiness },
    }],
  ]);
  const service = new WakeActivationService({ getService: async (n) => services.get(n) || (n === "DesktopWindowService" ? screenLock() : null), io: { emit() {} } });
  await service.initialize();
  service.playActivationSound = async () => { chimes += 1; };
  const res = await service.handleWakeDetected({ target: "assistant", activationId: "w-2" });
  assert.deepEqual([res.success, res.reason, chimes], [false, "ASSISTANT_NOT_READY", 0]);
  assert.equal(launches[0].opts.intent.notice.message, "Voice needs your AppMage Account or your own Deepgram account.");
  assert.equal(launches[0].opts.intent.notice.action, "account-sign-in");
  service.destroy();
});

test("regression: the wake word with an own account that can't talk says so (not silence, not 'sign in to use the Assistant')", async () => {
  const launches = [];
  const readiness = computeAssistantReadiness({ connectivity: { state: "available" }, backends: [OWN_CHAT_ONLY] });
  const services = new Map([
    ["AudioFocusService", { requestActivation: () => ({ allowed: true }) }],
    ["OSConfigurationService", { getSettings: async () => ({}) }],
    ["DesktopAppRegistryService", { launchApp: async (id, opts) => { launches.push({ id, opts }); return { success: true }; } }],
    ["AIAgentService", {
      settingsStore: { read: async () => ({ wakeWord: { enabled: true, routes: { assistant: { enabled: true } } } }) },
      backendManager: { getReadiness: async () => readiness },
    }],
  ]);
  const service = new WakeActivationService({ getService: async (n) => services.get(n) || (n === "DesktopWindowService" ? screenLock() : null), io: { emit() {} } });
  await service.initialize();
  service.playActivationSound = async () => {};
  await service.handleWakeDetected({ target: "assistant", activationId: "w-3" });
  assert.equal(launches[0].opts.intent.notice.message, VOICE_SENTENCES.needsDeepgram);
  service.destroy();
});

// ── the allowance windows ───────────────────────────────────────────────────────────────────

const USAGE = {
  plan: "Free",
  models: [{ id: "appmage-basic", weight: 1 }],
  pool: { used: 300, free: 1000, unit: "1k tokens" },
  limits: [
    { featureKey: "AiPoolLlm", window: "5h", scope: "user", used: 85, maxUnits: 100, remaining: 15, resetsAt: "2026-12-16T12:30:00.000Z" },
    { featureKey: "AiPoolStt", window: "5h", scope: "user", used: 10, maxUnits: 100, remaining: 90, resetsAt: "2026-12-16T12:30:00.000Z" },
    { featureKey: "AiPoolLlm", window: "7d", scope: "subscription", used: 200, maxUnits: 500, remaining: 300, resetsAt: "2026-12-21T08:00:00.000Z" },
  ],
};

test("windows: 5 hours, week and month from the usage already read; the fullest pool is the window", () => {
  const windows = allowanceWindows(USAGE);
  assert.deepEqual(windows.map((w) => [w.id, w.percent, w.resetsAt]), [
    ["5h", 85, "2026-12-16T12:30:00.000Z"], ["7d", 40, "2026-12-21T08:00:00.000Z"], ["month", 30, null],
  ]);
  assert.equal(nearestLimit(windows).id, "5h");
  assert.equal(nearestLimit(allowanceWindows({ pool: { used: 10, free: 100 } })), null);
  // Settings reads them from the backend.
  assert.deepEqual(appMageCloudBackend(USAGE).cloud.windows.map((w) => w.id), ["5h", "7d", "month"]);
});

test("AppMageAccountService keeps the portal's limits in the usage it already reads (no extra request)", async () => {
  const svc = new AppMageAccountService({ getService: async () => null, io: { emit() {} } });
  svc.log = quiet;
  svc.activeLogin = async () => ({ secret: "r", attributes: { scope: "ai", email: "a@example.test", portalUrl: "http://portal.test" } });
  svc.accessToken = async () => "tok";
  svc.machine = async () => ({ enrolled: false });
  svc.portalRpc = async () => null;
  svc.allowanceNoticesPath = path.join(os.tmpdir(), `unused-${process.pid}.json`);
  svc.fetchImpl = async () => new Response(JSON.stringify({ ok: true, ...USAGE }), { status: 200, headers: { "content-type": "application/json" } });
  const status = await svc.aiUsageStatus({ fresh: true });
  assert.equal(status.value.limits.length, 3);
  assert.equal(allowanceWindows(status.value)[0].id, "5h");
});

// ── the ~80% notice ─────────────────────────────────────────────────────────────────────────

test("notice: once at ~80% of the window that runs out first, once per period, with View usage and Upgrade", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ai-allowance-"));
  try {
    const shown = [];
    const make = () => new AiAllowanceNotifier({ file: path.join(dir, "marks.json"), notify: async (n) => { shown.push(n); }, text: async () => (k, p = {}) => Object.entries(p).reduce((s, [a, b]) => s.replaceAll(`{${a}}`, String(b)), k), now: () => NOW, log: quiet });
    const notifier = make();
    await notifier.check(USAGE);
    await notifier.check(USAGE);
    assert.equal(shown.length, 1, "once per period");
    assert.match(shown[0].text, /^You've used 85% of this 5-hour window's AI\. It resets at /u);
    assert.deepEqual(shown[0].actions.map((a) => a.rpc), ["AppMageAccountRpc.openAiUsage", "AppMageAccountRpc.openPlan"]);
    for (const action of shown[0].actions) {
      const [rpc, method] = action.rpc.split(".");
      assert.ok(OSNotificationService.ACTION_ALLOWLIST[rpc]?.includes(method), `${action.rpc} is allowed from a notification`);
    }
    // A restart doesn't repeat it (the marks are kept).
    await make().check(USAGE);
    assert.equal(shown.length, 1);
    // The next 5-hour window is a new period.
    const next = { ...USAGE, limits: USAGE.limits.map((l) => (l.window === "5h" ? { ...l, resetsAt: "2026-12-16T18:00:00.000Z" } : l)) };
    await make().check(next);
    assert.equal(shown.length, 2);
    const saved = JSON.parse(await readFile(path.join(dir, "marks.json"), "utf8"));
    assert.equal(saved["5h"], "2026-12-16T18:00:00.000Z");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("notice: the monthly pool (no reset time from the portal) tells again after it drops back (a new month)", async () => {
  const shown = [];
  const notifier = new AiAllowanceNotifier({ notify: async (n) => { shown.push(n); }, text: async () => (k, p = {}) => Object.entries(p).reduce((s, [a, b]) => s.replaceAll(`{${a}}`, String(b)), k), now: () => NOW });
  await notifier.check({ pool: { used: 900, free: 1000 } });
  await notifier.check({ pool: { used: 950, free: 1000 } });
  assert.equal(shown.length, 1);
  assert.equal(shown[0].text, "You've used 90% of this month's AI.");
  await notifier.check({ pool: { used: 5, free: 1000 } });
  await notifier.check({ pool: { used: 820, free: 1000 } });
  assert.equal(shown.length, 2);
});

test("notice: not shown and not marked when there is nowhere to show it", async () => {
  const notifier = new AiAllowanceNotifier({ notify: async () => { throw new Error("No notification service"); }, text: async () => (k) => k, log: quiet });
  await notifier.check(USAGE);
  let shown = 0;
  notifier.notify = async () => { shown += 1; };
  await notifier.check(USAGE);
  assert.equal(shown, 1, "tried again on the next read");
});

// ── used up: the words ──────────────────────────────────────────────────────────────────────

test("used up: which window and when it's back, plus what to do; never 'payment required'", () => {
  const opts = { language: "en-GB", now: NOW, timeZone: "UTC" };
  assert.equal(allowanceSentence({ window: "5h", resetsAt: "2026-12-16T14:00:00.000Z" }, opts),
    "You've used this 5-hour window's AI. It's back at 14:00. You can upgrade, or add your own AI account in Settings.");
  assert.match(allowanceSentence({ window: "7d", resetsAt: "2026-12-21T08:00:00.000Z" }, opts), /^You've used this week's AI\. It's back on Monday,? 21 December\. You can upgrade/u);
  assert.equal(allowanceSentence({ window: "month", resetsAt: null }, opts),
    "You've used this month's AI. It's back soon. You can upgrade, or add your own AI account in Settings.");
  for (const s of Object.values(ALLOWANCE_SENTENCES.usedUp)) assert.doesNotMatch(s, /payment|credit/iu);
});

test("used up: the refusal is completed from the usage windows; a guess only when nothing says", () => {
  const windows = allowanceWindows({ limits: [{ window: "7d", used: 500, maxUnits: 500, resetsAt: "2026-12-21T08:00:00.000Z" }] });
  assert.deepEqual(completeRefusal(allowanceRefusal({ code: "USAGE_LIMIT" }), windows, NOW), { window: "7d", resetsAt: "2026-12-21T08:00:00.000Z" });
  assert.deepEqual(completeRefusal(allowanceRefusal({ code: "USAGE_LIMIT", resetsAt: "2026-12-16T12:00:00Z" }), [], NOW), { window: "5h", resetsAt: "2026-12-16T12:00:00.000Z" });
  assert.deepEqual(completeRefusal(allowanceRefusal({ code: "POOL_EMPTY" }), [], NOW), { window: "month", resetsAt: null });
  assert.equal(allowanceRefusal({ code: "MODEL_NOT_IN_PLAN" }), null);
  assert.equal(billingFailure({ status: 429, code: "USAGE_LIMIT" }), ALLOWANCE_USED);
  assert.ok(accountCooldownMs({ code: "USAGE_LIMIT", resetsAt: new Date(Date.now() + 3 * 3600_000).toISOString() }) > 2 * 3600_000, "skipped until the window opens");
  assert.equal(failoverNotice({ fromProviderId: "appmage-cloud", fromName: "AppMage Cloud", toName: "OpenAI", toProviderId: "openai", reason: ALLOWANCE_USED }),
    "AppMage Cloud has used up its AI allowance for now, so OpenAI answered.");
});

function converseHarness(error) {
  const svc = new AIAgentService({ getService: async () => null, io: { emit: () => {} } }, {});
  svc.log = quiet;
  svc.triggerRunner = {};
  svc.identity = { requireCurrentUser: () => ({ home: "/tmp/fake-home" }) };
  const appended = [];
  svc._storeForCurrentUser = () => ({
    loadAgentContext: async () => [],
    append: async (threadId, messages) => { appended.push(...messages); },
    incrementUnread: async () => {},
  });
  svc._autoTitleIfNeeded = async () => {};
  svc._activeControllers = new Map();
  svc.resolvePermissionPolicy = () => ({ shell: "approval" });
  svc.getAgentConfig = async () => ({ enabled: true, systemPrompt: "Base." });
  svc.toolLoop = { startTurn: async () => { throw error; } };
  svc._handleLoopOutcome = async (threadId, store, outcome) => ({ type: "message", message: outcome.message });
  svc._traceTurn = () => {};
  // No other account can answer: the failover finds the same one.
  svc.backendManager = {
    resolveBackend: async () => ({ backendId: "appmage-cloud", providerId: "appmage-cloud", model: "appmage-basic" }),
    getReadiness: async () => ({ reason: "ready", chat: true, voice: true }),
    getSystemCapabilities: async () => ({ qualityWarnings: [] }),
    listBackends: async () => [],
  };
  return { svc, appended };
}

test("regression: a used-up 5-hour window with no other account says when it's back, saved in the conversation", async () => {
  const resetsAt = new Date(Date.now() + 2 * 3600_000).toISOString();
  const error = Object.assign(new Error("AppMage Cloud: this period's AI allowance is used up."), { status: 429, code: "USAGE_LIMIT", resetsAt });
  const { svc, appended } = converseHarness(error);
  const outcome = await svc.converse("t-allow", "plan my week", {});
  assert.match(outcome.message.content, /^You've used this 5-hour window's AI\. It's back at .+\. You can upgrade, or add your own AI account in Settings\.$/u);
  assert.doesNotMatch(outcome.message.content, /payment|credit|refused|429/iu);
  assert.equal(appended.at(-1).content, outcome.message.content);
});

test("regression: the month's pool used up (402 POOL_EMPTY) says 'It's back soon.' (the portal gives no reset date), never 'payment required'", async () => {
  const error = Object.assign(new Error("AppMage Cloud: Your Free plan's AI allowance is used up for this month. Upgrade or add credit."), { status: 402, code: "POOL_EMPTY" });
  const { svc } = converseHarness(error);
  const outcome = await svc.converse("t-month", "hi", {});
  assert.equal(outcome.message.content, "You've used this month's AI. It's back soon. You can upgrade, or add your own AI account in Settings.");
});

test("regression: voice says the used-up window out loud too", async () => {
  const engine = new CustomRealtimeVoiceEngine({}, {});
  engine.log = quiet;
  engine.appServer = { getService: async () => null };
  const said = await engine._failureSentence(Object.assign(new Error("x"), { code: "POOL_EMPTY", status: 402 }));
  assert.equal(said, "You've used this month's AI. It's back soon. You can upgrade, or add your own AI account in Settings.");
});
