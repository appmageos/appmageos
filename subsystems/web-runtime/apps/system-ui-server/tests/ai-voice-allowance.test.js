// Voice (listening and speech through the portal's Deepgram proxy) is limited by
// the same AI allowance windows. The proxy refuses with {code: USAGE_LIMIT|POOL_EMPTY, window,
// resetsAt}: on its HTTP answers, and as the WebSocket close reason when a live session runs out.
// The voice paths recognise it, end the session cleanly, and say "used up ... back at {time}":
// shown in the pill and saved in the chat; spoken only when speech itself still works. Readiness
// then says voice is off until the window opens, so the wake word shows the note, not the chime.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DeepgramProvider } from "../src/server/ai/providers/DeepgramProvider.js";
import { gatewayRefusal } from "../src/server/ai/providers/AppMageCloudProvider.js";
import { allowanceFromClose, allowanceFromBody, allowanceRefusal } from "../src/server/ai/aiAllowance.js";
import { AssistantReadinessTracker } from "../src/server/ai/AssistantReadiness.js";
import { appMageCloudBackend } from "../src/server/ai/AppMageCloudBackend.js";
import { CustomRealtimeVoiceEngine } from "../src/server/core/voice/engines/CustomRealtimeVoiceEngine.js";
import WakeActivationService from "../src/server/services/WakeActivationService.js";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { computeAssistantReadiness } from "../src/server/ai/AssistantReadiness.js";
import { localVoicePicked } from "../src/server/ai/voicePolicy.js";
import { SENTENCES } from "../src/server/ai/providerFailure.js";
import { CLIPS_MANIFEST, VOICE_SENTENCES, allowanceClipKey, clipProblems, loadClipDictionaries } from "../src/server/ai/systemSentences.js";
import { SystemSentencePlayer } from "../src/server/core/voice/SystemSentencePlayer.js";
import { screenLock } from "./helpers/screen-lock.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const MONTH = "You've used this month's AI. It's back soon. You can upgrade, or add your own AI account in Settings.";
const closeFrame = (body, code = 4000) => ({ code, reason: JSON.stringify(body), wasClean: true });
const soon = (ms) => new Date(Date.now() + ms).toISOString();

/** A DeepgramProvider whose sockets are fakes the test closes. */
function provider() {
  const p = new DeepgramProvider({}, {});
  p.log = quiet;
  p.manager = { log: quiet };
  p.apiConfig = { model: "nova-3" };
  p.baseUrl = "http://portal.test/public/ai/v1/deepgram";
  p.wsBaseUrl = "ws://portal.test/public/ai/v1/deepgram";
  p.activeSockets = new Set();
  p.sockets = [];
  p._authorization = async () => "Bearer t";
  p._openSocket = async () => {
    const listeners = {};
    const ws = { readyState: 1, sent: [], send(d) { this.sent.push(d); }, close() { this.readyState = 3; }, addEventListener(type, fn) { (listeners[type] ||= []).push(fn); } };
    p.sockets.push(ws);
    return ws;
  };
  return p;
}

// ── the refusal shapes ─────────────────────────────────────────────────────────────────────

test("refusal shapes: a close reason (JSON or the bare code), a close code, an HTTP body; nothing else", () => {
  const week = allowanceFromClose(closeFrame({ code: "USAGE_LIMIT", window: "week", resetsAt: "2026-12-21T08:00:00Z" }), { part: "stt" });
  assert.deepEqual([week.code, week.window, week.resetsAt, week.part], ["USAGE_LIMIT", "7d", "2026-12-21T08:00:00.000Z", "stt"]);
  assert.equal(allowanceFromClose({ code: 4402, reason: "POOL_EMPTY" }).window, "month");
  assert.equal(allowanceFromClose({ code: 4402, reason: "" }).code, "POOL_EMPTY");
  assert.equal(allowanceFromClose({ code: 1000, reason: "" }), null);
  assert.equal(allowanceFromClose({ code: 1011, reason: "internal error" }), null);
  assert.equal(allowanceFromBody('{"ok":false,"code":"USAGE_LIMIT","window":"5h","resetsAt":"2026-12-16T14:00:00Z"}').window, "5h");
  assert.equal(allowanceFromBody("<html>bad gateway</html>"), null);
  // The chat gateway's refusals carry window and resetsAt too now.
  const month = gatewayRefusal(402, { code: "POOL_EMPTY", window: "month", resetsAt: "2027-01-01T00:00:00Z" });
  assert.deepEqual(allowanceRefusal(month), { window: "month", resetsAt: "2027-01-01T00:00:00.000Z" });
});

