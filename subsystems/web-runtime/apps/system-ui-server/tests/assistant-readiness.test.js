// first-run-experience-and-connectivity.md §3, §4: one AssistantReadiness state; a
// signed-out person gets the AppMage Account sign-in card, never a silent small local model; a
// message never downloads a model; offline or AppMage Cloud unreachable is one plain sentence,
// saved, shown and spoken; a blip never binds a conversation to a fallback; no response body ever
// reaches the person; the wake word checks before its chime; background work refuses local-only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { computeAssistantReadiness, AssistantReadinessTracker, normalizeConnectivity, CONNECTING_ACCOUNT } from "../src/server/ai/AssistantReadiness.js";
import { AIBackendManager } from "../src/server/ai/AIBackendManager.js";
import { localBackendAvailability } from "../src/server/services/AIInferenceService.js";
import { appMageCloudBackend } from "../src/server/ai/AppMageCloudBackend.js";
import { LocalAiOrchestrator } from "../src/server/ai/LocalAiOrchestrator.js";
import { ModelState } from "../src/server/ai/LocalModelRegistry.js";
import { providerHttpError, isNetworkError, safeErrorText, reachSentence, SENTENCES, FAILURE } from "../src/server/ai/providerFailure.js";
import { billingFailure, SERVICE_BUSY } from "../src/server/helpers/model-account-health.js";
import { GeminiProvider } from "../src/server/ai/providers/GeminiProvider.js";
import { AppMageCloudProvider } from "../src/server/ai/providers/AppMageCloudProvider.js";
import { chooseBackgroundModel, DEFAULT_BACKGROUND_MODEL } from "../src/server/ai/BackgroundModel.js";
import AppMageAccountService from "../src/server/services/AppMageAccountService.js";
import WakeActivationService from "../src/server/services/WakeActivationService.js";
import AIAgentService from "../src/server/services/AIAgentService.js";
import { CustomRealtimeVoiceEngine } from "../src/server/core/voice/engines/CustomRealtimeVoiceEngine.js";
import { screenLock } from "./helpers/screen-lock.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const CLOUD_USAGE = { plan: "Free", models: [{ id: "appmage-basic", weight: 1 }], voice: { stt: { models: [{ id: "appmage-listen" }] }, tts: { models: [{ id: "appmage-speak" }] } } };
const LOCAL_OFF = { id: "local-ai-engine", name: "Local AI (on-device)", type: "local", providerId: "local-ai-engine", capabilities: ["chat", "tool-agent", "stt", "stt-realtime", "tts", "tts-streaming"], health: "off" };
const LOCAL_ON = { ...LOCAL_OFF, health: "healthy", capabilities: ["chat", "tool-agent"] };

// ── readiness ────────────────────────────────────────────────────────────────────────────────

test("readiness: signed out with the local model off (the default) is needs-account, with the sign-in action", () => {
  const r = computeAssistantReadiness({ connectivity: { state: "available" }, backends: [LOCAL_OFF] });
  assert.deepEqual([r.chat, r.voice, r.reason, r.action], [false, false, "needs-account", "account-sign-in"]);
  assert.equal(r.message, SENTENCES.needsAccount);
});

test("readiness: signed out and offline asks to connect first, not to sign in (signing in needs the internet)", () => {
  const off = computeAssistantReadiness({ connectivity: { state: "unavailable" }, backends: [LOCAL_OFF] });
  assert.deepEqual([off.chat, off.reason, off.message], [false, "offline", SENTENCES.offline]);
  const portal = computeAssistantReadiness({ connectivity: { state: "blocked", captivePortalUrl: "http://portal.test/" }, backends: [LOCAL_OFF] });
  assert.equal(portal.reason, "captive-portal");
  const unknown = computeAssistantReadiness({ connectivity: { state: "unknown" }, backends: [LOCAL_OFF] });
  assert.equal(unknown.reason, "needs-account");
});

test("readiness: a local model the person chose and downloaded is local-only, still offering sign-in", () => {
  const r = computeAssistantReadiness({ connectivity: { state: "unavailable" }, backends: [LOCAL_ON] });
  assert.deepEqual([r.chat, r.voice, r.reason, r.action], [true, false, "local-only", "account-sign-in"]);
});

