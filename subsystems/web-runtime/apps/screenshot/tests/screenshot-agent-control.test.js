import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildGrimArgs, runScreenshotProcess, verifyPngFile } from "../../system-ui-server/src/server/helpers/screenshot-capture.js";
import { ScreenshotModel } from "../src/client/ScreenshotModel.js";
import { ApplicationContract } from "../../system-ui-server/src/client/core/ApplicationContract.js";
import { createScreenshotTool, screenshotContract } from "./helpers/screenshot-component-fixture.js";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const VALID_TARGET = { requestId: "req-screenshot-test", generation: 1 };

// -----------------------------------------------------------------------------
// 1. Existing Server Capture & Verification Tests (Preserved)
// -----------------------------------------------------------------------------

test("Screenshot capture builds grim argv without shell interpolation and requires geometry", () => {
  assert.deepEqual(buildGrimArgs({ type: "screen", showCursor: true, filePath: "/tmp/capture.png" }), ["-c", "/tmp/capture.png"]);
  assert.deepEqual(buildGrimArgs({ type: "selection", region: { x: 10, y: 20, width: 300, height: 400 }, showCursor: false, filePath: "/tmp/capture.png" }), [
    "-g", "10,20 300x400", "/tmp/capture.png"
  ]);
  assert.throws(() => buildGrimArgs({ type: "window", filePath: "/tmp/capture.png" }), { code: "SCREENSHOT_REGION_REQUIRED" });
  assert.throws(() => buildGrimArgs({ type: "selection", region: { x: 0, y: 0, width: 0, height: 5 }, filePath: "/tmp/capture.png" }), { code: "SCREENSHOT_REGION_INVALID" });
});