// ── DeepgramProvider (AppMage Cloud voice is DeepgramProvider through the portal) ──────────

test("listening: a refusal close ends the connection with the refusal, and is not mistaken for refused expected terms", async () => {
  DeepgramProvider.keytermsRefused = false;
  const p = provider();
  const states = [];
  const errors = [];
  await p.startLiveTranscription({ keyterms: ["Settings"], callbacks: { onConnectionStateChange: (state, info) => states.push([state, info?.refusal?.code || null]), onError: (e) => errors.push(e) } });
  // Closed before it opened, like a refusal at once.
  p.sockets[0].onclose(closeFrame({ code: "USAGE_LIMIT", window: "5h", resetsAt: "2026-12-16T14:00:00Z" }));
  assert.deepEqual(states, [["closed", "USAGE_LIMIT"]]);
  assert.equal(errors[0].code, "USAGE_LIMIT");
  assert.equal(errors[0].part, "stt");
  assert.equal(DeepgramProvider.keytermsRefused, false, "expected terms stay on: the refusal was the allowance");
});

test("speech: a refusal close mid-reply ends the stream with the refusal (not a silent end)", async () => {
  const p = provider();
  async function* words() { yield "Hello there. "; await new Promise((r) => setTimeout(r, 30)); }
  const stream = p.streamSpeech(words(), {});
  const next = stream.next();
  await new Promise((r) => setTimeout(r, 5));
  p.sockets[0].onmessage({ data: new Uint8Array([1, 2, 3, 4]).buffer });
  assert.ok(Buffer.isBuffer((await next).value), "audio before the refusal still plays");
  p.sockets[0].onclose(closeFrame({ code: "POOL_EMPTY", window: "month" }, 4402));
  await assert.rejects(stream.next(), (e) => e.code === "POOL_EMPTY" && e.part === "tts");
});

