import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { ComponentBase } from "@appmage/app-sdk/component";
import { RecordingSession } from "../src/client/components/RecordingSession.js";
import { RecordingIndicatorApplet } from "../src/client/components/RecordingIndicatorApplet.js";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";
import { extractComponentCapabilities } from "../../../../../scripts/lib/extract-component-capabilities.mjs";
import { agentSource } from "../../../../../scripts/lib/agent-catalogue-sources.mjs";

function controller() {
  const live = Object.assign(Object.create(UiController.prototype), {
    instanceId: "recording-controller", generation: 1, commands: new Map(), controls: new Map(), readinessPhase: "ready", register() {}
  });
  live.runtimeContext = () => ({ controllerInstanceId: live.instanceId, generation: live.generation, readinessPhase: live.readinessPhase });
  return live;
}

test("panel-lifetime recording child gates readiness, refuses ambiguity and retires only its own scope", async () => {
  const live = controller(), parent = new ComponentBase({ appClient: {} }); parent.uiController = live;
  const first = new RecordingSession({}), second = new RecordingSession({});
  first.rpc = second.rpc = async () => ({ state: "idle" });
  first.uiController = second.uiController = live;
  first.initializeCapabilities();
  const operation = { kind: "command", id: "screenshot.recording.refresh", componentInstanceId: first._componentCapabilityInstanceId, value: {} };
  await assert.rejects(live.executeSemantic(operation), { code: "TARGET_NOT_READY" });
  await parent.initializeChild(first); await parent.initializeChild(second);
  assert.notEqual(first.applicationContract, second.applicationContract);
  await assert.rejects(live.executeSemantic({ ...operation, componentInstanceId: undefined }), { code: "AMBIGUOUS_TARGET" });
  assert.equal((await live.executeSemantic(operation)).verification.passed, true);
  await parent.releaseChild(first);
  await assert.rejects(live.executeSemantic(operation), { code: "COMMAND_NOT_FOUND" });
  assert.notEqual(second.applicationContract.destroyed, true);
  parent.destroy();
  assert.equal(second.applicationContract.destroyed, true);
  assert.equal(live.commands.size, 0);
});

test("recording owner uses the production shared RPC method, not an injected owner-only test method", async () => {
  const calls = [];
  const session = new RecordingSession({ appClient: { rpcClient: { call: async (method, params, context) => {
    calls.push({ method, params, context }); return { state: "idle" };
  } } } });
  await session.initialize();
  try {
    const result = await session.refreshRecording();
    assert.equal(result.result.state, "idle"); assert.equal(result.verification.passed, true);
    assert.deepEqual(calls.map(item => item.method), ["SystemRpc.getScreencastStatus"]);
    assert.deepEqual(calls[0].params, {});
  } finally { session.destroy(); }
});

test("retired recording session rejects late refresh without publishing or reviving its subscribers", async () => {
  const session = new RecordingSession({}), parent = new ComponentBase({});
  await parent.initializeChild(session);
  let resolve, started;
  const dispatched = new Promise(done => { started = done; });
  session.rpc = () => new Promise(done => { resolve = done; started(); });
  let updates = 0; session.subscribe(() => { updates++; });
  const pending = session.refreshRecording();
  const rejected = assert.rejects(pending, { code: "CONTRACT_CLOSED" });
  await dispatched;
  parent.destroy();
  resolve({ state: "recording", recordingId: "late" });
  await rejected;
  assert.equal(session.snapshot().state, "idle"); assert.equal(updates, 0);
  assert.equal(session.subscribers.size, 0);
  assert.throws(() => session.refreshRecording(), { code: "CONTRACT_CLOSED" });
});

test("recording contribution fields derive complete schemas and typed verifiers from the lightweight SDK", async () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../..");
  const component = path.join(root, "subsystems/web-runtime/apps/screenshot/src/client/components/RecordingSession.js");
  const result = await extractComponentCapabilities(component, root);
  assert.deepEqual(result.commands.map(item => item.id), ["screenshot.recording.pause", "screenshot.recording.refresh", "screenshot.recording.resume", "screenshot.recording.stop"]);
  assert.deepEqual(result.states.map(item => item.id), ["screenshot.recording.state"]);
  assert.ok(result.commands.every(item => item.component === "RecordingSession" && item.verification && item.inputSchema));
  assert.deepEqual(result.gaps, []);
  const catalog = (await agentSource("apps"));
  const screenshot = catalog.apps.find(item => item.id === "org.appmage.Screenshot");
  const owned = screenshot.commands.filter(item => item.id.startsWith("screenshot.recording."));
  assert.deepEqual(owned.map(item => item.id).sort(), result.commands.map(item => item.id).sort());
  assert.ok(owned.every(item => item.component === "RecordingSession" && item.surface === "shell:panel"));
  assert.ok(screenshot.states.some(item => item.id === "screenshot.recording.state" && item.surface === "shell:panel"));
});

test("recording styles belong to the contribution, without moving microphone/wake/remote privacy rules", async () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../..");
  const theme = await readFile(path.join(root, "subsystems/web-runtime/apps/system-ui-server/src/client/assets/themes.css"), "utf8");
  assert.match(RecordingIndicatorApplet.styles, /\.recording-indicator\s*\{/u);
  assert.match(RecordingIndicatorApplet.styles, /@keyframes flash-pulse/u);
  assert.doesNotMatch(theme, /\.recording-(?:indicator|dot|timer)\s*[:{]/u);
  for (const selector of [".os-microphone-privacy-indicator", ".os-microphone-wake-indicator", ".os-remote-streaming-indicator"])
    assert.ok(theme.includes(selector));
});
