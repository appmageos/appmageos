// The Assistant window's two composer buttons keep their own jobs.
// - The voice conversation button (bi-soundwave, onToggleVoiceMode) is a voice conversation IN THE
//   THREAD OPEN IN THE WINDOW, shown in the window's timeline. It never opens the voice overlay
//   (RealtimeAiRpc.openVoiceCard), which is the wake word's, the avatar's and Super+Shift+A's.
// - The mic button ("Voice input") is dictation: it records, transcribes, and puts the words in the
//   message box. It never starts a voice call.
import test from "node:test";
import assert from "node:assert/strict";
import { OsAgentApp } from "../src/client/components/OsAgentApp.js";
import { AgentComposer } from "../src/client/components/AgentComposer.js";
import { VOICE_THREAD_ID } from "../src/client/components/voiceCard.js";

function fakeVoiceClient() {
  const handlers = new Map();
  return {
    started: [], stopped: 0, active: false,
    on(event, fn) { handlers.set(event, fn); },
    emit(event, data) { handlers.get(event)?.(data); },
    async start(opts) { this.started.push(opts); this.active = true; handlers.get("start")?.(); },
    async stop() { this.stopped++; this.active = false; handlers.get("stop")?.(); },
    async setMuted() {}, async interrupt() {},
  };
}

async function withAgent(run) {
  const oldWindow = globalThis.window, oldDocument = globalThis.document;
  const style = Object.getOwnPropertyDescriptor(OsAgentApp.prototype, "applyStyles");
  globalThis.window = new EventTarget();
  globalThis.document = { removeEventListener() {}, createElement() { return {}; } };
  Object.defineProperty(OsAgentApp.prototype, "applyStyles", { configurable: true, value() {} });
  const calls = [];
  let app;
  try {
    app = new OsAgentApp({ appClient: null });
    app.rpc = async (method, params) => { calls.push([method, params]); return method === "AiAgentRpc.transcribeAudio" ? { text: "buy milk" } : {}; };
    app.agentConfig = { name: "Spark", voiceMode: { available: true } };
    app._renderSoon = () => {};
    await run(app, calls);
  } finally {
    app?.destroy();
    if (style) Object.defineProperty(OsAgentApp.prototype, "applyStyles", style); else delete OsAgentApp.prototype.applyStyles;
    globalThis.window = oldWindow; globalThis.document = oldDocument;
  }
}

test("the voice conversation button talks in the window's open thread, never through the voice overlay", () => withAgent(async (app, calls) => {
  app.threadId = "t-budget";
  app.messages = [{ id: "m1", role: "user", content: "hi" }];
  const client = fakeVoiceClient();
  app.voice._client = client; // the window's own voice session (AssistantVoiceSession)

  await app.toggleVoiceMode();
  assert.ok(!calls.some(([m]) => m === "RealtimeAiRpc.openVoiceCard"), "does not open the voice overlay");
  assert.equal(client.started.length, 1, "starts a voice call");
  assert.equal(client.started[0].threadId, "t-budget", "on the thread open in the window");
  assert.notEqual(client.started[0].threadId, VOICE_THREAD_ID);
  assert.equal(app.voiceModeEnabled, true);
  assert.equal(app._voiceThreadId, "t-budget", "agent.state reports the call's thread");

  // The call shows in the window's own conversation, as before.
  client.emit("transcript", { speaker: "user", text: "what is on my calendar", isFinal: true });
  const row = app.messages.find((m) => m.role === "voice_session");
  assert.ok(row, "a voice_session row in the window's messages");
  assert.equal(row.exchanges[0].content, "what is on my calendar");

  await app.toggleVoiceMode();
  assert.equal(client.stopped, 1, "the same button ends it");
  assert.equal(app.voiceModeEnabled, false);
  assert.equal(row.sessionActive, false);
  assert.ok(!calls.some(([m]) => m === "RealtimeAiRpc.openVoiceCard"));
}));

test("the composer wires the voice conversation button to the window's voice, and the mic to dictation", async () => {
  const listeners = [];
  const el = () => {
    const node = { className: "", title: "", innerHTML: "", style: {}, dataset: {}, children: [], classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      addEventListener(type, fn) { listeners.push([node, type, fn]); }, appendChild(c) { this.children.push(c); return c; }, append(...c) { this.children.push(...c); },
      setAttribute() {}, removeAttribute() {}, querySelector: () => null, querySelectorAll: () => [], focus() {} };
    return node;
  };
  const oldDocument = globalThis.document;
  globalThis.document = { createElement: el };
  try {
    const toggled = [], transcribed = [];
    const host = { t: (k) => k, log: { info() {}, warn() {}, error() {}, debug() {} }, voiceModeEnabled: false };
    const composer = new AgentComposer(host, { onToggleVoiceMode: () => toggled.push(1), onTranscribe: (b) => { transcribed.push(b); return "x"; } });
    try { composer.mount(el()); } catch { /* the rest of the composer needs more DOM than this test gives */ }
    const click = (btn) => listeners.filter(([n, t]) => n === btn && t === "click").forEach(([, , fn]) => fn());
    let recording = 0;
    composer._toggleRecording = () => { recording++; };
    click(composer.voiceModeBtn);
    assert.equal(toggled.length, 1, "voice conversation button -> onToggleVoiceMode");
    click(composer.micBtn);
    assert.equal(recording, 1, "mic button -> recording for dictation");
    assert.equal(toggled.length, 1, "the mic never starts a voice call");
    assert.equal(composer.micBtn.title, "Voice input");
  } finally {
    globalThis.document = oldDocument;
  }
});

test("dictation turns the recording into text for the message box, with no voice call", () => withAgent(async (app, calls) => {
  globalThis.FileReader = class { readAsDataURL() { this.result = "data:audio/webm;base64,QUJD"; this.onloadend(); } };
  try {
    const text = await app.transcribe({ type: "audio/webm" });
    assert.equal(text, "buy milk");
    const call = calls.find(([m]) => m === "AiAgentRpc.transcribeAudio");
    assert.equal(call?.[1].audioBase64, "QUJD");
    assert.ok(!calls.some(([m]) => /RealtimeAiRpc\.(openVoiceCard|startVoiceSession)/u.test(m)), "dictation starts no voice call");
    assert.equal(app.voiceModeEnabled, false);
  } finally {
    delete globalThis.FileReader;
  }
}));