test("readiness: signed in but offline / behind a captive portal / portal unreachable each say their own sentence", () => {
  const cloud = appMageCloudBackend(CLOUD_USAGE);
  const offline = computeAssistantReadiness({ connectivity: { state: "unavailable" }, backends: [cloud, LOCAL_OFF] });
  assert.deepEqual([offline.chat, offline.reason, offline.action, offline.message], [false, "offline", "network-settings", SENTENCES.offline]);
  const portal = computeAssistantReadiness({ connectivity: { state: "blocked", captivePortalUrl: "http://login.example/" }, backends: [cloud] });
  assert.deepEqual([portal.reason, portal.action, portal.captivePortalUrl], ["captive-portal", "network-sign-in", "http://login.example/"]);
  const down = computeAssistantReadiness({ connectivity: { state: "available" }, backends: [appMageCloudBackend(null, { signedIn: true, reachable: false })] });
  assert.deepEqual([down.chat, down.reason, down.action, down.message], [false, "portal-unreachable", "retry", SENTENCES.portalUnreachable]);
});

test("readiness: unknown connectivity is never offline; a missing signal is unknown", () => {
  const r = computeAssistantReadiness({ connectivity: null, backends: [appMageCloudBackend(CLOUD_USAGE)] });
  assert.deepEqual([r.chat, r.voice, r.reason, r.connectivity], [true, true, "ready", "unknown"]);
  assert.equal(normalizeConnectivity({ state: "weird" }).state, "unknown");
});

test("readiness tracker: pushes 'assistant-readiness-changed' only when it changes, and follows connectivity-changed", async () => {
  const emitted = [];
  const listeners = new Map();
  const appServer = { io: { emit: (e, p) => emitted.push([e, p]), on: (e, f) => listeners.set(e, f), off: (e) => listeners.delete(e) } };
  let state = "available";
  const tracker = new AssistantReadinessTracker({ appServer, listBackends: async () => [appMageCloudBackend(CLOUD_USAGE)], connectivity: async () => ({ state }) });
  tracker.start();
  await tracker.refresh();
  await tracker.refresh();
  assert.equal(emitted.filter(([e]) => e === "assistant-readiness-changed").length, 1);
  state = "unavailable";
  listeners.get("connectivity-changed")();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(emitted.at(-1)[1].reason, "offline");
  tracker.stop();
  assert.equal(listeners.size, 0);
});

test("readiness: while the AppMage Account sign-in is under way it says 'Connecting your AppMage Account…', no error and no sign-in button", () => {
  const r = computeAssistantReadiness({ connectivity: { state: "available" }, backends: [LOCAL_OFF], accountPending: true });
  assert.deepEqual([r.chat, r.voice, r.reason, r.connecting, r.action, r.voiceAction], [false, false, "needs-account", true, null, null]);
  assert.equal(r.message, CONNECTING_ACCOUNT);
  assert.equal(r.voiceMessage, CONNECTING_ACCOUNT);
  // Offline comes first (signing in needs the internet); signed in already, the account answers.
  assert.equal(computeAssistantReadiness({ connectivity: { state: "unavailable" }, backends: [LOCAL_OFF], accountPending: true }).connecting, false);
  const signedIn = computeAssistantReadiness({ connectivity: { state: "available" }, backends: [appMageCloudBackend(CLOUD_USAGE)], accountPending: true });
  assert.deepEqual([signedIn.reason, signedIn.voice, signedIn.connecting, signedIn.voiceMessage], ["ready", true, false, null]);
});

test("readiness tracker: re-evaluates on appmage-account-changed, from connecting straight to ready (no polling, no own online check)", async () => {
  const emitted = [];
  const listeners = new Map();
  const appServer = { io: { emit: (e, p) => emitted.push([e, p]), on: (e, f) => listeners.set(e, f), off: (e) => listeners.delete(e) } };
  let pending = false;
  let backends = [LOCAL_OFF];
  let connectivityReads = 0;
  const tracker = new AssistantReadinessTracker({ appServer, listBackends: async () => backends, connectivity: async () => { connectivityReads += 1; return { state: "available" }; }, accountPending: async () => pending, settings: async () => null });
  tracker.start();
  assert.equal((await tracker.refresh()).voiceMessage, "Voice needs your AppMage Account or your own Deepgram account.");
  pending = true; // AppMageAccountService.startSignIn: changed()
  listeners.get("appmage-account-changed")();
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual([emitted.at(-1)[1].connecting, emitted.at(-1)[1].voiceMessage], [true, CONNECTING_ACCOUNT]);
  pending = false; backends = [appMageCloudBackend(CLOUD_USAGE), LOCAL_OFF]; // signed in: changed()
  listeners.get("appmage-account-changed")();
  await new Promise((r) => setTimeout(r, 5));
  const last = emitted.at(-1)[1];
  assert.deepEqual([last.reason, last.voice, last.connecting, last.voiceMessage], ["ready", true, false, null]);
  assert.equal(emitted.length, 3, "one push per change");
  assert.equal(connectivityReads, 3, "the one connectivity signal, read once per change");
  tracker.stop();
});

