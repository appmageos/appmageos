import test from "node:test";
import assert from "node:assert/strict";
import { ScreenshotTool } from "../src/client/components/ScreenshotTool.js";
import { ApplicationContract } from "../../system-ui-server/src/client/core/ApplicationContract.js";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";

function controllerFixture() {
  const controller = Object.create(UiController.prototype);
  Object.assign(controller, { commands: new Map(), controls: new Map(), instanceId: "owned-controller", generation: 1,
    register() {}, runtimeContext() { return { controllerInstanceId: this.instanceId, generation: this.generation }; } });
  return controller;
}

test("Parent and child state queries resolve by declared state identity; duplicate owners remain ambiguous", async () => {
  const controller = controllerFixture();
  const parent = new ApplicationContract();
  parent.addFeature({ id: "desktop.overlay", states: [{ id: "desktop.overlay.state", description: "Host state", inputSchema: { type: "object", additionalProperties: false }, read: () => ({ active: false }) }] });
  parent.connectUi(controller);
  const child = new ScreenshotTool({});
  child.uiController = controller;
  child.initializeCapabilities();
  child.markCapabilitiesReady();
  const run = id => controller.executeSemantic({ kind: "command", id: "app.state.read", value: { id } });
  assert.deepEqual((await run("desktop.overlay.state")).result.value, { active: false });
  assert.equal((await run("screenshot.state")).result.value.mode, "screen");
  const advertised = controller.semanticState().commands.find(command => command.componentType === "ScreenshotTool" && command.id === "app.state.read");
  assert.deepEqual(advertised.stateIds, ["screenshot.edit.state", "screenshot.state"]);
  const second = new ScreenshotTool({});
  second.uiController = controller; second.initializeCapabilities(); second.markCapabilitiesReady();
  await assert.rejects(run("screenshot.state"), { code: "AMBIGUOUS_TARGET" });
  const exact = { kind: "command", id: "app.state.read", componentInstanceId: advertised.componentInstanceId, value: { id: "screenshot.state" } };
  assert.equal((await controller.executeSemantic(exact)).result.value.mode, "screen");
  child.destroy();
  await assert.rejects(controller.executeSemantic(exact), { code: "COMMAND_NOT_FOUND" });
  assert.equal((await run("screenshot.state")).result.value.mode, "screen", "sibling scope survives");
  second.destroy();
  assert.deepEqual((await run("desktop.overlay.state")).result.value, { active: false });
  assert.equal(controller.commands.size, 2, "only the host adapters remain");
  parent.destroy();
  assert.equal(controller.commands.size, 0);
});

test("Helper inputs, direct invocation and disposal use the same real executor", async () => {
  const component = new ScreenshotTool({});
  assert.throws(() => component.setCaptureMode({}), { code: "COMMAND_NOT_REGISTERED" });
  component.initializeCapabilities(); component.markCapabilitiesReady();
  component.updateUI = () => {};
  const target = component.model.getTarget();
  assert.equal((await component.setCaptureMode({ mode: "screen", target })).verification.passed, true);
  await assert.rejects(component.setCaptureMode({ mode: "invalid", target }), { code: "INVALID_COMMAND_INPUT" });
  assert.equal(component.model.mode, "screen");
  component.destroy();
  assert.throws(() => component.setCaptureMode({ mode: "selection", target }), { code: "CONTRACT_CLOSED" });
});

test("encoded synthetic frame proof requires spatial uniformity without claiming lossless RGB fidelity", async () => {
  const prior = process.env.SCREENSHOT_CONTRACT_IMPORT_ONLY;
  process.env.SCREENSHOT_CONTRACT_IMPORT_ONLY = "1";
  try {
    const { verifySyntheticRecordingFrame } = await import("../../../../../scripts/test/screenshot-live-contract.mjs");
    assert.equal(verifySyntheticRecordingFrame({ uniformColor: [255, 0, 255] }).maxChannelDelta, 0);
    const observed = verifySyntheticRecordingFrame({ uniformColor: [237, 12, 237] });
    assert.equal(observed.maxChannelDelta, 18); assert.equal(observed.scope, "synthetic-region-only-not-color-fidelity");
    for (const uniformColor of [null, [0, 0, 0], [255, 255, 255], [255, 80, 255], [NaN, 0, 255]]) {
      assert.throws(() => verifySyntheticRecordingFrame({ uniformColor }));
    }
  } finally {
    if (prior === undefined) delete process.env.SCREENSHOT_CONTRACT_IMPORT_ONLY;
    else process.env.SCREENSHOT_CONTRACT_IMPORT_ONLY = prior;
  }
});

