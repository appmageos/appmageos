// 2026-12-06, the default VM: the Assistant's own replies came back through the mic and became the
// user's next turn ("You're in light mode now. Need anything else?" was "said" by the user). That
// cut the reply off (a new turn interrupts it) and sent the state from working to listening and
// back. Two causes: echo was judged by when STT returned the words (a final result arrives seconds
// after the voice stopped, outside the echo window), and its words did not match when STT wrote
// numbers as words ("6:18" heard as "six. Eighteen.") or misheard one ("light foam").
import { test } from "node:test";
import assert from "node:assert/strict";
import { CustomRealtimeVoiceEngine, isEchoOf, stripEcho } from "../src/server/core/voice/engines/CustomRealtimeVoiceEngine.js";

test("its own words come back changed by STT: numbers as words, one word misheard", () => {
  assert.equal(stripEcho("It is six. Eighteen.", "It is 6:18 in the morning in Singapore, on Sunday, December 6."), "");
  assert.equal(stripEcho("Done. I switched it to light foam.", "Done, I've switched it to light mode."), "");
  assert.equal(stripEcho("Switch to the desktop side.", "Switched the desktop style to Ubuntu using the Yaru theme."), "");
  assert.equal(isEchoOf("twenty five degrees", "It's 25 degrees and sunny."), true);
  assert.equal(isEchoOf("I switched", "I've switched the desktop to Silk."), true);
});

test("only the user's part of a mixed transcript is kept", () => {
  const said = "It's in dark mode right now. Would you like me to switch it to light mode?";
  assert.equal(stripEcho("It's in dark mode right now. Would you like me to switch it to light mode? Yes.", said), "Yes.");
  assert.equal(stripEcho("One moment. Switch back to", "One moment."), "Switch back to");
  assert.equal(stripEcho("What's the weather tomorrow?", "It is 6:18 in the morning."), "What's the weather tomorrow?");
});

function rig() {
  const engine = new CustomRealtimeVoiceEngine({}, {});
  engine.log = { info() {}, warn() {}, error() {}, debug() {} };
  let callbacks = null;
  const heardAsUser = [];
  engine.on("transcript", (t) => { if (t.speaker === "user") heardAsUser.push(t.text); });
  engine._flushUserTurn = () => {};
  engine.aiInfManager = { async startLiveTranscription(_model, opts) { callbacks = opts.callbacks; return { sendAudio() {}, close() {} }; } };
  return { engine, heardAsUser, hear: (data) => callbacks.onTranscript(data), open: () => engine._openSTT() };
}

test("a late final result of words spoken while its voice played is echo; words after it are the user's", async () => {
  const { engine, heardAsUser, hear, open } = rig();
  await open();
  const t0 = Date.now() - 10_000; // the STT audio started 10 s ago
  engine._sttClock = [[0, t0]];
  engine._sttAudioSec = 10;
  // Its reply played from 1 s to 4 s into that audio, and was said just before.
  engine._botAudioSpans = [[t0 + 1000, t0 + 4000]];
  engine._botAudioUntil = t0 + 4000;
  engine._botTextLog = [{ text: "It is 6:18 in the morning. Shall I switch to Lumen?", at: Date.now() - 9000 }];

  // Returned now, 6 s after its voice stopped, but spoken at 2-3.5 s: echo.
  hear({ text: "It is six. Eighteen.", isFinal: true, speechFinal: true, start: 2, duration: 1.5 });
  assert.deepEqual(heardAsUser, [], "its own reply is not the user's turn");

  // Spoken at 8 s, after its voice stopped: the user's, even though it repeats its words.
  hear({ text: "Yes, switch to Lumen.", isFinal: true, speechFinal: false, start: 8, duration: 1.2 });
  assert.deepEqual(heardAsUser, ["Yes, switch to Lumen."]);
  clearTimeout(engine.speechFinalTimer);
  engine.isStopped = true;
});

test("one or two words of a partial result while it speaks do not cut the reply; stop does", async () => {
  const { engine, heardAsUser, hear, open } = rig();
  await open();
  const now = Date.now();
  engine._sttClock = [[0, now - 2000]];
  engine._sttAudioSec = 2;
  engine._botAudioSpans = [[now - 1500, now + 5000]];
  engine._botAudioUntil = now + 5000;
  engine.botSpeaking = true;
  engine._botTextLog = [{ text: "I've switched the desktop to Silk.", at: now - 1500 }];
  let stopped = 0;
  engine.stopSpeaking = () => { stopped += 1; };
  hear({ text: "I just", isFinal: false, speechFinal: false, start: 0.8, duration: 0.6 });
  assert.equal(stopped, 0, "its reply keeps playing");
  assert.deepEqual(heardAsUser, []);
  hear({ text: "stop", isFinal: false, speechFinal: false, start: 1.5, duration: 0.3 });
  assert.equal(stopped, 1, "stop still stops it");
  clearTimeout(engine.speechFinalTimer);
  engine.isStopped = true;
});