test("readiness tracker: by default asks AppMageAccountService.signInPending (a local state, not a request)", async () => {
  const accounts = { signInPending: () => true };
  const tracker = new AssistantReadinessTracker({ appServer: { getService: async (n) => (n === "AppMageAccountService" ? accounts : null) }, listBackends: async () => [LOCAL_OFF], connectivity: async () => ({ state: "available" }), settings: async () => null });
  assert.equal((await tracker.refresh()).connecting, true);
});

// ── the on-device model: only when chosen and downloaded; never downloaded by a turn ────────

test("local engine: off by default even with a model on disk; chosen without a model is not-downloaded; chosen and downloaded serves only what is on disk", () => {
  const caps = ["chat", "tool-agent", "embeddings", "stt", "stt-realtime", "tts", "tts-streaming"];
  const catalog = [{ id: "llm-a", kind: "llm" }, { id: "stt-a", kind: "stt" }, { id: "tts-a", kind: "tts" }];
  const downloaded = { "llm-a": { state: ModelState.DOWNLOADED } };
  assert.equal(localBackendAvailability({ settings: { routing: { chat: { mode: "auto" } } }, states: downloaded, catalog, capabilities: caps }).health, "off");
  const chosen = { routing: { chat: { mode: "fixed", backendId: "local-ai-engine", model: "llm-a" } } };
  assert.equal(localBackendAvailability({ settings: chosen, states: {}, catalog, capabilities: caps }).health, "not-downloaded");
  const ready = localBackendAvailability({ settings: chosen, states: downloaded, catalog, capabilities: caps });
  assert.equal(ready.health, "healthy");
  assert.deepEqual(ready.capabilities, ["chat", "tool-agent"], "no voice: its models are not on disk");
  assert.equal(localBackendAvailability({ settings: { localAi: { enabled: true } }, states: downloaded, catalog, capabilities: caps }).health, "healthy");
});

function managerWith({ local = "off", cloud = null, accounts = [], routing = null } = {}) {
  const accountService = { _serviceDefaults: {}, listAccounts: async () => accounts, resolveCredentials: async () => ({ apiKey: "k" }) };
  const appServer = { getService: (name) => (name === "UserAccountService" ? accountService : null) };
  const m = new AIBackendManager(appServer, { isRegisteredProvider: () => true }, { read: async () => (routing ? { routing } : {}) });
  m.log = quiet;
  m.registerLocalBackend({ id: "local-ai-engine", name: "Local AI (on-device)", providerId: "local-ai-engine", capabilities: ["chat", "tool-agent"],
    availability: async () => (local === "healthy" ? { health: "healthy", capabilities: ["chat", "tool-agent"], downloaded: { llm: ["llm-a"] } } : { health: local }) });
  if (cloud) m.registerBackendSource(async () => cloud);
  return m;
}

test("regression: signed out, the on-device model is not 'healthy' and is not chosen silently", async () => {
  const m = managerWith({ local: "off" });
  assert.deepEqual(await m.listBackends({ healthyOnly: true }), []);
  await assert.rejects(m.resolveBackend({ activity: "chat", requireAgentAccess: true }), { code: FAILURE.NO_AI_BACKEND });
});

test("a chosen, downloaded local model is used, with a model that is on disk", async () => {
  const resolved = await managerWith({ local: "healthy" }).resolveBackend({ activity: "chat" });
  assert.equal(resolved.backendId, "local-ai-engine");
  assert.equal(resolved.model, "llm-a");
});

