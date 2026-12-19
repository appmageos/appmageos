// 2026-12-08, the default VM: the Assistant's spoken reply still cut off mid-sentence. Measured:
// its reply "I'm doing well, thank you! How can I help you tonight?" came back through the mic as
// "I'm doing well. Thank you."; the echo filter kept "I'm doing well." as the user's words, the
// session killed the player on those words (user_speech_start), and 4 s later they became a new
// turn that interrupted the reply. Three causes, each pinned here:
//  1. its own words were logged as the streamed pieces joined with spaces ("I 'm doing well"), so
//     its echo no longer matched what it said;
//  2. the session stopped playback on every word heard, not when the engine stopped speaking;
//  3. the TTS socket was told to Close right after the last clause's Flush, before its audio.
import { test } from "node:test";
import assert from "node:assert/strict";
import EventEmitter from "node:events";
import { CustomRealtimeVoiceEngine } from "../src/server/core/voice/engines/CustomRealtimeVoiceEngine.js";
import { PipeWireVoiceSession } from "../src/server/core/voice/PipeWireVoiceSession.js";
import { DeepgramProvider } from "../src/server/ai/providers/DeepgramProvider.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {} };

function rig() {
  const engine = new CustomRealtimeVoiceEngine({}, {});
  engine.log = quiet;
  let callbacks = null;
  const heardAsUser = [];
  engine.on("transcript", (t) => { if (t.speaker === "user") heardAsUser.push(t.text); });
  engine._flushUserTurn = () => {};
  engine.aiInfManager = { async startLiveTranscription(_model, opts) { callbacks = opts.callbacks; return { sendAudio() {}, close() {} }; } };
  return { engine, heardAsUser, hear: (data) => callbacks.onTranscript(data), open: () => engine._openSTT() };
}

test("its own reply, streamed in pieces, is recognised when it comes back through the mic", async () => {
  const { engine, heardAsUser, hear, open } = rig();
  await open();
  const now = Date.now();
  engine._sttClock = [[0, now - 3000]];
  engine._sttAudioSec = 3;
  engine._botAudioSpans = [[now - 2500, now + 3000]];
  engine._botAudioUntil = now + 3000;
  engine.botSpeaking = true;
  // The model streams its reply in pieces that split words; each is spoken as it comes.
  const turn = { muted: false, segment: { queue: { push() {} } }, spokenChars: 0 };
  for (const piece of ["I", "'m doing well", ", thank you! How", " can I help you tonight?"]) engine._speak(turn, piece);
  let stopped = 0;
  engine.stopSpeaking = () => { stopped += 1; };

  hear({ text: "I'm doing well. Thank you.", isFinal: false, speechFinal: false, start: 0.6, duration: 1.4 });
  hear({ text: "I'm doing well. Thank you.", isFinal: true, speechFinal: false, start: 0.6, duration: 1.4 });
  assert.deepEqual(heardAsUser, [], "its own words are not the user's");
  assert.equal(stopped, 0, "its reply keeps playing");
  clearTimeout(engine.speechFinalTimer);
  engine.isStopped = true;
});

function sessionRig() {
  const emitted = [];
  const appServer = { io: { emit: (event, payload) => emitted.push([event, payload]) }, getService: async () => null };
  const session = new PipeWireVoiceSession(appServer, {}, { name: "Assistant" }, { threadId: "avatar-live" });
  session.log = quiet;
  session.engine = new EventEmitter();
  session._wireEngine();
  let killed = 0;
  session.playback = { stdin: { writable: true, write() {}, destroy() {} }, kill() { killed += 1; } };
  return { session, emitted, killed: () => killed };
}

