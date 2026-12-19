// Where the spoken reply is, from audio played (queued minus still ahead) and a
// speaking rate learned from finished replies.
import test from "node:test";
import assert from "node:assert/strict";
import { SpokenWordsTracker } from "../src/server/core/voice/SpokenWordsTracker.js";

function clock() { const c = { t: 1_000_000 }; c.now = () => c.t; return c; }

test("position follows played audio, not queued audio", () => {
  const c = clock();
  const w = new SpokenWordsTracker({ now: c.now });
  w.begin();
  w.setText("The resolver asks the root servers first, then the TLD servers.");
  w.addAudio(2000); w.addAudio(2000); // 4 s queued at once
  assert.equal(w.position(), 0, "nothing played yet");
  c.t += 1000;
  assert.equal(w.position(), 14, "1 s at the default 14 characters a second");
  c.t += 10_000;
  w.audioComplete();
  assert.equal(w.position(), w.text.length, "all played");
});

test("the exact rate replaces the estimate once the audio is in, and teaches the next reply", () => {
  const c = clock();
  const w = new SpokenWordsTracker({ now: c.now });
  w.begin();
  w.setText("x".repeat(100));
  w.addAudio(5000); // 100 chars in 5 s = 20 chars/s
  w.audioComplete();
  c.t += 2500;
  assert.equal(w.position(), 50, "halfway by the exact rate");
  assert.ok(w.charsPerSecond > 14 && w.charsPerSecond < 20, "learned rate moved toward 20");
});

test("a cut freezes the caption where playback stopped; the reply that goes on is a new utterance", () => {
  const c = clock();
  const w = new SpokenWordsTracker({ now: c.now });
  w.begin();
  const first = "First part of the answer that the user hears only partly.";
  w.setText(first);
  w.addAudio(4000);
  c.t += 1000;
  const cut = w.cutNow(first.length);
  assert.equal(cut.cut, true);
  assert.equal(cut.charIndex, 14);
  assert.equal(cut.text, first);
  w.setText(`${first}And here is the corrected answer.`);
  assert.equal(w.text, "And here is the corrected answer.", "only text after the cut");
  assert.ok(w.utteranceId > cut.utteranceId);
});

test("a gap in playback (queue drained, more audio later) is not counted as played", () => {
  const c = clock();
  const w = new SpokenWordsTracker({ now: c.now });
  w.begin();
  w.setText("y".repeat(200));
  w.addAudio(1000);
  c.t += 3000; // played 1 s, then silence for 2 s
  w.addAudio(1000);
  assert.equal(w.playedMs(), 1000);
});

test("clause ends from Deepgram anchor the caption exactly; words are spaced evenly inside a clause", () => {
  const c = clock();
  const w = new SpokenWordsTracker({ now: c.now });
  w.begin();
  w.setText("Short one. And then a much longer second clause follows here.");
  w.addAudio(2000);
  w.clauseEnd("Short one."); // 10 chars took 2 s (slow: a pause after the full stop)
  w.addAudio(3000);
  c.t += 1000;
  assert.equal(w.position(), 5, "halfway through the first clause");
  c.t += 1500; // 2.5 s played: 0.5 s into the second clause
  const second = w.text.indexOf("And");
  assert.ok(w.position() >= second && w.position() < second + 15, `position ${w.position()} in second clause`);
});
