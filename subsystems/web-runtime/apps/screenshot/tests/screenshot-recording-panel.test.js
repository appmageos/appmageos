import test from "node:test";
import assert from "node:assert/strict";
import { RecordingSession } from "../src/client/components/RecordingSession.js";
import { RecordingIndicatorApplet } from "../src/client/components/RecordingIndicatorApplet.js";

const ID = "6f1c2d9e-8a4b-4c1e-9b7a-0d3e5f6a7b8c";

class FakeElement {
  constructor(tag) { this.tagName = tag; this.dataset = {}; this.listeners = new Map(); this.attributes = {}; this.isConnected = true; this.disabled = false; this.className = ""; this.classList = { add() {}, remove() {}, toggle() {}, contains: () => false }; }
  addEventListener(name, fn) { (this.listeners.get(name) || this.listeners.set(name, []).get(name)).push(fn); }
  removeEventListener(name, fn) { const list = this.listeners.get(name) || []; this.listeners.set(name, list.filter(item => item !== fn)); }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name]; }
  querySelector() { return { textContent: "" }; }
  count(name) { return (this.listeners.get(name) || []).length; }
  async fire(name) {
    const event = { preventDefault() {}, stopPropagation() {}, type: name };
    for (const fn of [...(this.listeners.get(name) || [])]) await fn(event);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

function panelFixture({ rpcImpl } = {}) {
  const calls = [];
  const rpc = async (method, params) => {
    calls.push({ method, params });
    return rpcImpl(method, params);
  };
  const model = new RecordingSession({}); model.rpc = rpc;
  const contract = model.initializeCapabilities();
  return { calls, contract, model, panel: { recordingSession: model, _screencastSeconds: undefined, _screencastTimer: null } };
}

async function applet(panel) {
  const previous = globalThis.document;
  globalThis.document = { createElement: tag => new FakeElement(tag), getElementById: () => null, head: { appendChild() {} } };
  try {
    const instance = new RecordingIndicatorApplet({ panel, appClient: { events: { local: { on() {}, off() {} } }, hotkeys: {} } });
    instance.rpc = async () => { throw new Error("the applet must not call the backend directly"); };
    await instance.render();
    return instance;
  } finally { globalThis.document = previous; }
}

test("the recording owner registers once and exposes synchronous state plus refresh and stop", () => {
  const { contract } = panelFixture({ rpcImpl: async () => ({}) });
  const description = contract.describe();
  assert.deepEqual(description.commands.map(item => item.id).sort(), ["screenshot.recording.pause", "screenshot.recording.refresh", "screenshot.recording.resume", "screenshot.recording.stop"]);
  assert.deepEqual(description.states.map(item => item.id), ["screenshot.recording.state"]);
  assert.equal(contract.read("screenshot.recording.state").value.state, "idle");
  assert.equal(contract.commands.size, 4);
  contract.destroy();
});

test("the indicator's pointer click runs the shared stop command with the exact recording identity", async () => {
  let status = { state: "recording", recordingId: ID, filepath: "/v/a.mp4", startedAt: 1, bytes: null };
  const f = panelFixture({ rpcImpl: async method => {
    if (method === "SystemRpc.stopScreencast") { status = { state: "finished", recordingId: ID, filepath: "/v/a.mp4", startedAt: 1, bytes: 4096 }; return { success: true, recordingId: ID, filepath: "/v/a.mp4", bytes: 4096 }; }
    if (method === "SystemRpc.getScreencastStatus") return status;
    throw new Error(`unexpected ${method}`);
  } });
  f.model.onStarted({ recordingId: ID, filepath: "/v/a.mp4", startedAt: 1 });
  const indicator = await applet(f.panel);
  assert.equal(indicator.element.count("pointerdown") >= 1, true);
  await indicator.element.fire("pointerdown");
  const stop = f.calls.find(call => call.method === "SystemRpc.stopScreencast");
  assert.deepEqual(stop.params, { recordingId: ID });
  assert.equal(f.model.snapshot().state, "finished");
  assert.ok(f.calls.some(call => call.method === "SystemRpc.getScreencastStatus"), "result is independently verified from the backend");
  indicator.destroy();
  f.contract.destroy();
});

test("agent and human stop share one executor, a stale identity is refused and failures stay visible", async () => {
  const f = panelFixture({ rpcImpl: async method => {
    if (method === "SystemRpc.stopScreencast") return { success: false, code: "STALE_RECORDING", error: "That recording is not the current recording" };
    return { state: "recording", recordingId: ID };
  } });
  f.model.onStarted({ recordingId: ID, filepath: "/v/a.mp4", startedAt: 1 });
  await assert.rejects(f.contract.execute("screenshot.recording.stop", { recordingId: "00000000-0000-4000-8000-000000000000" }), { code: "STALE_TARGET" });
  assert.equal(f.model.snapshot().state, "recording", "a refused stop leaves the live recording untouched");
  await assert.rejects(f.contract.execute("screenshot.recording.stop", {}), { code: "INVALID_COMMAND_INPUT" });
  f.contract.destroy();
});

test("stop is unavailable unless a recording is active, and a verification mismatch is a failure", async () => {
  const f = panelFixture({ rpcImpl: async method => {
    if (method === "SystemRpc.stopScreencast") return { success: true, recordingId: ID, filepath: "/v/a.mp4", bytes: 10 };
    return { state: "failed", recordingId: ID, error: "finalize failed" };
  } });
  await assert.rejects(f.contract.execute("screenshot.recording.stop", { recordingId: ID }), { code: "CONTROL_NOT_ACTIONABLE" });
  f.model.onStarted({ recordingId: ID, startedAt: 1 });
  await assert.rejects(f.contract.execute("screenshot.recording.stop", { recordingId: ID }), { code: "VERIFICATION_FAILED" });
  f.contract.destroy();
});

test("recreated applets bind to the same executor without leaking bindings", async () => {
  const f = panelFixture({ rpcImpl: async () => ({ state: "idle" }) });
  const commandsBefore = f.contract.describe().commands.length;
  const seen = [];
  for (let i = 0; i < 4; i += 1) {
    const indicator = await applet(f.panel);
    seen.push(indicator.element);
    indicator.destroy();
  }
  assert.equal(f.contract.describe().commands.length, commandsBefore, "No owner commands are re-registered per indicator");
  for (const element of seen) assert.equal(element.count("pointerdown"), 0, "Every owned pointer listener is removed");
  f.contract.destroy();
});

test("an unrequested recorder failure event is visible in the shared state", () => {
  const f = panelFixture({ rpcImpl: async () => ({}) });
  f.model.onStarted({ recordingId: ID, startedAt: 1 });
  f.model.onStopped({ recordingId: ID, ok: false, error: "gpu reset" });
  const state = f.contract.read("screenshot.recording.state").value;
  assert.equal(state.state, "failed");
  assert.equal(state.error, "gpu reset");
  f.contract.destroy();
});

test("a backend that answers or reports a different recording identity never verifies the stop", async () => {
  const OTHER = "11111111-2222-4333-8444-555555555555";
  const forgedResult = panelFixture({ rpcImpl: async method => (method === "SystemRpc.stopScreencast"
    ? { success: true, recordingId: OTHER, filepath: "/v/a.mp4", bytes: 10 }
    : { state: "finished", recordingId: ID, bytes: 10 }) });
  forgedResult.model.onStarted({ recordingId: ID, startedAt: 1 });
  await assert.rejects(forgedResult.contract.execute("screenshot.recording.stop", { recordingId: ID }), { code: "STALE_TARGET" });
  forgedResult.contract.destroy();

  const forgedStatus = panelFixture({ rpcImpl: async method => (method === "SystemRpc.stopScreencast"
    ? { success: true, recordingId: ID, filepath: "/v/a.mp4", bytes: 10 }
    : { state: "finished", recordingId: OTHER, bytes: 10 }) });
  forgedStatus.model.onStarted({ recordingId: ID, startedAt: 1 });
  await assert.rejects(forgedStatus.contract.execute("screenshot.recording.stop", { recordingId: ID }), { code: "VERIFICATION_FAILED" });
  forgedStatus.contract.destroy();
});

test("pause and resume go through the shared executor, are verified from the backend, and pauses leave the time", async () => {
  let status = { state: "recording", recordingId: ID, elapsedMs: 0 };
  const f = panelFixture({ rpcImpl: async method => {
    if (method === "SystemRpc.pauseScreencast") { status = { state: "paused", recordingId: ID, elapsedMs: 4000 }; return { success: true, ...status }; }
    if (method === "SystemRpc.resumeScreencast") { status = { state: "recording", recordingId: ID, elapsedMs: 4000 }; return { success: true, ...status }; }
    if (method === "SystemRpc.getScreencastStatus") return status;
    return { success: true };
  } });
  f.model.onStarted({ recordingId: ID, filepath: "/v/a.mp4", startedAt: 1 });
  await assert.rejects(f.contract.execute("screenshot.recording.resume", { recordingId: ID }), { code: "CONTROL_NOT_ACTIONABLE" });
  const paused = await f.contract.execute("screenshot.recording.pause", { recordingId: ID });
  assert.equal(paused.verification.passed, true);
  assert.equal(f.model.snapshot().state, "paused");
  const { recordedMs } = await import("../src/client/components/RecordingSession.js");
  assert.equal(recordedMs(f.model.snapshot(), Date.now() + 60000), 4000, "a paused recording's time does not grow");
  const resumed = await f.contract.execute("screenshot.recording.resume", { recordingId: ID });
  assert.equal(resumed.verification.passed, true);
  const snap = f.model.snapshot();
  assert.ok(recordedMs(snap, snap.since + 1500) === 5500, "time grows again from the paused total");
  f.contract.destroy();
});

test("the indicator's pause button pauses, and the dot/time stops", async () => {
  const f = panelFixture({ rpcImpl: async method => (method === "SystemRpc.pauseScreencast" ? { success: true, recordingId: ID, state: "paused", elapsedMs: 10 } : { state: "paused", recordingId: ID }) });
  f.model.onStarted({ recordingId: ID, startedAt: 1 });
  const indicator = await applet(f.panel);
  const pauseButton = { dataset: { command: "screenshot.recording.pause" }, disabled: false };
  await indicator._onPointerDown({ target: { closest: () => pauseButton }, stopPropagation() {}, preventDefault() {} });
  assert.ok(f.calls.some(call => call.method === "SystemRpc.pauseScreencast" && call.params.recordingId === ID));
  assert.equal(RecordingIndicatorApplet.format(65000), "01:05");
  assert.equal(RecordingIndicatorApplet.format(3725000), "1:02:05");
  indicator.destroy();
  f.contract.destroy();
});
