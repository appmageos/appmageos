// Every Assistant reply had holes of exactly one quantum (21.3 ms of digital zero) on a test VM.
// Separated on a test VM with a 10 s 24 kHz tone and two recorders on the sink monitor, echo canceller running as in voice
// mode: pw-cat with the session's exact arguments had 8 holes, fed in real time or all at once; a WAV played with
// pw-play had 8 too; with the canceller off, 0. So not the TTS feed: pw-cat (and pw-play) refill their stream from
// their main thread one buffer at a time, and the canceller puts playback on the microphone's clock, whose cycles
// come back to back on a VM without realtime, so a cycle finds nothing queued. pacat through pipewire-pulse keeps
// PLAYER_BUFFER_MS of audio in the server and hands it over from its data thread: 0 holes in the same test.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PipeWireVoiceSession, PLAYER_BUFFER_MS } from "../src/server/core/voice/PipeWireVoiceSession.js";

function fakeSpawn(calls) {
  return (command, args, options) => {
    const child = new EventEmitter();
    child.stdin = Object.assign(new EventEmitter(), { writable: true, write() { return true; }, destroy() {} });
    child.stderr = new EventEmitter();
    child.stdout = new EventEmitter();
    child.pid = 4242;
    child.kill = () => {};
    calls.push({ command, args, options });
    return child;
  };
}

const arg = (args, name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);

test("the reply plays through a player that buffers in the audio server, not pw-cat", () => {
  const calls = [];
  const session = new PipeWireVoiceSession({}, null, {}, { threadId: "avatar-live" });
  session.spawn = fakeSpawn(calls);
  session._spawnPlayback();
  assert.equal(calls.length, 1);
  const { command, args, options } = calls[0];
  assert.equal(command, "pacat", "pw-cat refills from its main thread and plays a quantum of silence when a cycle comes early");
  assert.ok(Number(arg(args, "latency-msec")) >= 150, "the server holds enough audio to cover back-to-back cycles");
  assert.equal(Number(arg(args, "latency-msec")), PLAYER_BUFFER_MS);
  assert.ok(args.includes("--playback") && args.includes("--raw"));
  // the TTS stream: 24 kHz, mono, 16-bit, from stdin
  assert.equal(arg(args, "rate"), "24000");
  assert.equal(arg(args, "channels"), "1");
  assert.equal(arg(args, "format"), "s16le");
  assert.ok(!args.some((a) => /^(--device|-d)\b/.test(a)), "plays to the default sink");
  assert.deepEqual(options.stdio, ["pipe", "ignore", "pipe"]);
  // still identifiable and routed as the voice
  assert.ok(args.includes("--property=media.role=Voice"));
  assert.ok(args.includes("--property=node.name=appmage-avatar-voice-playback"));
  assert.equal(arg(args, "volume"), String(Math.round(0.85 * 65536)));
});

test("stopping the reply still kills the player at once (its buffered audio goes with it)", () => {
  const calls = [];
  const session = new PipeWireVoiceSession({}, null, {}, {});
  session.appServer = { io: { emit() {} } };
  session.spawn = fakeSpawn(calls);
  session._spawnPlayback();
  const child = session.playback;
  const signals = [];
  child.kill = (signal) => signals.push(signal);
  session._flushPlayback();
  assert.deepEqual(signals, ["SIGKILL"]);
  assert.equal(session.playback, null);
});

test("the microphone stays on pw-cat from the echo-cancelled source", () => {
  const calls = [];
  const session = new PipeWireVoiceSession({}, null, {}, {});
  session.spawn = fakeSpawn(calls);
  session.capture = null;
  session._spawnCapture();
  assert.equal(calls[0].command, "pw-cat");
  assert.equal(calls[0].args[calls[0].args.indexOf("--target") + 1], "echo-cancel-source");
});