test("regression: a turn never downloads a model (the orchestrator refuses; the registry keeps its state)", async () => {
  const downloads = [];
  const states = new Map();
  const orchestrator = new LocalAiOrchestrator(null, {
    runnerLauncher: { start: async () => ({ host: "127.0.0.1", port: 1 }), stop: async () => {}, isAlive: async () => true },
    hardwareProfiler: { getProfile: async () => ({ budget: { idleUnloadSeconds: 60, cgroupMemMaxMb: 2560 }, ramAvailableMb: 8000 }) },
    catalogService: { getEntry: (id) => ({ id, kind: "llm" }) },
    downloadService: { downloadEntry: async (entry) => { downloads.push(entry.id); } },
    registry: { reconcile: async () => ({}), getState: (id) => states.get(id) || { state: ModelState.NOT_DOWNLOADED }, markDownloading: (id) => states.set(id, { state: ModelState.DOWNLOADING }), markDownloaded: (id) => states.set(id, { state: ModelState.DOWNLOADED }), markError: (id, reason) => states.set(id, { state: ModelState.ERROR, reason }) },
    computeEligibility: () => ({ runnable: true, variant: { ramRequiredMB: 100 } }),
  });
  await assert.rejects(orchestrator.ensureRunner("llm-x", "model-x"), { code: "LOCAL_MODEL_NOT_DOWNLOADED" });
  assert.deepEqual(downloads, []);
  assert.equal(states.get("model-x")?.state ?? ModelState.NOT_DOWNLOADED, ModelState.NOT_DOWNLOADED);
});

// ── AppMage Cloud while the portal can't be reached ────────────────────────────────────────

function accountService({ fetchImpl, now }) {
  const service = new AppMageAccountService({ io: { emit() {} }, getService: async () => null }, {});
  service.log = quiet;
  service.activeLogin = async () => ({ secret: "REFRESH", attributes: { scope: "account ai", email: "me@example.com", portalUrl: "http://portal.test" } });
  service.accessToken = async () => "ACCESS";
  service.portalRpc = async () => null;
  service.machine = async () => ({ enrolled: false });
  service.fetchImpl = fetchImpl;
  return service;
}

test("regression: a network failure keeps the last good AppMage Cloud snapshot, is retried soon (not cached for 60 s), one read at a time", async () => {
  let mode = "ok";
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    await new Promise((r) => setTimeout(r, 5));
    if (mode === "down") throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
    return { ok: true, status: 200, json: async () => ({ ok: true, plan: "Free", models: [{ id: "appmage-basic", weight: 1 }] }) };
  };
  const service = accountService({ fetchImpl });
  const first = await service.aiUsageStatus({ fresh: true });
  assert.equal(first.reachable, true);
  mode = "down";
  const [a, b] = await Promise.all([service.aiUsageStatus({ fresh: true }), service.aiUsageStatus({ fresh: true })]);
  assert.equal(calls, 2, "two callers during one read share it");
  assert.equal(a, b);
  assert.deepEqual([a.reachable, a.signedIn, a.value?.models?.[0]?.id], [false, true, "appmage-basic"], "last good models kept");
  // Cached only briefly: after the retry window the portal is asked again (not after a minute).
  service._aiUsage.at -= 11_000;
  mode = "ok";
  assert.equal((await service.aiUsageStatus()).reachable, true);
  assert.equal(calls, 3);
});

test("regression: AppMage Cloud stays listed as 'unreachable' instead of being dropped; a bound conversation hears 'can't reach', not 'not configured'", async () => {
  const cloud = appMageCloudBackend(null, { signedIn: true, reachable: false });
  assert.equal(cloud.health, "unreachable");
  const m = managerWith({ local: "off", cloud });
  await assert.rejects(m.resolveBackend({ activity: "chat", threadBackendId: "appmage-cloud", threadModel: "appmage-basic" }), { code: FAILURE.BACKEND_UNREACHABLE });
  await assert.rejects(m.resolveBackend({ activity: "chat" }), { code: FAILURE.BACKEND_UNREACHABLE });
  assert.equal(appMageCloudBackend(null, { signedIn: false, reachable: true }), null, "signed out: not listed");
});

test("regression: a fallback picked because AppMage Cloud is unreachable is marked, so the new conversation is not bound to it", async () => {
  const cloud = appMageCloudBackend(CLOUD_USAGE, { signedIn: true, reachable: false });
  const resolved = await managerWith({ local: "healthy", cloud }).resolveBackend({ activity: "chat" });
  assert.equal(resolved.backendId, "local-ai-engine");
  assert.equal(resolved.fallback, true);
  const normal = await managerWith({ local: "healthy", cloud: appMageCloudBackend(CLOUD_USAGE) }).resolveBackend({ activity: "chat" });
  assert.equal(normal.backendId, "appmage-cloud");
  assert.equal(normal.fallback, undefined);
});

// ── a failed turn: saved, translated, spoken; never a response body ───────────────────────────