test("one-shot listening and speech: the HTTP refusal body becomes the refusal, not the body as a message", async () => {
  const p = provider();
  p.fetchWithRetry = async () => new Response(JSON.stringify({ ok: false, code: "USAGE_LIMIT", window: "week", resetsAt: "2026-12-21T08:00:00Z" }), { status: 429 });
  await assert.rejects(p.synthesizeSpeech({ text: "hi" }), (e) => e.code === "USAGE_LIMIT" && e.window === "7d" && e.part === "tts" && !/\{/.test(e.message));
  await assert.rejects(p.transcribeAudio({ audioBuffer: Buffer.alloc(4) }), (e) => e.code === "USAGE_LIMIT" && e.part === "stt");
});

// ── the voice engine ───────────────────────────────────────────────────────────────────────

function engine({ streamSpeech } = {}) {
  const e = new CustomRealtimeVoiceEngine({}, {});
  e.log = quiet;
  e.appServer = { getService: async () => null };
  e.threadId = "voice-thread";
  e.voiceSessionId = "vs_test";
  const seen = { noted: [], recorded: [], errors: [], hangups: [], transcripts: [], audio: [], sttOpened: 0, callbacks: null };
  e.agentService = {
    backendManager: { noteVoiceAllowance: (r) => seen.noted.push(r), getReadiness: async () => null },
    recordVoiceFailure: async (threadId, err) => { seen.recorded.push([threadId, err.code]); },
  };
  e.aiInfManager = {
    startLiveTranscription: async (model, options) => { seen.sttOpened += 1; seen.callbacks = options.callbacks; return { sendAudio() {}, close() {} }; },
    streamSpeech: streamSpeech || (async function* (model, queue) { for await (const text of queue) yield Buffer.from(text); }),
  };
  e.on("error", (err) => seen.errors.push(err));
  e.on("hangup", (d) => seen.hangups.push(d));
  e.on("audio_chunk", (pcm) => seen.audio.push(Buffer.from(pcm).toString()));
  e.on("transcript", (t) => { if (t.speaker === "assistant" && t.isFinal) seen.transcripts.push(t.text); });
  return { e, seen };
}

test("regression: listening refused mid-call ends the session cleanly: said (speech still works), shown, saved; no reconnect", async () => {
  const { e, seen } = engine();
  await e._openSTT();
  seen.callbacks.onConnectionStateChange("closed", { refusal: allowanceFromClose(closeFrame({ code: "POOL_EMPTY", window: "month" }, 4402), { part: "stt" }) });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(seen.sttOpened, 1, "no reconnect into the same refusal");
  assert.deepEqual(seen.audio, [MONTH], "spoken, since speech still works");
  assert.deepEqual(seen.transcripts, [MONTH], "shown in the pill");
  assert.deepEqual(seen.recorded, [["voice-thread", "POOL_EMPTY"]], "saved in the chat");
  assert.equal(seen.noted[0].window, "month", "readiness told");
  assert.equal(seen.errors.length, 1);
  assert.equal(seen.errors[0].message, MONTH);
  assert.deepEqual([seen.errors[0].allowance, seen.errors[0].afterPlayback], [true, true], "the session ends after it has been heard");
});

test("regression: speech refused ends the session with the sentence as text only (it can't be spoken)", async () => {
  const { e, seen } = engine({
    streamSpeech: async function* () { throw allowanceFromClose(closeFrame({ code: "USAGE_LIMIT", window: "5h" }), { part: "tts" }); },
  });
  e.deliverReply("Here is your plan for the week.");
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(seen.audio, []);
  assert.equal(seen.errors.length, 1);
  assert.match(seen.errors[0].message, /^You've used this 5-hour window's AI\. It's back soon\. You can upgrade/u);
  assert.equal(seen.errors[0].afterPlayback, false);
  assert.ok(seen.transcripts.includes(seen.errors[0].message), "shown");
  assert.deepEqual(seen.recorded, [["voice-thread", "USAGE_LIMIT"]]);
});

test("a session without an error listener hangs up instead (no crash)", async () => {
  const { e, seen } = engine();
  e.removeAllListeners("error");
  await e._openSTT();
  seen.callbacks.onConnectionStateChange("closed", { refusal: allowanceFromClose({ code: 4402, reason: "" }, { part: "stt" }) });
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(seen.hangups, [{ afterPlayback: true, reason: "allowance-used-up" }]);
});

// ── readiness and the wake word ────────────────────────────────────────────────────────────

const VOICE_USAGE = { plan: "Free", models: [{ id: "appmage-basic", weight: 1 }], voice: { stt: { models: [{ id: "appmage-nova-3" }] }, tts: { models: [{ id: "appmage-aura-2" }] } } };

test("readiness: voice is off with when it's back while the window is used up, chat still works; back on after", async () => {
  const tracker = new AssistantReadinessTracker({ appServer: null, listBackends: async () => [appMageCloudBackend(VOICE_USAGE)], connectivity: async () => ({ state: "available" }) });
  assert.equal((await tracker.refresh()).voice, true);
  const r = await tracker.noteVoiceAllowance({ window: "5h", resetsAt: soon(80) });
  assert.deepEqual([r.chat, r.voice, r.voiceAction], [true, false, null]);
  assert.match(r.voiceMessage, /^You've used this 5-hour window's AI\. It's back at .+\. You can upgrade/u);
  await new Promise((res) => setTimeout(res, 150));
  assert.equal(tracker.current.voice, true, "voice comes back when the window opens");
  tracker.stop();
});

test("regression: the wake word while voice is used up shows the note and doesn't chime", async () => {
  const tracker = new AssistantReadinessTracker({ appServer: null, listBackends: async () => [appMageCloudBackend(VOICE_USAGE)], connectivity: async () => ({ state: "available" }) });
  await tracker.noteVoiceAllowance({ window: "month", resetsAt: null });
  const launches = [];
  let chimes = 0;
  const services = new Map([
    ["AudioFocusService", { requestActivation: () => ({ allowed: true }) }],
    ["OSConfigurationService", { getSettings: async () => ({}) }],
    ["DesktopAppRegistryService", { launchApp: async (id, opts) => { launches.push({ id, opts }); return { success: true }; } }],
    ["AIAgentService", {
      settingsStore: { read: async () => ({ wakeWord: { enabled: true, routes: { assistant: { enabled: true } } } }) },
      backendManager: { getReadiness: () => tracker.get() },
    }],
  ]);
  const service = new WakeActivationService({ getService: async (n) => services.get(n) || (n === "DesktopWindowService" ? screenLock() : null), io: { emit() {} } });
  await service.initialize();
  service.playActivationSound = async () => { chimes += 1; };
  const res = await service.handleWakeDetected({ target: "assistant", activationId: "w-allow" });
  assert.deepEqual([res.success, res.reason, chimes], [false, "ASSISTANT_NOT_READY", 0]);
  assert.equal(launches[0].opts.intent.notice.message, MONTH);
  service.destroy();
  tracker.stop();
});

// ── the portal's live refusal frame (built 2026-12-16): {"type":"AppMageRefusal", ...} then 4429/4402 ──

test("listening: the AppMageRefusal frame ends the connection once; the 4429 close after it is not reported again", async () => {
  const p = provider();
  const states = [];
  await p.startLiveTranscription({ callbacks: { onConnectionStateChange: (state, info) => states.push([state, info?.refusal?.window || null, info?.refusal?.resetsAt || null]) } });
  const ws = p.sockets[0];
  ws.onopen?.();
  ws.onmessage({ data: JSON.stringify({ type: "AppMageRefusal", ok: false, code: "USAGE_LIMIT", message: "Used up", upgrade: true, window: "5h", scope: "user", resetsAt: "2026-12-16T14:00:00Z" }) });
  // Acted on at the frame, before the close arrives (a close can be slow or lost).
  assert.deepEqual(states.filter(([s]) => s === "closed"), [["closed", "5h", "2026-12-16T14:00:00.000Z"]]);
  ws.onclose(closeFrame({ code: "USAGE_LIMIT", window: "5h", resetsAt: "2026-12-16T14:00:00Z" }, 4429));
  assert.equal(states.filter(([s]) => s === "closed").length, 1, "the close after it is not reported again");
});

test("speech: the AppMageRefusal frame mid-reply ends the stream with the refusal", async () => {
  const p = provider();
  async function* words() { yield "Hello there. "; await new Promise((r) => setTimeout(r, 30)); }
  const stream = p.streamSpeech(words(), {});
  const next = stream.next();
  await new Promise((r) => setTimeout(r, 5));
  p.sockets[0].onmessage({ data: JSON.stringify({ type: "AppMageRefusal", ok: false, code: "POOL_EMPTY", window: "month", resetsAt: null }) });
  p.sockets[0].onclose({ code: 1006, reason: "" }); // the frame alone says why (the close may carry nothing)
  await assert.rejects(next, (e) => e.code === "POOL_EMPTY" && e.window === "month" && e.part === "tts");
});

test("a 4429 close with the portal's reason carries window and reset time", () => {
  const r = allowanceFromClose({ code: 4429, reason: JSON.stringify({ code: "USAGE_LIMIT", window: "7d", resetsAt: "2026-12-21T08:00:00Z" }) });
  assert.deepEqual([r.code, r.window, r.resetsAt], ["USAGE_LIMIT", "7d", "2026-12-21T08:00:00.000Z"]);
});

// ── who gives voice (2026-12-16, ai/voicePolicy.js) ─────────────────────────

const NET = { state: "available" };
const own = (providerId, caps = ["chat", "stt-realtime", "tts", "tts-streaming"]) => ({ id: `acc-${providerId}`, providerId, type: "cloud_api", capabilities: caps, health: "healthy" });
const LOCAL_ALL = { id: "local-ai-engine", providerId: "local-ai-engine", type: "local", capabilities: ["chat", "stt-realtime", "tts", "tts-streaming"], health: "healthy" };

test("regression: readiness gives voice only for AppMage Cloud or own Deepgram; another provider's voice says Deepgram is needed", () => {
  const openai = computeAssistantReadiness({ connectivity: NET, backends: [own("openai")] });
  assert.deepEqual([openai.chat, openai.voice, openai.voiceMessage], [true, false, "Voice needs a Deepgram account. Add one in Settings, or sign in to your AppMage Account."]);
  const deepgram = computeAssistantReadiness({ connectivity: NET, backends: [own("openai", ["chat"]), own("deepgram", ["stt-realtime", "tts", "tts-streaming"])] });
  assert.equal(deepgram.voice, true);
  const out = computeAssistantReadiness({ connectivity: { state: "unknown" }, backends: [] });
  assert.equal(out.voiceMessage, "Voice needs your AppMage Account or your own Deepgram account.");
});

test("regression: on-device voice only when picked; never by default", () => {
  const notPicked = computeAssistantReadiness({ connectivity: NET, backends: [LOCAL_ALL] });
  assert.equal(notPicked.voice, false);
  assert.match(notPicked.voiceMessage, /^On-device AI is answering chat\./u);
  assert.equal(computeAssistantReadiness({ connectivity: NET, backends: [LOCAL_ALL], localVoice: true }).voice, true);
  assert.equal(localVoicePicked({ routing: { "stt-realtime": { mode: "fixed", backendId: "local-ai-engine" } } }, [LOCAL_ALL]), true);
  assert.equal(localVoicePicked({ sttRealtimeProvider: "deepgram" }, [LOCAL_ALL]), false);
});

test("Settings' voice pickers offer AppMage Cloud, own Deepgram and on-device (with its note); Auto is never on-device", async () => {
  const { default: AIAgentService } = await import("../src/server/services/AIAgentService.js");
  const service = Object.create(AIAgentService.prototype);
  service.appServer = null;
  service.providerModels = null;
  service._accountHealth = async () => null;
  const backends = [own("openai"), own("deepgram", ["stt-realtime", "tts-streaming"]), { ...LOCAL_ALL, models: ["moonshine-tiny"] }];
  backends[1].models = ["nova-3"];
  backends[0].models = ["gpt-realtime"];
  service.backendManager = { listBackends: async () => backends, resolveBackend: async () => ({ backendId: "local-ai-engine" }) };
  const { groups, auto } = await service._modelChoices("stt-realtime", null, { ignoreRouting: true });
  assert.deepEqual(groups.map((g) => g.providerId).sort(), ["deepgram", "local-ai-engine"]);
  assert.equal(groups.find((g) => g.local).models[0].note, "Not recommended: still being improved");
  assert.equal(auto.backendId, "acc-deepgram");
});

// ── the pre-recorded system sentences (ai/systemSentences.js, SystemSentencePlayer) ────────

test("clips: every system sentence has a current English and Spanish clip; a changed sentence is stale", async () => {
  const manifest = JSON.parse(await readFile(CLIPS_MANIFEST, "utf8"));
  const dictionaries = await loadClipDictionaries();
  assert.deepEqual(clipProblems(manifest, dictionaries, { exists: existsSync }), []);
  assert.deepEqual(Object.keys(manifest.voices).sort(), ["en", "es"]);
  // One source of words: the clip's key IS the on-screen message key.
  for (const key of [SENTENCES.offline, SENTENCES.captivePortal, SENTENCES.portalUnreachable, VOICE_SENTENCES.needsAccount, VOICE_SENTENCES.needsDeepgram, VOICE_SENTENCES.microphone, VOICE_SENTENCES.didNotCatch, VOICE_SENTENCES.serviceUnavailable, SENTENCES.generic, SENTENCES.needsAccount]) {
    assert.ok(manifest.clips[key]?.en, key);
  }
  const changed = { ...dictionaries, es: { ...dictionaries.es, [SENTENCES.offline]: "Otra frase." } };
  assert.deepEqual(clipProblems(manifest, changed, { exists: existsSync, keys: [SENTENCES.offline] }), [{ key: SENTENCES.offline, language: "es", problem: "stale" }]);
  assert.deepEqual(clipProblems({ clips: {} }, dictionaries, { keys: [SENTENCES.offline], languages: ["en"] }), [{ key: SENTENCES.offline, language: "en", problem: "missing" }]);
});

test("player: plays the clip in the person's language; Hindi (no Aura-2 voice) and stale clips play nothing", async () => {
  const played = [];
  const make = (language) => new SystemSentencePlayer({ language, spawnPlayer: (file) => played.push(file) });
  assert.equal((await make("en").play(SENTENCES.offline)).played, true);
  assert.match(played[0], /voice-clips\/en\/[0-9a-f]{12}\.ogg$/u);
  assert.equal((await make("es").play(SENTENCES.offline)).played, true);
  assert.match(played[1], /voice-clips\/es\//u);
  assert.equal((await make("hi").play(SENTENCES.offline)).played, false);
  assert.equal((await make("en").play("Some sentence nobody recorded.")).played, false);
  const stale = new SystemSentencePlayer({ language: "es", i18nDir: "/nonexistent", spawnPlayer: (f) => played.push(f) });
  assert.equal((await stale.play(SENTENCES.offline)).played, false, "untranslated now: its clip's words don't match");
  assert.equal(played.length, 2);
  const reduced = new SystemSentencePlayer({ language: "en", spawnPlayer: (f) => played.push(f), appServer: { getService: async (n) => (n === "OSConfigurationService" ? { getSettings: async (g) => (g === "sounds" ? { reduceSounds: true } : {}) } : null) } });
  assert.deepEqual(await reduced.play(SENTENCES.offline), { played: false, durationMs: 0, reason: "reduce-sounds" });
  assert.equal(played.length, 2);
  assert.equal(allowanceClipKey({ window: "week" }), "You've used this week's AI. The time it's back is on your screen.");
  assert.equal(allowanceClipKey(allowanceFromClose({ code: 4402, reason: "" })), "You've used this month's AI. The time it's back is on your screen.");
});

test("regression: offline, a failed voice turn is said from its clip, not sent to live speech", async () => {
  const { e, seen } = engine();
  const plays = [];
  e.sentencePlayer = { play: async (key) => { plays.push(key); return { played: true, durationMs: 1800 }; } };
  e.agentService.backendManager.getReadiness = async () => ({ reason: "offline" });
  e.agentService.converse = async () => { throw Object.assign(new Error("fetch failed"), { code: "NETWORK_UNREACHABLE" }); };
  await e._processTurn("what's the weather");
  assert.deepEqual(plays, [SENTENCES.offline]);
  assert.deepEqual(seen.audio, [], "nothing sent to live speech");
  assert.ok(seen.transcripts.includes("I can't reach the internet right now."), "shown");
});

test("regression: listening refused with a clip: said from the clip, the session holds until it has played", async () => {
  const { e, seen } = engine();
  const plays = [];
  e.sentencePlayer = { play: async (key) => { plays.push(key); return { played: true, durationMs: 2500 }; } };
  await e._openSTT();
  seen.callbacks.onConnectionStateChange("closed", { refusal: allowanceFromClose({ code: 4429, reason: JSON.stringify({ code: "USAGE_LIMIT", window: "7d", resetsAt: soon(86_400_000) }) }, { part: "stt" }) });
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(plays, ["You've used this week's AI. The time it's back is on your screen."]);
  assert.deepEqual(seen.audio, [], "no live speech");
  assert.match(seen.errors[0].message, /^You've used this week's AI\. It's back on .+\./u, "the screen shows when");
  assert.equal(seen.errors[0].holdMs, 2500);
});

test("the wake word says the readiness sentence from its clip", async () => {
  const tracker = new AssistantReadinessTracker({ appServer: null, listBackends: async () => [], connectivity: async () => ({ state: "unavailable" }), settings: async () => null });
  const plays = [];
  const services = new Map([
    ["AudioFocusService", { requestActivation: () => ({ allowed: true }) }],
    ["OSConfigurationService", { getSettings: async () => ({}) }],
    ["DesktopAppRegistryService", { launchApp: async () => ({ success: true }) }],
    ["AIAgentService", { settingsStore: { read: async () => ({ wakeWord: { enabled: true, routes: { assistant: { enabled: true } } } }) }, backendManager: { getReadiness: () => tracker.get() } }],
  ]);
  const service = new WakeActivationService({ getService: async (n) => services.get(n) || (n === "DesktopWindowService" ? screenLock() : null), io: { emit() {} } });
  await service.initialize();
  service.sentencePlayer = { play: async (key) => { plays.push(key); return { played: true }; } };
  await service.handleWakeDetected({ target: "assistant", activationId: "w-off" });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(plays, [SENTENCES.offline]);
  service.destroy();
  tracker.stop();
});

test("AppMage Cloud's router model (appmage-haiku) comes first when the plan lists it; older ids still accepted", () => {
  const b = appMageCloudBackend({ plan: "Free", models: [{ id: "appmage-basic", weight: 0.5 }, { id: "appmage-haiku", weight: 1 }] });
  assert.deepEqual(b.models.slice(0, 2), ["appmage-haiku", "appmage-basic"]);
  assert.equal(appMageCloudBackend({ plan: "Free", models: [{ id: "appmage-basic", weight: 1 }] }).models[0], "appmage-basic");
});

// 2026-12-18, the 0.3.0 portal deploy: signed in while the portal offered no model (its rate sheets
// were not loaded). AppMage Cloud was dropped from the list, readiness said "sign in", and nothing
// asked again until the next login. Now it stays listed with nothing it can do, and is asked again.
test("regression: signed in with no models offered keeps AppMage Cloud listed and rechecks", async () => {
  const none = { plan: "Free", models: [], voice: { stt: { models: [] }, tts: { models: [] } } };
  const listed = appMageCloudBackend(none, { signedIn: true });
  assert.equal(listed?.providerId, "appmage-cloud");
  assert.deepEqual([listed.capabilities, listed.models, listed.health], [[], [], "no-models"]);
  assert.equal(appMageCloudBackend(none, { signedIn: false }), null, "signed out: not listed");
  let usage = none;
  const tracker = new AssistantReadinessTracker({ appServer: null, listBackends: async () => [appMageCloudBackend(usage, { signedIn: true })].filter(Boolean), connectivity: async () => ({ state: "available" }) });
  tracker._handlers = {}; // as after start(): rechecks are only scheduled while the tracker listens
  const first = await tracker.refresh();
  assert.equal(first.chat, false);
  assert.ok(tracker._recheck, "a recheck is scheduled");
  usage = VOICE_USAGE;
  const back = await tracker.refresh();
  assert.deepEqual([back.chat, back.voice, back.reason], [true, true, "ready"]);
  tracker.stop();
});
