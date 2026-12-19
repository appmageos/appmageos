// Spark's mouth starts when its voice starts playing, not when the line is sent to the audio engine. Starting the
// player takes from a tenth of a second to a second: on the default VM (2026-12-11, ch-apps take) the mouth moved
// 0.65-1.06 s before the voice was heard.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { AgentAvatarLayer, VOICE_OUTPUT_LATENCY_MS } from "../src/client/components/avatar/AgentAvatarLayer.js";
import { AvatarVisemeTrack } from "../src/client/components/avatar/animation/AvatarVisemeTrack.js";

const PLAYER_START_MS = 300; // the engine reports the line playing this long after it was asked to play it

function speakingLayer({ socket, reportStart = true }) {
  const calls = [];
  const rpc = async (method) => {
    calls.push({ method, at: performance.now() });
    if (method === "AiAgentRpc.synthesizeAvatarSpeech") return { audioBase64: "AAAA", mimeType: "audio/mp3" };
    if (method === "AudioEngineRpc.playVoice") {
      if (reportStart) setTimeout(() => socket?.emit("audio-voice-started", { sessionId: "s1", role: "Voice" }), PLAYER_START_MS);
      await new Promise(resolve => setTimeout(resolve, PLAYER_START_MS + 200));
      return { sessionId: "s1", ended: true };
    }
    return {};
  };
  const layer = new AgentAvatarLayer({ mountRoot: {}, rpc, socket });
  const visemes = [];
  layer.controller = {
    showBubble() {}, hideBubble() {},
    lifecycle: {
      wake() {}, setLipsyncLevel() {}, stopVisemeTrack() {},
      playVisemeTrack(track, startAt) { visemes.push({ track, startAt, at: performance.now() }); },
    },
  };
  return { layer, calls, visemes };
}

test("the mouth starts from the engine's report that the voice is playing, not from the request", async (t) => {
  const original = AvatarVisemeTrack.fromBase64;
  AvatarVisemeTrack.fromBase64 = async () => ({ fps: 60, duration: 1, frames: [] });
  t.after(() => { AvatarVisemeTrack.fromBase64 = original; });

  const socket = new EventEmitter();
  socket.off = socket.removeListener.bind(socket);
  const { layer, calls, visemes } = speakingLayer({ socket });
  await layer._speak("Hi, I'm Spark.");
  clearTimeout(layer._bubbleHideTimer);

  const played = calls.find(c => c.method === "AudioEngineRpc.playVoice");
  assert.ok(played, "the line was played");
  assert.equal(visemes.length, 1, "the mouth followed the line once");
  const lead = visemes[0].startAt - played.at;
  assert.ok(lead >= PLAYER_START_MS + VOICE_OUTPUT_LATENCY_MS - 30,
    `the mouth starts once the voice plays (${Math.round(lead)} ms after the request, the voice at ${PLAYER_START_MS} ms)`);
  assert.equal(socket.listenerCount("audio-voice-started"), 0, "no listener left behind");
});

test("without a report the mouth still moves, after the wait", async () => {
  const socket = new EventEmitter();
  socket.off = socket.removeListener.bind(socket);
  const layer = new AgentAvatarLayer({ mountRoot: {}, rpc: async () => ({}), socket });
  const asked = performance.now();
  const at = await layer._voiceStarted(80);
  assert.ok(at - asked >= 70, "waited for the report");
  assert.equal(socket.listenerCount("audio-voice-started"), 0);
  const plain = new AgentAvatarLayer({ mountRoot: {}, rpc: async () => ({}) });
  const now = performance.now();
  assert.ok((await plain._voiceStarted(5000)) - now < 50, "no socket: nothing to wait for");
});