function converseHarness({ resolveBackend, readiness }) {
  const svc = new AIAgentService({ getService: async () => null, io: { emit: () => {} } }, {});
  svc.log = quiet;
  svc.triggerRunner = {};
  svc.identity = { requireCurrentUser: () => ({ home: "/tmp/fake-home" }) };
  const appended = [];
  const bound = [];
  svc._storeForCurrentUser = () => ({
    loadAgentContext: async () => [],
    append: async (threadId, messages, usage, options) => { appended.push(...messages); bound.push(options || {}); },
    incrementUnread: async () => {},
  });
  svc._autoTitleIfNeeded = async () => {};
  svc._activeControllers = new Map();
  svc.resolvePermissionPolicy = () => ({ shell: "approval" });
  svc.getAgentConfig = async () => ({ enabled: true, systemPrompt: "Base." });
  svc.toolLoop = { startTurn: async () => ({ type: "message", message: { role: "assistant", content: "ok" } }) };
  svc._handleLoopOutcome = async (threadId, store, outcome) => ({ type: "message", message: outcome.message });
  svc._traceTurn = () => {};
  svc.backendManager = { resolveBackend, getReadiness: async () => readiness, getSystemCapabilities: async () => ({ qualityWarnings: [] }) };
  return { svc, appended, bound };
}

test("regression: choosing the backend fails inside the turn: the message and one plain sentence are saved and returned", async () => {
  const { svc, appended } = converseHarness({
    resolveBackend: async () => { throw Object.assign(new Error("AppMage Cloud could not be reached."), { code: FAILURE.BACKEND_UNREACHABLE, providerId: "appmage-cloud" }); },
    readiness: { reason: "ready", chat: true, voice: true },
  });
  const outcome = await svc.converse("t1", "what's on today", {});
  assert.equal(outcome.type, "message");
  assert.equal(outcome.message.content, SENTENCES.portalUnreachable);
  assert.deepEqual(appended.map((m) => [m.role, m.content]), [["user", "what's on today"], ["assistant", SENTENCES.portalUnreachable]]);
});

test("offline with nothing on this computer to answer: the turn says so at once, without trying the network", async () => {
  let tried = 0;
  const { svc, appended } = converseHarness({
    resolveBackend: async () => { tried += 1; return { backendId: "appmage-cloud", providerId: "appmage-cloud", model: "appmage-basic" }; },
    readiness: { reason: "offline", chat: false, voice: false, message: SENTENCES.offline },
  });
  const outcome = await svc.converse("t3", "hi", {});
  assert.equal(outcome.message.content, SENTENCES.offline);
  assert.equal(tried, 0);
  assert.equal(appended[0].content, "hi", "the person's message is kept");
});

test("a backend picked as a fallback does not bind a new conversation", async () => {
  const { svc, bound } = converseHarness({
    resolveBackend: async () => ({ backendId: "local-ai-engine", providerId: "local-ai-engine", model: "llm-a", name: "Local", fallback: true }),
    readiness: { reason: "local-only", chat: true },
  });
  await svc.converse("t2", "hi", {});
  assert.equal(bound[0].backendId, undefined);
});

test("errors: a 502 HTML page is PROVIDER_UNAVAILABLE with no body; network failures are not billing; text is safe", async () => {
  const provider = new GeminiProvider({}, {});
  await provider.initialize({ apiKey: "k", model: "gemini-x" });
  provider.fetchWithRetry = async () => new Response("<!DOCTYPE html><html><title>502 Bad gateway</title><body>cloudflare billing</body></html>", { status: 502 });
  await assert.rejects(provider.chat([{ role: "user", content: "hi" }]), (error) => error.code === "PROVIDER_UNAVAILABLE" && !/html|cloudflare/i.test(error.message));
  assert.equal(billingFailure(providerHttpError("Gemini", 520, "<html>x</html>")), SERVICE_BUSY);
  assert.equal(billingFailure(Object.assign(new Error("AppMage Cloud could not be reached."), { code: FAILURE.NETWORK_UNREACHABLE })), null);
  assert.ok(isNetworkError(Object.assign(new TypeError("fetch failed"), { cause: { code: "EAI_AGAIN" } })));
  assert.ok(!isNetworkError(Object.assign(new Error("stopped"), { name: "AbortError" })));
  assert.equal(safeErrorText('Gemini API error: 400 {"error":{"message":"bad"}} see https://x.test/a'), "Gemini API error: 400");
  assert.equal(reachSentence({ code: FAILURE.NETWORK_UNREACHABLE, provider: "AppMage Cloud" }, { reason: "ready" }).key, SENTENCES.portalUnreachable);
  assert.equal(reachSentence({ code: FAILURE.NO_AI_BACKEND }, { reason: "needs-account" }).key, SENTENCES.needsAccount);
});