test("hearing words does not stop the reply's playback; the engine stopping its speech does", () => {
  const { session, emitted, killed } = sessionRig();
  session.engine.emit("user_speech_start");
  assert.equal(killed(), 0, "the player still runs while the engine decides what the words were");
  assert.ok(session.playback, "the reply is still being played");
  assert.equal(emitted.filter(([, p]) => p?.type === "interrupt").length, 0, "the client is not told the reply stopped");

  session.engine.emit("speech_stopped");
  assert.equal(killed(), 1, "playback stops when the speech is stopped");
  assert.equal(session.playback, null);
  assert.equal(emitted.filter(([, p]) => p?.type === "interrupt").length, 1, "the client is told once");
});

test("the engine says when its speech stops: barge-in, and a new turn", async () => {
  const { engine, hear, open } = rig();
  await open();
  const stops = [];
  engine.on("speech_stopped", () => stops.push("stopped"));
  engine.stopSpeaking();
  assert.equal(stops.length, 1, "barge-in");
  engine.interrupt();
  assert.equal(stops.length, 2, "a new turn or stop");

  // Its reply has all been made but still plays (made faster than it plays): words the user
  // says over it still stop it.
  const now = Date.now();
  engine._sttClock = [[0, now - 2000]];
  engine._sttAudioSec = 2;
  engine.botSpeaking = false;
  engine._botAudioSpans = [[now - 1500, now + 4000]];
  engine._botAudioUntil = now + 4000;
  engine._botTextLog = [{ text: "The forecast for tomorrow is sunny.", at: now - 1500 }];
  engine._turnToken = 7;
  hear({ text: "Wait, what about Sunday?", isFinal: false, speechFinal: false, start: 1.2, duration: 0.8 });
  assert.equal(stops.length, 3, "the user talking over the queued reply stops it");
  clearTimeout(engine.speechFinalTimer);
  engine.isStopped = true;
});

/** A Deepgram TTS socket that drops what is not yet spoken when told to Close. */
class FakeSpeakSocket {
  static OPEN = 1;
  constructor() {
    this.readyState = FakeSpeakSocket.OPEN;
    this.sent = [];
    this.pending = [];
    this.listeners = {};
    FakeSpeakSocket.last = this;
  }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  send(raw) {
    const msg = JSON.parse(raw);
    this.sent.push(msg.type);
    if (msg.type === "Speak") this.pending.push(msg.text);
    if (msg.type === "Flush") {
      const text = this.pending.shift();
      // Synthesis takes a moment; then the clause's audio and its Flushed arrive.
      setTimeout(() => {
        if (this.readyState !== FakeSpeakSocket.OPEN) return;
        this.onmessage?.({ data: new TextEncoder().encode(text).buffer });
        this.onmessage?.({ data: JSON.stringify({ type: "Flushed" }) });
      }, 20);
    }
    if (msg.type === "Close") setTimeout(() => this.close(), 0);
  }
  close() {
    if (this.readyState !== FakeSpeakSocket.OPEN) return;
    this.readyState = 3;
    this.onclose?.({});
  }
}

test("the last clause of a reply is all spoken before the speech socket closes", async () => {
  const saved = globalThis.WebSocket;
  globalThis.WebSocket = FakeSpeakSocket;
  try {
    const provider = new DeepgramProvider();
    provider.log = quiet;
    provider.apiConfig = { apiKey: "test" };
    provider.wsBaseUrl = "wss://example.invalid/v1";
    provider.activeSockets = new Set();
    provider._openSocket = async () => new FakeSpeakSocket();
    async function* reply() { yield "One moment, "; yield "it is done."; }
    const spoken = [];
    for await (const chunk of provider.streamSpeech(reply(), { voice: "aura-2-thalia-en", sample_rate: 24000 })) {
      spoken.push(new TextDecoder().decode(chunk));
    }
    assert.deepEqual(spoken.map((t) => t.trim()), ["One moment,", "it is done."], "every clause is heard, the last one too");
    const sent = FakeSpeakSocket.last.sent;
    assert.equal(sent.at(-1), "Close");
  } finally {
    globalThis.WebSocket = saved;
  }
});
