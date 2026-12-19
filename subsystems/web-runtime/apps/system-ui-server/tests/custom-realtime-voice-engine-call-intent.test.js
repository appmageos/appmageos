// The engine only ever reacts to _handleTranscript (the other party speaking) -- for
// an outbound call the agent itself placed, nobody else speaks first, so without
// beginOutboundCall() the agent would sit in silence forever once the call connects.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CustomRealtimeVoiceEngine } from "../src/server/core/voice/engines/CustomRealtimeVoiceEngine.js";

function engineWith({ callIntent = null, isStopped = false } = {}) {
  const engine = new CustomRealtimeVoiceEngine({}, {});
  engine.callIntent = callIntent;
  engine.isStopped = isStopped;
  const processTurnCalls = [];
  engine._processTurn = (text) => { processTurnCalls.push(text); };
  return { engine, processTurnCalls };
}

test("beginOutboundCall seeds a turn mentioning the call objective when callIntent is set", () => {
  const { engine, processTurnCalls } = engineWith({ callIntent: "Confirm tomorrow's 3pm appointment." });
  engine.beginOutboundCall();
  assert.equal(processTurnCalls.length, 1);
  assert.match(processTurnCalls[0], /Confirm tomorrow's 3pm appointment\./);
  assert.match(processTurnCalls[0], /call has just connected/i);
});

test("beginOutboundCall is a no-op with no callIntent -- nothing to seed a turn from", () => {
  const { engine, processTurnCalls } = engineWith({ callIntent: null });
  engine.beginOutboundCall();
  assert.equal(processTurnCalls.length, 0);
});

test("beginOutboundCall is a no-op once the engine has been stopped", () => {
  const { engine, processTurnCalls } = engineWith({ callIntent: "do something", isStopped: true });
  engine.beginOutboundCall();
  assert.equal(processTurnCalls.length, 0);
});

test("start() reads systemContext.callIntent into this.callIntent, defaulting to null", async () => {
  const engine = new CustomRealtimeVoiceEngine(
    { getService: async () => ({ manager: {} }) },
    { agentConfig: {}, systemContext: { threadId: "voip-call-1", callIntent: "Say hello" } },
  );
  engine._connectSTT = async () => {};
  await engine.start();
  assert.equal(engine.callIntent, "Say hello");

  const engineNoIntent = new CustomRealtimeVoiceEngine(
    { getService: async () => ({ manager: {} }) },
    { agentConfig: {}, systemContext: { threadId: "avatar-live" } },
  );
  engineNoIntent._connectSTT = async () => {};
  await engineNoIntent.start();
  assert.equal(engineNoIntent.callIntent, null);
});