test("regression: an AppMage Cloud sign-in refresh that can't reach the portal is 'could not be reached', not the library's words", async () => {
  const provider = new AppMageCloudProvider({}, {});
  await provider.initialize({ model: "appmage-basic", providerSettings: { account: { portalUrl: async () => "http://portal.test", accessToken: async () => { throw new TypeError("Unable to connect. Is the computer able to access the url?"); } } } });
  await assert.rejects(provider.fetchWithRetry("http://portal.test/x", {}), (error) => error.code === FAILURE.NETWORK_UNREACHABLE && error.message === "AppMage Cloud could not be reached.");
});

test("regression: voice says a turn that failed outright, instead of only logging it", async () => {
  const engine = new CustomRealtimeVoiceEngine({}, {});
  engine.threadId = "avatar-live";
  engine.log = quiet;
  const audio = [], captions = [];
  engine.on("audio_chunk", (pcm) => audio.push(Buffer.from(pcm).toString()));
  engine.on("transcript", (t) => { if (t.speaker === "assistant" && t.isFinal) captions.push(t.text); });
  engine.aiInfManager = { async *streamSpeech(model, queue) { for await (const text of queue) yield Buffer.from(text); } };
  engine.agentService = {
    converse: async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } }); },
    takeVoiceEndRequest: () => null,
    backendManager: { getReadiness: async () => ({ reason: "offline" }) },
  };
  await engine._processTurn("hey what's the weather");
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(captions, [SENTENCES.offline]);
  assert.deepEqual(audio, [SENTENCES.offline]);
});

// ── the wake word and background agents ───────────────────────────────────────────────────

test("regression: the wake word checks readiness BEFORE the chime; not ready shows why in the pill, no chime", async () => {
  const launches = [];
  let chimes = 0;
  const services = new Map([
    ["AudioFocusService", { requestActivation: () => ({ allowed: true }) }],
    ["OSConfigurationService", { getSettings: async () => ({}) }],
    ["DesktopAppRegistryService", { launchApp: async (id, opts) => { launches.push({ id, opts }); return { success: true }; } }],
    ["AIAgentService", {
      settingsStore: { read: async () => ({ wakeWord: { enabled: true, routes: { assistant: { enabled: true } } } }) },
      backendManager: { getReadiness: async () => ({ chat: false, voice: false, reason: "needs-account", action: "account-sign-in", message: SENTENCES.needsAccount }) },
    }],
  ]);
  const service = new WakeActivationService({ getService: async (n) => services.get(n) || (n === "DesktopWindowService" ? screenLock() : null), io: { emit() {} } });
  await service.initialize();
  service.playActivationSound = async () => { chimes += 1; };
  const res = await service.handleWakeDetected({ target: "assistant", activationId: "w-1" });
  assert.deepEqual([res.success, res.reason, chimes], [false, "ASSISTANT_NOT_READY", 0]);
  assert.equal(launches[0].opts.intent.notice.message, SENTENCES.needsAccount);
  assert.equal(launches[0].opts.intent.notice.action, "account-sign-in");
  service.destroy();
});

test("regression: background agents refuse when only the on-device model could run them", () => {
  const local = { id: "local-ai-engine", type: "local", providerId: "local-ai-engine", capabilities: ["chat"], health: "healthy" };
  const onLocalParent = chooseBackgroundModel({ parent: { backendId: "local-ai-engine" }, setting: DEFAULT_BACKGROUND_MODEL, backends: [local] });
  assert.equal(onLocalParent.refused, "local-only");
  const noParent = chooseBackgroundModel({ parent: null, setting: null, backends: [local] });
  assert.equal(noParent.refused, "local-only");
  const cloud = { id: "appmage-cloud", type: "cloud_api", providerId: "appmage-cloud", capabilities: ["chat"], health: "healthy", cloud: { models: [{ id: "appmage-basic", weight: 1 }] } };
  assert.equal(chooseBackgroundModel({ parent: null, setting: DEFAULT_BACKGROUND_MODEL, backends: [cloud, local] }).refused, undefined);
});