test("recording fixture cleanup settles only its acknowledged receipt and refuses uncertain/foreign recorders", async () => {
  const prior = process.env.SCREENSHOT_CONTRACT_IMPORT_ONLY;
  process.env.SCREENSHOT_CONTRACT_IMPORT_ONLY = "1";
  try {
    const { settleOwnedRecording } = await import("../../../../../scripts/test/screenshot-live-contract.mjs");
    const calls = []; let status = { state: "recording", recordingId: "owned" };
    const rpc = async (method, value) => {
      calls.push({ method, value });
      if (method === "SystemRpc.getScreencastStatus") return status;
      assert.deepEqual(value, { recordingId: "owned" }); status = { state: "finished", recordingId: "owned" };
      return { success: true };
    };
    await settleOwnedRecording("owned", rpc);
    assert.equal(calls.filter(item => item.method === "SystemRpc.stopScreencast").length, 1);
    calls.length = 0; await settleOwnedRecording("owned", rpc);
    assert.equal(calls.some(item => item.method === "SystemRpc.stopScreencast"), false);
    for (const state of ["recording", "starting", "unknown", "finalizing"]) {
      calls.length = 0; status = { state, recordingId: "foreign" };
      await assert.rejects(settleOwnedRecording("owned", rpc), /STALE_TARGET|UNSETTLED/u);
      assert.equal(calls.some(item => item.method === "SystemRpc.stopScreencast"), false);
    }
    calls.length = 0; status = { state: "recording", recordingId: "unacknowledged" };
    await assert.rejects(settleOwnedRecording(null, rpc, { startAttempted: true }), /UNCERTAIN/u);
    assert.equal(calls.some(item => item.method === "SystemRpc.stopScreencast"), false);
  } finally {
    if (prior === undefined) delete process.env.SCREENSHOT_CONTRACT_IMPORT_ONLY;
    else process.env.SCREENSHOT_CONTRACT_IMPORT_ONLY = prior;
  }
});

test("Capture fixture geometry never adopts a matching app/title or first unrelated window", async () => {
  const prior = process.env.SCREENSHOT_CONTRACT_IMPORT_ONLY;
  process.env.SCREENSHOT_CONTRACT_IMPORT_ONLY = "1";
  try {
    const { ownedGeometryWindow } = await import("../../../../../scripts/test/screenshot-live-contract.mjs");
    const foreign = { id: 42, appId: "org.appmage.Calculator", title: "Calculator", windowInstanceId: "user-window" };
    assert.equal(ownedGeometryWindow([foreign], "owned"), null);
    const owned = { id: 43, windowInstanceId: "owned" };
    assert.equal(ownedGeometryWindow([foreign, owned], "owned"), owned);
    const named = { id: 45, title: "Calculator | owned - AppMageOS - org.appmage.Calculator" };
    assert.equal(ownedGeometryWindow([{ id: 46, title: "Calculator | owned-2 - AppMageOS - org.appmage.Calculator" }, named], "owned"), named);
    assert.throws(() => ownedGeometryWindow([owned, { ...owned, id: 44 }], "owned"), /AMBIGUOUS_TARGET/);
    const titled = { id: 45, title: "Calculator | owned - AppMageOS - org.appmage.Calculator" };
    assert.equal(ownedGeometryWindow([foreign, { id: 46, title: "Calculator | owned2 - AppMageOS" }, titled], "owned"), titled);
  } finally {
    if (prior === undefined) delete process.env.SCREENSHOT_CONTRACT_IMPORT_ONLY;
    else process.env.SCREENSHOT_CONTRACT_IMPORT_ONLY = prior;
  }
});

test("All generated Screenshot schemas match actual execution without evaluating app source", async () => {
  const { extractComponentCapabilities } = await import("../../../../../scripts/lib/extract-component-capabilities.mjs");
  const { fileURLToPath } = await import("node:url");
  const root = fileURLToPath(new URL("../../../../../", import.meta.url));
  const packageRoot = fileURLToPath(new URL("../src/client/", import.meta.url));
  const source = fileURLToPath(new URL("../src/client/components/ScreenshotTool.js", import.meta.url));
  const extracted = await extractComponentCapabilities(source, root, { packageRoot });
  assert.deepEqual(extracted.gaps, []);
  const component = new ScreenshotTool({});
  component.initializeCapabilities(); component.markCapabilitiesReady();
  const actual = component.applicationContract.describe();
  for (const kind of ["commands", "states"]) for (const metadata of extracted[kind]) {
    assert.equal(metadata.schemaCoverage, "source-derived");
    assert.deepEqual(metadata.inputSchema, actual[kind].find(item => item.id === metadata.id).inputSchema, metadata.id);
  }
  assert.equal(extracted.commands.length, 19);
  assert.equal(extracted.states.length, 2);
  component.destroy();
});
