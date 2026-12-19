// 2026-12-08, the default VM: a long silence after the person stopped talking. Measured: the last
// words ("How are you doing?") were heard at +0 s as a partial result, but Deepgram's silence
// endpoint never fired on the VM's noisy mic; the final result came 3 s later and the turn waited
// another 1 s after it (5.3 s from the last word to the first sound). The end of an utterance now
// also comes from word timing (UtteranceEnd), which noise does not hold open, and the final
// result is asked for at once (Finalize) instead of waited for.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CustomRealtimeVoiceEngine } from "../src/server/core/voice/engines/CustomRealtimeVoiceEngine.js";
import { DeepgramProvider } from "../src/server/ai/providers/DeepgramProvider.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function rig() {
  const engine = new CustomRealtimeVoiceEngine({}, {});
  engine.log = quiet;
  let callbacks = null;
  const sent = [];
  const conn = { finalized: 0, sendAudio() {}, close() {}, finalize() { this.finalized += 1; return true; } };
  engine._processTurn = (text) => { sent.push({ text, at: Date.now() }); };
  engine.aiInfManager = { async startLiveTranscription(_model, opts) { callbacks = opts.callbacks; return conn; } };
  return { engine, sent, conn, cb: () => callbacks, open: () => engine._openSTT() };
}

test("words that stop without a silence endpoint are sent when the STT says they ended", async () => {
  const { engine, sent, conn, cb, open } = rig();
  await open();
  cb().onTranscript({ text: "How are you doing?", isFinal: false, speechFinal: false });
  cb().onUtteranceEnd({ lastWordEnd: 1.2 });
  assert.equal(conn.finalized, 1, "the final result is asked for at once");
  cb().onTranscript({ text: "How are you doing?", isFinal: true, speechFinal: false, fromFinalize: true });
  assert.deepEqual(sent.map((s) => s.text), ["How are you doing?"], "sent on the final result, with no fixed wait after it");
  engine.isStopped = true;
});

test("when the asked-for final result does not come, the words as heard are sent", async () => {
  const { engine, sent, cb, open } = rig();
  await open();
  const started = Date.now();
  cb().onTranscript({ text: "Tell me a short fact about the moon.", isFinal: false, speechFinal: false });
  cb().onUtteranceEnd({ lastWordEnd: 2.4 });
  await tick(700);
  assert.deepEqual(sent.map((s) => s.text), ["Tell me a short fact about the moon."]);
  assert.ok(sent[0].at - started < 650, `sent ${sent[0].at - started} ms after the words ended`);
  engine.isStopped = true;
});

test("finished pieces are sent when the words end; a sentence that plainly goes on still waits", async () => {
  const { engine, sent, cb, open } = rig();
  await open();
  cb().onTranscript({ text: "Open my calendar.", isFinal: true, speechFinal: false });
  cb().onUtteranceEnd({ lastWordEnd: 1 });
  assert.deepEqual(sent.map((s) => s.text), ["Open my calendar."], "not after the 1 s piece wait");

  cb().onTranscript({ text: "Change my wallpaper to", isFinal: true, speechFinal: false });
  cb().onUtteranceEnd({ lastWordEnd: 3 });
  assert.equal(sent.length, 1, "an unfinished sentence waits for the rest");
  cb().onTranscript({ text: "the beach one.", isFinal: true, speechFinal: true });
  assert.deepEqual(sent.map((s) => s.text), ["Open my calendar.", "Change my wallpaper to the beach one."]);
  clearTimeout(engine.speechFinalTimer);
  engine.isStopped = true;
});

test("Deepgram is asked for word-timing utterance ends and can be asked to finalize", async () => {
  const saved = globalThis.WebSocket;
  const sockets = [];
  class FakeSocket {
    static OPEN = 1;
    constructor(url) { this.url = url; this.readyState = 1; this.sent = []; sockets.push(this); }
    send(raw) { this.sent.push(raw); }
    close() {}
  }
  globalThis.WebSocket = FakeSocket;
  try {
    const provider = new DeepgramProvider();
    provider.log = quiet;
    provider.apiConfig = { apiKey: "test", model: "nova-3" };
    provider.wsBaseUrl = "wss://example.invalid/v1";
    provider.activeSockets = new Set();
    provider._openSocket = async (url) => new FakeSocket(url);
    const ends = [];
    const conn = await provider.startLiveTranscription({ callbacks: { onTranscript() {}, onUtteranceEnd: (e) => ends.push(e) } });
    const ws = sockets[0];
    assert.equal(new URL(ws.url).searchParams.get("utterance_end_ms"), "1000");
    ws.onmessage({ data: JSON.stringify({ type: "UtteranceEnd", channel: [0, 1], last_word_end: 2.1 }) });
    assert.deepEqual(ends, [{ lastWordEnd: 2.1 }]);
    assert.equal(conn.finalize(), true);
    assert.deepEqual(JSON.parse(ws.sent.at(-1)), { type: "Finalize" });
    conn.close();
  } finally {
    globalThis.WebSocket = saved;
  }
});
