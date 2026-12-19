// The Assistant stuttered in every take. On a test VM a 10 s reply recorded on the desk sink and the take
// alike had six holes of exactly 21.3 ms (one 1024-frame quantum) mid-word: TTS audio arrives just in time, and each
// chunk was written to pw-cat as it came, so the player's queue ran dry between late chunks. The session now holds
// audio until PREBUFFER_MS is in hand whenever the player is empty, and plays it back to back.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PipeWireVoiceSession } from "../src/server/core/voice/PipeWireVoiceSession.js";

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** A player that plays in real time from its first write: how often it ran dry before the reply ended. */
function player() {
  const writes = [];
  let queueEnd = null, dry = 0;
  return {
    writes,
    get dry() { return dry; },
    stdin: {
      writable: true,
      write(buf, cb) {
        const now = performance.now(), ms = (buf.length / 48000) * 1000;
        if (queueEnd !== null && now > queueEnd + 5) dry++; // more than 5 ms of silence before this chunk
        queueEnd = Math.max(queueEnd ?? now, now) + ms;
        writes.push({ now, ms });
        cb?.();
      },
      destroy() {},
    },
    kill() {},
  };
}

test("TTS chunks arriving just in time play without holes", async () => {
  const p = player();
  const session = new PipeWireVoiceSession({ io: { emit() {} } }, null, { name: "Assistant" }, { threadId: "t-jitter" });
  session.engine = Object.assign(new EventEmitter(), { stop: async () => {} });
  session.playback = p;
  session._spawnPlayback = () => {};
  session._wireEngine();
  const chunk = Buffer.alloc(48 * 40); // 40 ms of 24 kHz s16
  // 40 ms of audio every 40 ms on average, with the arrival jitter of a streamed reply
  const gaps = [5, 75, 40, 10, 70, 40, 15, 65, 40, 5, 75, 40, 20, 60, 40, 10, 70, 40, 5, 75];
  session.engine.emit("bot_speech_start");
  for (const g of gaps) { session.engine.emit("audio_chunk", chunk); await sleep(g); }
  session.engine.emit("speech_audio_done");
  session.engine.emit("bot_speech_end");
  await sleep(50);
  assert.equal(p.writes.length, gaps.length, "every chunk is played");
  assert.equal(p.dry, 0, `the player never ran dry mid-reply (${p.dry} holes)`);
  session._dropHeld(); session._stopLevelTicker(); session._stopWordsTicker();
  clearTimeout(session.captureResumeTimer);
});

test("a short reply is not held back: its audio goes out when it is complete", async () => {
  const p = player();
  const session = new PipeWireVoiceSession({ io: { emit() {} } }, null, { name: "Assistant" }, { threadId: "t-jitter2" });
  session.engine = Object.assign(new EventEmitter(), { stop: async () => {} });
  session.playback = p;
  session._spawnPlayback = () => {};
  session._wireEngine();
  session.engine.emit("audio_chunk", Buffer.alloc(48 * 60)); // 60 ms, under the prebuffer
  assert.equal(p.writes.length, 0, "held while the player is empty");
  session.engine.emit("speech_audio_done");
  assert.equal(p.writes.length, 1, "played once the reply's audio is complete");
  session._dropHeld(); session._stopLevelTicker(); session._stopWordsTicker();
});