test("Screenshot verification accepts only a non-empty regular PNG output", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "appmage-screenshot-"));
  const png = path.join(directory, "capture.png");
  const invalid = path.join(directory, "invalid.png");
  try {
    const ihdr = Buffer.alloc(25);
    ihdr.writeUInt32BE(13, 0); ihdr.write("IHDR", 4, "ascii"); ihdr.writeUInt32BE(40, 8); ihdr.writeUInt32BE(30, 12);
    await writeFile(png, Buffer.concat([PNG_SIGNATURE, ihdr]));
    assert.deepEqual(await verifyPngFile(png), { bytes: 33, width: 40, height: 30 });
    await writeFile(invalid, "not png", "utf8");
    await assert.rejects(verifyPngFile(invalid), error => error.code === "SCREENSHOT_VERIFY_FAILED");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Screenshot clipboard helper streams a file through argv-only process execution", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "appmage-screenshot-process-"));
  const input = path.join(directory, "input.png");
  try {
    await writeFile(input, PNG_SIGNATURE);
    const result = await runScreenshotProcess(process.execPath, ["-e", "process.stdin.resume();process.stdin.on('end',()=>process.exit(0))"], { stdinFile: input, timeoutMs: 2000 });
    assert.deepEqual(result, { success: true, error: null });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// -----------------------------------------------------------------------------
// 2. Feature Contract Registry & Schema Verification
// -----------------------------------------------------------------------------

test("ScreenshotTool describes every component command and state with strict schemas", () => {
  const domain = new ScreenshotModel();
  const registry = screenshotContract(domain);
  const description = registry.describe();

  assert.equal(description.schemaVersion, 1);
  const commandIds = description.commands.map(c => c.id).sort();
  assert.deepEqual(commandIds, [
    "screenshot.camera.choose",
    "screenshot.capture",
    "screenshot.close",
    "screenshot.copy",
    "screenshot.cursor.set",
    "screenshot.delay.set",
    "screenshot.delete",
    "screenshot.edit.close",
    "screenshot.edit.open",
    "screenshot.edit.redo",
    "screenshot.edit.save",
    "screenshot.edit.undo",
    "screenshot.markup.add",
    "screenshot.media.set",
    "screenshot.mode.set",
    "screenshot.options.set",
    "screenshot.region.set",
    "screenshot.text.read",
    "screenshot.window.select"
  ]);

  const stateIds = description.states.map(s => s.id).sort();
  assert.deepEqual(stateIds, ["screenshot.edit.state", "screenshot.state"]);

  // Window select schema
  const winSelectCmd = description.commands.find(c => c.id === "screenshot.window.select");
  assert.equal(winSelectCmd.inputSchema.type, "object");
  assert.equal(winSelectCmd.inputSchema.properties.windowId.type, "integer");
  assert.deepEqual(winSelectCmd.inputSchema.required, ["windowId", "target"]);
  assert.equal(winSelectCmd.verification, true);

  // Mode schema
  const modeCmd = description.commands.find(c => c.id === "screenshot.mode.set");
  assert.equal(modeCmd.inputSchema.type, "object");
  assert.deepEqual(modeCmd.inputSchema.properties.mode.enum, ["selection", "screen", "window"]);
  assert.equal(modeCmd.inputSchema.additionalProperties, false);
  assert.equal(modeCmd.verification, true);
  assert.deepEqual(modeCmd.inputSchema.required, ["mode", "target"]);
  assert.deepEqual(modeCmd.inputSchema.properties.target.required, ["requestId", "generation"]);

  // Media schema
  const mediaCmd = description.commands.find(c => c.id === "screenshot.media.set");
  assert.deepEqual(mediaCmd.inputSchema.properties.mediaType.enum, ["screenshot", "screencast"]);
  assert.equal(mediaCmd.inputSchema.additionalProperties, false);
  assert.deepEqual(mediaCmd.inputSchema.required, ["mediaType", "target"]);

  // Cursor schema
  const cursorCmd = description.commands.find(c => c.id === "screenshot.cursor.set");
  assert.equal(cursorCmd.inputSchema.properties.showCursor.type, "boolean");
  assert.deepEqual(cursorCmd.inputSchema.required, ["showCursor", "target"]);

  // Region schema
  const regionCmd = description.commands.find(c => c.id === "screenshot.region.set");
  assert.equal(regionCmd.inputSchema.properties.x.type, "integer");
  assert.equal(regionCmd.inputSchema.properties.width.minimum, 20);
  assert.equal(regionCmd.inputSchema.properties.height.minimum, 20);
  assert.deepEqual(regionCmd.inputSchema.required, ["x", "y", "width", "height", "target"]);

  // Capture schema
  const captureCmd = description.commands.find(c => c.id === "screenshot.capture");
  assert.deepEqual(captureCmd.inputSchema.required, ["target"]);
  assert.equal(captureCmd.inputSchema.properties.copyToClipboard.type, "boolean");

  // Close schema
  const closeCmd = description.commands.find(c => c.id === "screenshot.close");
  assert.deepEqual(closeCmd.inputSchema.required, ["target"]);
});

// -----------------------------------------------------------------------------
// 3. Synchronous State Reading & Notifications
// -----------------------------------------------------------------------------

test("Screenshot states read synchronously and notify subscribers on changes", () => {
  const domain = new ScreenshotModel({
    mode: "screen",
    mediaType: "screenshot",
    showCursor: true,
    selection: { x: 50, y: 50, width: 400, height: 300 },
    active: true,
    standaloneTarget: VALID_TARGET
  });
  const registry = screenshotContract(domain);

  let notifications = 0;
  registry.subscribe(() => { notifications++; });

  const state = registry.read("screenshot.state").value;
  assert.equal(state.mode, "screen");
  assert.equal(state.mediaType, "screenshot");
  assert.equal(state.showCursor, true);
  assert.equal(state.active, true);
  assert.deepEqual(state.target, VALID_TARGET);
  assert.deepEqual(state.selection, { x: 50, y: 50, width: 400, height: 300, active: false });

  domain.setMode("selection", VALID_TARGET);
  assert.equal(notifications, 1);
  const updatedState = registry.read("screenshot.state").value;
  assert.equal(updatedState.mode, "selection");
  assert.equal(updatedState.selection.active, true);
});

// -----------------------------------------------------------------------------
// 4. Command Execution & Input Validation
// -----------------------------------------------------------------------------

test("screenshot.mode.set and media.set switch modes with verification and reject invalid options", async () => {
  const domain = new ScreenshotModel({ active: true, standaloneTarget: VALID_TARGET });
  const registry = screenshotContract(domain);

  const modeRes = await registry.execute("screenshot.mode.set", { mode: "screen", target: VALID_TARGET });
  assert.equal(modeRes.verification.passed, true);
  assert.equal(domain.mode, "screen");

  // Window mode switches with verification using available geometry
  const winModeRes = await registry.execute("screenshot.mode.set", { mode: "window", target: VALID_TARGET });
  assert.equal(winModeRes.verification.passed, true);
  assert.equal(domain.mode, "window");

  await assert.rejects(
    registry.execute("screenshot.mode.set", { mode: "invalid-mode", target: VALID_TARGET }),
    { code: "INVALID_COMMAND_INPUT" }
  );

  const mediaRes = await registry.execute("screenshot.media.set", { mediaType: "screencast", target: VALID_TARGET });
  assert.equal(mediaRes.verification.passed, true);
  assert.equal(domain.mediaType, "screencast");

  await assert.rejects(
    registry.execute("screenshot.media.set", { mediaType: "audio-only", target: VALID_TARGET }),
    { code: "INVALID_COMMAND_INPUT" }
  );
});

test("screenshot.cursor.set and screenshot.region.set validate bounds and verify updates", async () => {
  const domain = new ScreenshotModel({ mode: "selection", active: true, standaloneTarget: VALID_TARGET });
  const registry = screenshotContract(domain);

  const cursorRes = await registry.execute("screenshot.cursor.set", { showCursor: true, target: VALID_TARGET });
  assert.equal(cursorRes.verification.passed, true);
  assert.equal(domain.showCursor, true);

  await assert.rejects(
    registry.execute("screenshot.cursor.set", { showCursor: "yes", target: VALID_TARGET }),
    { code: "INVALID_COMMAND_INPUT" }
  );

  const regionRes = await registry.execute("screenshot.region.set", {
    x: 120,
    y: 80,
    width: 640,
    height: 480,
    target: VALID_TARGET
  });
  assert.equal(regionRes.verification.passed, true);
  assert.deepEqual(domain.selection, { x: 120, y: 80, width: 640, height: 480, active: true });

  // Rejects regions smaller than 20x20
  await assert.rejects(
    registry.execute("screenshot.region.set", { x: 0, y: 0, width: 10, height: 10, target: VALID_TARGET }),
    { code: "INVALID_COMMAND_INPUT" }
  );

  // Rejects negative coordinates
  await assert.rejects(
    registry.execute("screenshot.region.set", { x: -5, y: 10, width: 100, height: 100, target: VALID_TARGET }),
    { code: "INVALID_COMMAND_INPUT" }
  );
});

// -----------------------------------------------------------------------------
// 5. Capture Execution & Verification
// -----------------------------------------------------------------------------

test("screenshot.capture executes capture via delegate, verifies output, and handles failures", async () => {
  const domain = new ScreenshotModel({ active: true, standaloneTarget: VALID_TARGET });
  const registry = screenshotContract(domain);

  // Rejects when delegate is absent
  await assert.rejects(
    registry.execute("screenshot.capture", { target: VALID_TARGET }),
    { code: "CONTROL_NOT_ACTIONABLE" }
  );

  let capturedParams = null;
  domain.delegate = {
    onCapture: async (options) => {
      capturedParams = options;
      return {
        success: true,
        filepath: "/home/user/Pictures/Screenshots/Screenshot_2026-10-04.png",
        bytes: 1048576,
        pixel: { width: 480, height: 360 },
        clipboardCopied: true
      };
    },
    onClose: () => {}
  };

  const captureOutcome = await registry.execute("screenshot.capture", {
    type: "selection",
    showCursor: false,
    target: VALID_TARGET
  });

  assert.equal(captureOutcome.verification.passed, true);
  assert.equal(captureOutcome.result.filepath, "/home/user/Pictures/Screenshots/Screenshot_2026-10-04.png");
  assert.equal(captureOutcome.result.bytes, 1048576);
  assert.equal(capturedParams.type, "selection");

  // Window mode capture rejects with NO_WINDOW_TARGET when no window is selected
  await assert.rejects(
    registry.execute("screenshot.capture", { type: "window", target: VALID_TARGET }),
    { code: "NO_WINDOW_TARGET" }
  );

  // Select authoritative window and verify window mode capture uses exact window bounds
  domain.authoritativeWindows = [
    { id: 42, appId: "org.appmage.Calculator", title: "Calculator", x: 150, y: 120, width: 400, height: 500 }
  ];
  const selectOutcome = await registry.execute("screenshot.window.select", { windowId: 42, target: VALID_TARGET });
  assert.equal(selectOutcome.verification.passed, true);
  assert.equal(domain.selectedWindow.id, 42);

  const winCaptureOutcome = await registry.execute("screenshot.capture", { type: "window", target: VALID_TARGET });
  assert.equal(winCaptureOutcome.verification.passed, true);
  assert.equal(capturedParams.type, "window");
  assert.deepEqual(capturedParams.region, { x: 150, y: 120, width: 400, height: 500, windowId: 42 });

  // Rejects on verification failure when delegate returns empty output or no filepath
  domain.delegate.onCapture = async () => ({
    success: true,
    filepath: null,
    bytes: 0
  });
  await assert.rejects(
    registry.execute("screenshot.capture", { target: VALID_TARGET }),
    { code: "VERIFICATION_FAILED" }
  );

  // Rejects on delegate failure
  domain.delegate.onCapture = async () => ({ success: false, error: "grim process terminated with code 1" });
  await assert.rejects(
    registry.execute("screenshot.capture", { target: VALID_TARGET }),
    { code: "CAPTURE_FAILED" }
  );
});

test("screenshot.close dismisses overlay via delegate with verification", async () => {
  const domain = new ScreenshotModel({ active: true, standaloneTarget: VALID_TARGET });
  const registry = screenshotContract(domain);

  let closed = false;
  domain.delegate = {
    onClose: () => { closed = true; }
  };

  const closeOutcome = await registry.execute("screenshot.close", { target: VALID_TARGET });
  assert.equal(closeOutcome.verification.passed, true);
  assert.equal(closed, true);
  assert.equal(domain.active, false);
});

// -----------------------------------------------------------------------------
// 6. Host ApplicationContract Borrowing & Lifecycle Guards
// -----------------------------------------------------------------------------

test("ScreenshotTool owns its managed scope and leaves the parent contract untouched", () => {
  const hostContract = new ApplicationContract();
  const mockAppClient = { rpc: async () => ({}) };

  const overlay = createScreenshotTool(mockAppClient, {
    applicationContract: hostContract
  });

  assert.notEqual(overlay.applicationContract, hostContract);
  assert.equal(hostContract.commands.has("screenshot.mode.set"), false);
  assert.equal(hostContract.commands.has("screenshot.capture"), false);
  assert.equal(hostContract.states.has("screenshot.state"), false);
  assert.equal(overlay.applicationContract.commands.has("screenshot.capture"), true);

  // Destruction of borrowed child does NOT destroy host contract
  overlay.destroy();
  assert.equal(hostContract.destroyed, false);
});

test("OsScreenshotOverlay creates standalone ApplicationContract when none provided and cleans up", () => {
  const mockAppClient = { rpc: async () => ({}) };
  const overlay = createScreenshotTool(mockAppClient, {});

  assert.ok(overlay.applicationContract instanceof ApplicationContract);
  assert.equal(overlay.applicationContract.commands.has("screenshot.capture"), true);

  overlay.destroy();
  assert.equal(overlay.applicationContract.destroyed, true);
});

// -----------------------------------------------------------------------------
// 7. Human DOM Command Bindings & Release Lifecycle
// -----------------------------------------------------------------------------

test("OsScreenshotOverlay binds commands to DOM elements with shared executor parity and clean release", () => {
  const mockAppClient = { rpc: async () => ({}) };
  const overlay = createScreenshotTool(mockAppClient, {});

  const root = {
    querySelectorAll: () => [],
    querySelector: () => null,
    innerHTML: ""
  };
  overlay.root = root;

  const btnModeScreen = {
    dataset: { mode: "screen" },
    isConnected: true,
    addEventListener: () => {},
    removeEventListener: () => {}
  };
  const btnCapture = {
    dataset: {},
    isConnected: true,
    addEventListener: () => {},
    removeEventListener: () => {}
  };

  overlay.bindCommand(btnModeScreen, {
    commandId: "screenshot.mode.set",
    input: () => ({ target: overlay.model.getTarget(), mode: "screen" })
  });
  assert.equal(btnModeScreen.dataset.agentCommandBound, "true");
  assert.equal(btnModeScreen.dataset.command, "screenshot.mode.set");

  overlay.bindCommand(btnCapture, {
    commandId: "screenshot.capture",
    input: () => ({ target: overlay.model.getTarget() })
  });
  assert.equal(btnCapture.dataset.agentCommandBound, "true");
  assert.equal(btnCapture.dataset.command, "screenshot.capture");

  // Releasing bindings removes dataset markers
  overlay.releaseCommandBindings(btnModeScreen);
  assert.equal(btnModeScreen.dataset.agentCommandBound, undefined);
  assert.equal(btnModeScreen.dataset.command, undefined);

  overlay.destroy();
});

// -----------------------------------------------------------------------------
// 8. Clipboard Preservation Option & Default Behavior
// -----------------------------------------------------------------------------

test("screenshot.capture propagates copyToClipboard option and verifies truthful clipboardCopied result", async () => {
  const domain = new ScreenshotModel({ active: true, standaloneTarget: VALID_TARGET });
  const registry = screenshotContract(domain);

  let capturedParams = null;
  domain.delegate = {
    onCapture: async (options) => {
      capturedParams = options;
      return {
        success: true,
        filepath: "/home/user/Pictures/Screenshots/Screenshot_2026-10-04.png",
        bytes: 1048576,
        pixel: { width: 480, height: 360 },
        clipboardCopied: options.copyToClipboard
      };
    },
    onClose: () => {}
  };

  // 1. Explicit copyToClipboard: false
  const falseOutcome = await registry.execute("screenshot.capture", {
    type: "screen",
    copyToClipboard: false,
    target: VALID_TARGET
  });
  assert.equal(falseOutcome.verification.passed, true);
  assert.equal(falseOutcome.verification.evidence.clipboardCopied, false);
  assert.equal(falseOutcome.result.clipboardCopied, false);
  assert.equal(capturedParams.copyToClipboard, false);

  // 2. Default copyToClipboard propagates true
  const defaultOutcome = await registry.execute("screenshot.capture", {
    type: "screen",
    target: VALID_TARGET
  });
  assert.equal(defaultOutcome.verification.passed, true);
  assert.equal(defaultOutcome.verification.evidence.clipboardCopied, true);
  assert.equal(defaultOutcome.result.clipboardCopied, true);
  assert.equal(capturedParams.copyToClipboard, true);
});


const OUTPUT_DISPLAYS = [{ enabled: true, position: "0,0", scale: 1 }];
function installFullOutputGeometry() {
  const previous = { window: globalThis.window, screen: globalThis.screen };
  globalThis.window = { ...(globalThis.window || {}), innerWidth: 1920, innerHeight: 1080, dispatchEvent() {}, addEventListener() {}, removeEventListener() {} };
  globalThis.screen = { width: 1920, height: 1080 };
  return () => { globalThis.window = previous.window; if (previous.screen === undefined) delete globalThis.screen; else globalThis.screen = previous.screen; };
}

test("OsScreenshotOverlay.triggerCapture passes copyToClipboard to SystemRpc.captureScreenshot and defaults to true", async () => {
  const rpcCalls = [];
  const restoreGeometry = installFullOutputGeometry();
  const mockAppClient = {
    rpcClient: {
      call: async (method, params) => {
        if (method === "OSConfigurationRpc.getDisplays") return OUTPUT_DISPLAYS;
        rpcCalls.push({ method, params });
        return {
          success: true,
          filepath: "/tmp/fake.png",
          bytes: 512,
          pixel: { width: 480, height: 360 },
          clipboardCopied: params.copyToClipboard
        };
      }
    }
  };

  const overlay = createScreenshotTool(mockAppClient, {});

  // Call with copyToClipboard: false
  const res1 = await overlay.triggerCapture({ copyToClipboard: false });
  assert.equal(res1.clipboardCopied, false);
  const captureCall1 = rpcCalls.find(c => c.method === "SystemRpc.captureScreenshot" && c.params.copyToClipboard === false);
  assert.ok(captureCall1);
  assert.equal(captureCall1.params.copyToClipboard, false);

  // Call with default options
  overlay.model.active = true;
  const res2 = await overlay.triggerCapture({});
  assert.equal(res2.clipboardCopied, true);
  const captureCall2 = rpcCalls.find(c => c.method === "SystemRpc.captureScreenshot" && c.params.copyToClipboard === true);
  assert.ok(captureCall2);
  assert.equal(captureCall2.params.copyToClipboard, true);

  overlay.destroy();
  restoreGeometry();
});

test("OsScreenshotOverlay.triggerCapture hides all selector elements before capture RPC is called and restores on failure", async () => {
  let capturedState = {};
  let rpcCalled = false;
  let shutterSoundPlayed = false;
  const restoreGeometry = installFullOutputGeometry();

  const mockAppClient = {
    rpcClient: {
      call: async (method, params) => {
        if (method === "OSConfigurationRpc.getDisplays") return OUTPUT_DISPLAYS;
        if (method === "SystemRpc.captureScreenshot") {
          rpcCalled = true;
          capturedState = {
            rootVisibility: overlay.root.style.visibility,
            boxDisplay: overlay.box.style.display,
            dimmerDisplay: overlay.dimmer.style.display,
            dimmerClipPath: overlay.dimmer.style.clipPath,
            winHighlightDisplay: overlay.winHighlight.style.display,
            menuDisplay: overlay.menuWrapper.style.display,
            menuOpacity: overlay.menuWrapper.style.opacity,
            flashDisplay: overlay.flash.style.display
          };
          return { success: true, filepath: "/tmp/clean.png", bytes: 1024, clipboardCopied: true, pixel: { width: 480, height: 360 }, scale: 1, scaleSource: "single-output" };
        }
        if (method === "AudioEngineRpc.playEvent") {
          shutterSoundPlayed = true;
          return { success: true };
        }
        return {};
      }
    }
  };

  const overlay = createScreenshotTool(mockAppClient, {});
  overlay.root = { style: {} };
  overlay.menuWrapper = { style: {} };
  overlay.box = { style: {} };
  overlay.dimmer = { style: {} };
  overlay.winHighlight = { style: {} };
  overlay.flash = { style: {} };
  overlay.model.active = true;

  // 1. Successful capture: ensure elements are hidden during RPC execution
  const res = await overlay.triggerCapture({});
  assert.equal(rpcCalled, true);
  assert.equal(res.success, true);
  assert.equal(capturedState.rootVisibility, "hidden");
  assert.equal(capturedState.boxDisplay, "none");
  assert.equal(capturedState.dimmerDisplay, "none");
  assert.equal(capturedState.dimmerClipPath, "none");
  assert.equal(capturedState.winHighlightDisplay, "none");
  assert.equal(capturedState.menuDisplay, "none");
  assert.equal(capturedState.menuOpacity, "0");
  assert.equal(capturedState.flashDisplay, "none");
  assert.equal(shutterSoundPlayed, true);

  // 2. Failure: ensure elements are restored when RPC fails
  const failingAppClient = {
    rpcClient: {
      call: async (method) => {
        if (method === "OSConfigurationRpc.getDisplays") return OUTPUT_DISPLAYS;
        if (method === "SystemRpc.captureScreenshot") {
          throw new Error("Grim process failed");
        }
        return {};
      }
    }
  };

  const failingOverlay = createScreenshotTool(failingAppClient, {});
  failingOverlay.root = { style: {} };
  failingOverlay.menuWrapper = { style: {} };
  failingOverlay.box = { style: {} };
  failingOverlay.dimmer = { style: {} };
  failingOverlay.winHighlight = { style: {} };
  failingOverlay.flash = { style: {} };
  failingOverlay.model.active = true;
  failingOverlay.model.mode = "selection"; // Area: the box comes back after a failed capture

  await assert.rejects(
    () => failingOverlay.triggerCapture({}),
    /Grim process failed/
  );

  assert.equal(failingOverlay.root.style.visibility, "visible");
  assert.equal(failingOverlay.menuWrapper.style.display, "");
  assert.equal(failingOverlay.menuWrapper.style.opacity, "1");
  assert.equal(failingOverlay.box.style.display, "block");
  assert.equal(failingOverlay.dimmer.style.display, "block");

  overlay.destroy();
  failingOverlay.destroy();
  restoreGeometry();
});

test("A replacement during capture cannot be dismissed or modified by the old request", async () => {
  let current = { requestId: "capture-old", generation: 1 };
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const restoreGeometry = installFullOutputGeometry();
  const overlay = createScreenshotTool({ rpcClient: { call: async method => (method === "OSConfigurationRpc.getDisplays" ? OUTPUT_DISPLAYS : pending) } }, { readTransientTarget: () => current });
  let dismissed = 0;
  overlay.deactivate = () => { dismissed++; };
  overlay.menuWrapper = { style: {} };
  const operation = overlay.triggerCapture({ target: { ...current }, copyToClipboard: false });
  await new Promise(resolve => setTimeout(resolve, 100));
  current = { requestId: "capture-new", generation: 2 };
  overlay.menuWrapper.style.opacity = "0.75";
  finish({ success: true, filepath: "/tmp/owned.png", bytes: 512, pixel: { width: 20, height: 20 } });
  await assert.rejects(operation, error => error.code === "STALE_TARGET");
  assert.equal(dismissed, 0);
  assert.equal(overlay.menuWrapper.style.opacity, "0.75");
  overlay.destroy();
  restoreGeometry();
});

// -----------------------------------------------------------------------------
// 9. Transient Safety, Stale Target & Inactive Rejection Tests
// -----------------------------------------------------------------------------

test("Screenshot commands reject execution when overlay is inactive or hidden", async () => {
  let activeTarget = null;
  const domain = new ScreenshotModel({
    readTransientTarget: () => activeTarget
  });
  const registry = screenshotContract(domain);

  // Inactive overlay rejects command even with plausible target
  await assert.rejects(
    registry.execute("screenshot.mode.set", { mode: "screen", target: { requestId: "req-1", generation: 1 } }),
    { code: "CONTROL_NOT_ACTIONABLE" }
  );

  await assert.rejects(
    registry.execute("screenshot.capture", { target: { requestId: "req-1", generation: 1 } }),
    { code: "CONTROL_NOT_ACTIONABLE" }
  );

  // State reader publishes target: null when inactive
  const state = registry.read("screenshot.state").value;
  assert.equal(state.active, false);
  assert.equal(state.target, null);
});

test("Screenshot commands reject stale target, replaced transient, and generation mismatch", async () => {
  let activeTarget = { requestId: "transient-active", generation: 1 };
  const domain = new ScreenshotModel({
    readTransientTarget: () => activeTarget
  });
  const registry = screenshotContract(domain);

  // 1. Matching target succeeds
  const okOutcome = await registry.execute("screenshot.mode.set", {
    mode: "screen",
    target: { requestId: "transient-active", generation: 1 }
  });
  assert.equal(okOutcome.verification.passed, true);

  // 2. Stale target requestId rejected
  await assert.rejects(
    registry.execute("screenshot.mode.set", {
      mode: "screen",
      target: { requestId: "transient-stale", generation: 1 }
    }),
    { code: "STALE_TARGET" }
  );

  // 3. Generation mismatch rejected
  await assert.rejects(
    registry.execute("screenshot.cursor.set", {
      showCursor: true,
      target: { requestId: "transient-active", generation: 2 }
    }),
    { code: "STALE_TARGET" }
  );

  // 4. Replacement transient rejects previously valid target
  activeTarget = { requestId: "transient-replacement", generation: 1 };
  await assert.rejects(
    registry.execute("screenshot.mode.set", {
      mode: "selection",
      target: { requestId: "transient-active", generation: 1 }
    }),
    { code: "STALE_TARGET" }
  );

  // But succeeds with new active replacement target
  const replacementOutcome = await registry.execute("screenshot.mode.set", {
    mode: "selection",
    target: { requestId: "transient-replacement", generation: 1 }
  });
  assert.equal(replacementOutcome.verification.passed, true);
});

test("Launcher dismissal closes interactive lane without dismissing modal screenshot overlay", async () => {
  const dismissedLanes = [];
  const openedLanes = [];

  const mockAppClient = {
    rpc: async (method, params) => {
      if (method === "DesktopWindowRpc.dismissTransientSurface") {
        dismissedLanes.push(params.lane);
        return { success: true };
      }
      if (method === "DesktopWindowRpc.openTransientSurface") {
        openedLanes.push(params.lane);
        return { success: true, mode: "overlay" };
      }
      return { success: true };
    }
  };

  // Simulate launcher dismissing interactive lane on launching Screenshot
  await mockAppClient.rpc("DesktopWindowRpc.dismissTransientSurface", {
    lane: "interactive",
    reason: "application-launched"
  });
  assert.deepEqual(dismissedLanes, ["interactive"]);

  // Overlay in lane modal is mounted and remains active
  const overlay = createScreenshotTool(mockAppClient, {
    readTransientTarget: () => ({ requestId: "modal-screenshot", generation: 1 })
  });
  assert.equal(overlay.active, true);
  assert.deepEqual(overlay.model.getTarget(), { requestId: "modal-screenshot", generation: 1 });

  // Dismissing interactive lane again does not affect modal overlay
  await mockAppClient.rpc("DesktopWindowRpc.dismissTransientSurface", {
    lane: "interactive",
    reason: "escape-pressed"
  });
  assert.equal(overlay.active, true);
  assert.deepEqual(overlay.model.getTarget(), { requestId: "modal-screenshot", generation: 1 });
});


test("a capture the backend reports as failed keeps the overlay open, stays silent and shows the reason", async () => {
  let shutter = false;
  const closed = [];
  const restoreGeometry = installFullOutputGeometry();
  const appClient = { rpcClient: { call: async method => {
    if (method === "OSConfigurationRpc.getDisplays") return OUTPUT_DISPLAYS;
    if (method === "SystemRpc.captureScreenshot") return { success: false, error: "grim: compositor refused" };
    if (method === "AudioEngineRpc.playEvent") { shutter = true; return { success: true }; }
    return {};
  } } };
  const overlay = createScreenshotTool(appClient, {});
  const banner = { style: { display: "none" }, textContent: "" };
  overlay.root = { style: {}, querySelector: selector => (selector === ".screenshot-error" ? banner : null) };
  overlay.menuWrapper = { style: {} }; overlay.box = { style: {} }; overlay.dimmer = { style: {} }; overlay.winHighlight = { style: {} }; overlay.flash = { style: {} };
  overlay.model.active = true;
  const listener = () => closed.push(true);
  globalThis.window?.addEventListener?.("desktop-close-overlays", listener);
  await assert.rejects(overlay.triggerCapture({}), /compositor refused/u);
  globalThis.window?.removeEventListener?.("desktop-close-overlays", listener);
  assert.equal(shutter, false, "no shutter sound for a failed capture");
  assert.equal(overlay.model.active, true, "overlay stays active so the person can retry");
  assert.equal(closed.length, 0, "overlay is not dismissed");
  assert.equal(banner.textContent, "grim: compositor refused");
  assert.equal(banner.style.display, "block");
  assert.equal(overlay.root.style.visibility, "visible");
  restoreGeometry();
});

test("a recording that just started is verified by its target file, a screenshot still needs saved bytes", () => {
  const contract = screenshotContract(new ScreenshotModel({ readTransientTarget: () => ({ requestId: "r", generation: 1 }) }));
  const verify = contract.commands.get("screenshot.capture").verify;
  const id = "6f1c2d9e-8a4b-4c1e-9b7a-0d3e5f6a7b8c";
  assert.equal(verify({}, { success: true, filepath: "/v/a.mp4", bytes: 0, recording: true, recordingId: id }).passed, true);
  assert.equal(verify({}, { success: true, filepath: "/v/a.mp4", bytes: 0, recording: true }).passed, false, "a recording needs its identity");
  assert.equal(verify({}, { success: true, filepath: "/p/a.png", bytes: 0, recording: false }).passed, false);
  assert.equal(verify({}, { success: true, filepath: "/p/a.png", bytes: 321, recording: false }).passed, false, "a screenshot needs pixel dimensions");
  assert.equal(verify({}, { success: true, filepath: "/p/a.png", bytes: 321, recording: false, pixel: { width: 20, height: 20 } }).passed, true);
  assert.equal(verify({}, { success: true, filepath: null, bytes: 0, recording: true, recordingId: id }).passed, false);
});

test("selection coordinates are converted from overlay space to output space and windows the other way", async () => {
  const previous = { window: globalThis.window, screen: globalThis.screen, document: globalThis.document };
  const rpcCalls = [];
  let displays = [{ enabled: true, position: "0,0", scale: 1.25 }];
  globalThis.window = { innerWidth: 1536, innerHeight: 816, dispatchEvent() {}, addEventListener() {}, removeEventListener() {} };
  globalThis.screen = { width: 1536, height: 864 };
  globalThis.document = { body: { classList: { contains: () => false } } };
  const build = insets => {
    const overlay = createScreenshotTool({ rpcClient: { call: async (method, params) => {
      rpcCalls.push({ method, params });
      if (method === "OSConfigurationRpc.getDisplays") return displays;
      return { success: true, filepath: "/tmp/a.png", bytes: 10, pixel: { width: 1, height: 1 } };
    } } }, insets === undefined ? {} : { readViewportGeometry: () => ({ insets }) });
    overlay.root = { style: {} };
    overlay.menuWrapper = { style: {} }; overlay.box = { style: {} }; overlay.dimmer = { style: {} }; overlay.winHighlight = { style: {} }; overlay.flash = { style: {} };
    overlay.model.active = true;
    return overlay;
  };
  const shotRegion = () => rpcCalls.filter(call => call.method === "SystemRpc.captureScreenshot").at(-1)?.params.region;
  try {
    // registered insets: a top panel of 48px
    const overlay = build({ top: 48, bottom: 0, left: 0, right: 0 });
    await overlay.triggerCapture({ type: "selection", region: { x: 100, y: 100, width: 320, height: 240 } });
    assert.deepEqual(shotRegion(), { x: 100, y: 148, width: 320, height: 240 }, "overlay y=100 is output y=148");
    overlay.authoritativeWindows = [{ id: 7, appId: "x", title: "t", x: 50, y: 200, width: 300, height: 200 }];
    assert.equal(overlay.selectWindowAtPoint(60, 160)?.id, 7);
    assert.equal(overlay.selectWindowAtPoint(60, 140), null);
    // Area mode never shows the window highlight (it used to appear once the geometry arrived)
    overlay.positionWindowHighlight();
    assert.equal(overlay.winHighlight.style.display, "none");
    overlay.model.mode = "window";
    overlay.positionWindowHighlight();
    assert.equal(overlay.winHighlight.style.top, "152px");
    overlay.model.mode = "selection";
    overlay.model.active = true;
    await overlay.triggerCapture({ type: "window", region: { x: 50, y: 200, width: 300, height: 200, windowId: 7 } });
    assert.deepEqual(shotRegion(), { x: 50, y: 200, width: 300, height: 200, windowId: 7 }, "window geometry is already output space");

    // two opposing panels and a non-zero output origin are computed exactly
    globalThis.window.innerHeight = 768; globalThis.window.innerWidth = 1496;
    displays = [{ enabled: true, position: "1920,0" }];
    const dual = build({ top: 48, bottom: 48, left: 40, right: 0 });
    dual.model.active = true;
    await dual.triggerCapture({ type: "selection", region: { x: 10, y: 20, width: 100, height: 100 } });
    assert.deepEqual(shotRegion(), { x: 1920 + 40 + 10, y: 48 + 20, width: 100, height: 100 });

    // insets that do not add up to the output, several outputs and a missing hook are unsupported, never guessed
    globalThis.window.innerHeight = 816; globalThis.window.innerWidth = 1536;
    displays = [{ enabled: true, position: "0,0" }];
    for (const [label, instance] of [["stale insets", build({ top: 10, bottom: 0, left: 0, right: 0 })], ["no hook", build()]]) {
      instance.model.active = true;
      rpcCalls.length = 0;
      await assert.rejects(instance.triggerCapture({ type: "selection", region: { x: 10, y: 10, width: 50, height: 50 } }), { code: "GEOMETRY_UNAVAILABLE" }, label);
      assert.equal(rpcCalls.some(call => call.method === "SystemRpc.captureScreenshot"), false, `${label}: nothing is captured at a guessed position`);
    }
    displays = [{ enabled: true, name: "eDP-1", position: "0,0" }, { enabled: true, name: "DP-1", position: "1536,0" }];
    const multi = build({ top: 48, bottom: 0, left: 0, right: 0 });
    multi.model.active = true;
    await assert.rejects(multi.triggerCapture({ type: "selection", region: { x: 10, y: 10, width: 50, height: 50 } }), { code: "GEOMETRY_UNAVAILABLE" });
    // without a panel at all the overlay covers the output and needs no hook
    globalThis.window.innerHeight = 864;
    displays = [{ enabled: true, position: "0,0" }];
    const bare = build();
    bare.model.active = true;
    await bare.triggerCapture({ type: "selection", region: { x: 5, y: 6, width: 50, height: 50 } });
    assert.deepEqual(shotRegion(), { x: 5, y: 6, width: 50, height: 50 });
  } finally { Object.assign(globalThis, previous); if (previous.screen === undefined) delete globalThis.screen; }
});

test("the shared overlay viewport insets sum visible panels per edge and ignore auto-hide panels", async () => {
  const { OsSystemOverlay } = await import("../../desktop-shell/src/client/components/overlays/OsSystemOverlay.js");
  const compute = settings => OsSystemOverlay.prototype.computeViewportInsets.call({ panelSettings: settings }, settings);
  assert.deepEqual(compute({ panels: [{ position: "top", height: 48 }] }), { top: 48, bottom: 0, left: 0, right: 0 });
  assert.deepEqual(compute({ panels: [{ position: "bottom", height: 40 }] }), { top: 0, bottom: 40, left: 0, right: 0 });
  assert.deepEqual(compute({ panels: [{ position: "left", height: 56 }] }), { top: 0, bottom: 0, left: 56, right: 0 });
  assert.deepEqual(compute({ panels: [{ position: "right", height: 56 }] }), { top: 0, bottom: 0, left: 0, right: 56 });
  assert.deepEqual(compute({ panels: [{ position: "top", height: 48 }, { position: "bottom", height: 32 }] }), { top: 48, bottom: 32, left: 0, right: 0 }, "opposing panels");
  assert.deepEqual(compute({ panels: [{ position: "top", height: 48 }, { position: "top", height: 24 }] }), { top: 72, bottom: 0, left: 0, right: 0 }, "stacked panels add");
  assert.deepEqual(compute({ panels: [{ position: "top", height: 48, autoHide: true }, { position: "left", height: 40 }] }), { top: 0, bottom: 0, left: 40, right: 0 }, "auto-hide reserves nothing");
  assert.deepEqual(compute({ panels: [{ position: "top" }] }), { top: 48, bottom: 0, left: 0, right: 0 }, "default height");
  assert.deepEqual(compute({ position: "top" }), { top: 0, bottom: 0, left: 0, right: 0 }, "legacy single settings carry no panels array");
});

test("a resize or scale change re-validates geometry instead of reusing stale insets", async () => {
  const previous = { window: globalThis.window, screen: globalThis.screen, document: globalThis.document };
  const calls = [];
  globalThis.window = { innerWidth: 1536, innerHeight: 816, dispatchEvent() {}, addEventListener() {}, removeEventListener() {} };
  globalThis.screen = { width: 1536, height: 864 };
  globalThis.document = { body: { classList: { contains: () => false } } };
  try {
    const overlay = createScreenshotTool({ rpcClient: { call: async (method, params) => {
      calls.push(method);
      if (method === "OSConfigurationRpc.getDisplays") return [{ enabled: true, position: "0,0", scale: 1.25 }];
      return { success: true, filepath: "/tmp/a.png", bytes: 1, pixel: { width: 1, height: 1 } };
    } } }, { readViewportGeometry: () => ({ insets: { top: 48, bottom: 0, left: 0, right: 0 } }) });
    assert.equal((await overlay.resolveGeometry()).supported, true);
    // scale 1.25 -> 1.0: the logical output grows to 1920x1080 while the same insets are registered
    globalThis.screen = { width: 1920, height: 1080 };
    globalThis.window.innerWidth = 1920; globalThis.window.innerHeight = 1032;
    assert.deepEqual((await overlay.resolveGeometry()).origin, { x: 0, y: 48 });
    // a viewport that no longer matches the registered reservation is reported, not guessed
    globalThis.window.innerHeight = 900;
    const stale = await overlay.resolveGeometry();
    assert.equal(stale.supported, false);
    assert.match(stale.reason, /insets do not match/u);
  } finally { Object.assign(globalThis, previous); if (previous.screen === undefined) delete globalThis.screen; if (previous.document === undefined) delete globalThis.document; }
});

test("full-screen proof coverage is an exact rectangular union and refuses a one pixel gap", async () => {
  process.env.SCREENSHOT_CONTRACT_IMPORT_ONLY = "1";
  const { findUncoveredCell } = await import("../../../../../scripts/test/screenshot-live-contract.mjs");
  const W = 1536, H = 864;
  const full = [{ x: 0, y: 0, w: W, h: 48 }, { x: 0, y: 48, w: W, h: H - 48 }];
  assert.deepEqual(findUncoveredCell(W, H, full), { covered: true, reason: null, cell: null });
  // overlapping and nested rectangles are fine
  assert.equal(findUncoveredCell(W, H, [...full, { x: 10, y: 10, w: 100, h: 100 }]).covered, true);
  // a one pixel band between the panel and the overlay is found exactly, which a 4px grid could miss
  const gap = findUncoveredCell(W, H, [{ x: 0, y: 0, w: W, h: 48 }, { x: 0, y: 49, w: W, h: H - 49 }]);
  assert.equal(gap.covered, false);
  assert.deepEqual(gap.cell, { x: 0, y: 48, w: W, h: 1 });
  // a one pixel column at the edge, and a one pixel hole between panels on the left
  assert.deepEqual(findUncoveredCell(W, H, [{ x: 0, y: 0, w: W - 1, h: H }]).cell, { x: W - 1, y: 0, w: 1, h: H });
  const hole = findUncoveredCell(W, H, [{ x: 0, y: 0, w: W, h: 100 }, { x: 0, y: 100, w: 600, h: H - 100 }, { x: 601, y: 100, w: W - 601, h: H - 100 }]);
  assert.deepEqual(hole.cell, { x: 600, y: 100, w: 1, h: H - 100 });
  // geometry that is not finite, empty, oversized or unbounded is refused before any capture
  for (const bad of [[{ x: 0, y: 0, w: NaN, h: 10 }], [{ x: 0, y: 0, w: 0, h: 10 }], [{ x: 0, y: 0, w: W + 1, h: H }], [{ x: -1, y: 0, w: W, h: H }], []]) {
    assert.equal(findUncoveredCell(W, H, bad).covered, false);
  }
  assert.equal(findUncoveredCell(W, H, Array.from({ length: 17 }, () => ({ x: 0, y: 0, w: W, h: H }))).covered, false, "more rectangles than the bound");
  assert.equal(findUncoveredCell(Infinity, H, full).covered, false);
  delete process.env.SCREENSHOT_CONTRACT_IMPORT_ONLY;
});

test("a forked background owner holding stderr does not delay completion, and failures still report stderr", async () => {
  // models wl-copy: the foreground process exits at once while a child keeps the inherited stderr pipe open
  const forker = "const { spawn } = require('node:child_process'); spawn(process.execPath, ['-e', 'setTimeout(() => {}, 4000)'], { stdio: ['ignore', 'ignore', 'inherit'], detached: true }).unref(); process.exit(0);";
  const startedAt = Date.now();
  const ok = await runScreenshotProcess(process.execPath, ["-e", forker], { timeoutMs: 8000 });
  assert.deepEqual(ok, { success: true, error: null });
  assert.ok(Date.now() - startedAt < 2500, `completion took ${Date.now() - startedAt}ms, it must not wait for the background owner`);
  const failed = await runScreenshotProcess(process.execPath, ["-e", "console.error('no seat'); process.exit(3)"], { timeoutMs: 4000 });
  assert.equal(failed.success, false);
  assert.match(failed.error, /no seat/u);
});

test("process helper survives throwing kills, destroys its input on timeout and stays bounded", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "appmage-screenshot-kill-"));
  const input = path.join(directory, "input.bin");
  try {
    await writeFile(input, Buffer.alloc(4 * 1024 * 1024, 7));
    const uncaught = [];
    const onUncaught = error => uncaught.push(error);
    process.on("uncaughtException", onUncaught);
    // a process that never reads its stdin: the timeout must destroy the file stream and resolve in bounded time
    const hung = process.execPath;
    const startedAt = Date.now();
    const result = await runScreenshotProcess(hung, ["-e", "setTimeout(() => {}, 20000)"], { stdinFile: input, timeoutMs: 400 });
    assert.equal(result.success, false);
    assert.match(result.error, /timed out/u);
    assert.ok(Date.now() - startedAt < 3000);
    // a missing input file: the input error path kills (even a process that already exited) without an uncaught error
    const missing = await runScreenshotProcess(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { stdinFile: path.join(directory, "nope.bin"), timeoutMs: 3000 });
    assert.equal(missing.success, false);
    await new Promise(resolve => setTimeout(resolve, 100));
    process.off("uncaughtException", onUncaught);
    assert.deepEqual(uncaught, [], "no callback error escaped");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
