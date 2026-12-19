// The playback level (avatar lip sync, edge glow) follows the heard audio.
// TTS chunks arrive faster than real time; the old code emitted each chunk's level when it was
// queued, so the mouth moved before the voice and stopped early.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PipeWireVoiceSession } from "../src/server/core/voice/PipeWireVoiceSession.js";

test("a queued chunk's level is not emitted before it is heard", async () => {
  const levels = [];
  const appServer = { io: { emit: (event, data) => { if (event === "agent:voice-level" && data.source === "playback") levels.push({ t: Date.now(), rms: data.rms }); } } };
  const session = new PipeWireVoiceSession(appServer, null, { name: "Assistant" }, { threadId: "t-level" });
  session.engine = Object.assign(new EventEmitter(), { stop: async () => {} });
  session.playback = { stdin: { writable: true, write: (_b, cb) => cb?.(), destroy() {} }, kill() {} };
  session._spawnPlayback = () => {};
  session._wireEngine();
  const loud = Buffer.alloc(48 * 400); // 400 ms of 24 kHz s16 audio
  for (let i = 0; i < loud.length; i += 2) loud.writeInt16LE(i % 4 ? 12000 : -12000, i);
  const t0 = Date.now();
  // A second of audio arrives at once (three chunks queued back to back).
  session.engine.emit("audio_chunk", loud);
  session.engine.emit("audio_chunk", loud);
  session.engine.emit("audio_chunk", loud);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(levels.filter((l) => l.rms > 0).length, 0, "nothing audible yet (output latency)");
  await new Promise((r) => setTimeout(r, 900));
  const loudLevels = levels.filter((l) => l.rms > 0);
  assert.ok(loudLevels.length >= 10, `levels keep coming while it plays (${loudLevels.length})`);
  assert.ok(loudLevels.at(-1).t - t0 >= 800, "still moving near the end of the audio");
  session._stopLevelTicker(); session._stopWordsTicker();
});
