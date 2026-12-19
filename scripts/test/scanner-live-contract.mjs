// Installed live qualification for Scanner. Invoked by `scripts/just/test-scanner-live.sh <instance> <uid>`.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm, chmod } from "node:fs/promises";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { semanticResult } from "./appmage-live-lib.mjs";

const exec = promisify(execFile);
const uid = process.argv[2];
assert.match(uid || "", /^\d+$/);
const captureFixture = process.argv[3] === "--scan-fixture";
if (process.argv.length > 4 || process.argv[3] && !captureFixture) throw new Error("Only --scan-fixture is supported; authorize an owned physical fixture before using it");
const instance = `scanner-test-${crypto.randomUUID()}`;
const directory = await mkdtemp("/tmp/appmage-scanner-test-");
await chmod(directory, 0o777);
let target;
const outcomes = [];

async function cli(args, { allowFailure = false } = {}) {
  try {
    const { stdout } = await exec("os-cfg", [...args, "--uid", uid], { timeout: 30000, maxBuffer: 1024 * 1024 });
    return JSON.parse(stdout);
  } catch (cause) {
    let parsed;
    try { parsed = JSON.parse(cause.stdout); } catch {}
    if (allowFailure && parsed) return parsed;
    const step = parsed?.results?.find(item => item.ok === false);
    const error = new Error(step?.error || cause.stderr || "os-cfg operation failed");
    error.code = step?.code || parsed?.code;
    throw error;
  }
}

const rpc = (method, params = {}) => cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);

async function diagnostic(code) {
  const file = `${directory}/fixture.js`;
  await writeFile(file, code);
  const result = await cli(["ui", "eval", file, "--surface", target.controllerInstanceId]);
  if (!result?.results) return result;
  assert.equal(result.ok, true);
  assert.equal(result.generation, target.generation);
  assert.equal(result.results?.[0]?.ok, true);
  return result.results[0].value;
}

async function command(id, value = {}) {
  const response = await cli(["ui", "semantic", JSON.stringify(target), "command", id, "--value", JSON.stringify(value)]);
  const result = semanticResult(response, target, id);
  outcomes.push({ id, verified: result.verification });
  return result.data;
}

const state = async () => (await command("app.state.read", { id: "scanner.state" })).value;

// Preflight isolation check
const preflightWindows = (await rpc("DesktopWindowRpc.listWindows")).filter(item => item.appId === "org.appmage.Scanner");
assert.equal(preflightWindows.length, 0, "PREFLIGHT_DIRTY: unexpected existing Scanner window");
const preflightSurfaces = (await cli(["ui", "surfaces"])).filter(item => item.appId === "org.appmage.Scanner");
assert.equal(preflightSurfaces.length, 0, "PREFLIGHT_DIRTY: unexpected existing Scanner surface");

try {
  await rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Scanner", startupIntent: "new", windowInstanceId: instance });
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const matches = (await cli(["ui", "surfaces"])).filter(item => item.appId === "org.appmage.Scanner" && item.windowInstanceId === instance);
    assert.ok(matches.length <= 1, "AMBIGUOUS_TARGET: fixture scanner");
    if (matches[0]?.readinessPhase === "ready") {
      target = Object.fromEntries(["appId", "surface", "windowInstanceId", "controllerInstanceId", "generation"].map(key => [key, matches[0][key]]));
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(target, "Scanner controller must be ready");

  // Initial state assertion
  const initialState = await state();
  assert.equal(typeof initialState.scannerCount, "number");
  assert.equal(initialState.resolution, 300);
  assert.equal(initialState.mode, "Color");
  assert.equal(initialState.isScanning, false);

  // 1. Semantic command: scanner.refresh
  const refreshRes = await command("scanner.refresh");
  assert.equal(refreshRes.refreshed, true);
  assert.equal(typeof refreshRes.scannerCount, "number");
  outcomes.push({ id: "discover-scanners", count: refreshRes.scannerCount });

  // Human click parity: clicking the title bar's Refresh (TASK-725) triggers refresh cleanly
  const refreshClicked = await diagnostic(`
    const btn = document.querySelector('button[data-command="scanner.refresh"]');
    if (!btn) return false;
    btn.click();
    return true;
  `);
  assert.equal(refreshClicked, true, "Human refresh button exists and is clickable");

  // 2. Semantic command: scanner.settings.set
  const settingsRes1 = await command("scanner.settings.set", { resolution: 150, mode: "Gray" });
  assert.equal(settingsRes1.resolution, 150);
  assert.equal(settingsRes1.mode, "Gray");
  assert.equal((await state()).resolution, 150);
  assert.equal((await state()).mode, "Gray");

  const settingsRes2 = await command("scanner.settings.set", { resolution: 300, mode: "Color" });
  assert.equal(settingsRes2.resolution, 300);
  assert.equal(settingsRes2.mode, "Color");
  assert.equal((await state()).resolution, 300);
  assert.equal((await state()).mode, "Color");
  outcomes.push({ id: "configure-settings", passed: true });

  // 3. Semantic command: scanner.device.select
  const currentDevices = (await command("app.state.read", { id: "scanner.devices" })).value;
  if (currentDevices.length > 0) {
    const selected = await command("scanner.device.select", { device: currentDevices[0].device });
    assert.equal(selected.selectedDevice, currentDevices[0].device);
    assert.equal((await state()).selectedDevice, currentDevices[0].device);
    outcomes.push({ id: "select-device", device: currentDevices[0].device });
  } else {
    outcomes.push({ id: "select-device", hardwareStatus: "no-physical-scanners-discovered" });
  }

  // 4. Semantic command: scanner.document.scan
  if (currentDevices.length > 0 && captureFixture) {
    const scanOutcome = await command("scanner.document.scan", {
      device: currentDevices[0].device,
      resolution: 150,
      mode: "Gray"
    });
    assert.equal(scanOutcome.success, true);
    assert.equal(scanOutcome.verified, true);
    outcomes.push({ id: "scan-document", path: scanOutcome.path });
  } else if (!currentDevices.length) {
    // Per Requirement 36: Missing scanner hardware is an explicit blocker, not a passing scan test.
    // Negative verification: scanner.document.scan correctly rejects when no scanner is present.
    await assert.rejects(
      cli(["ui", "semantic", JSON.stringify(target), "command", "scanner.document.scan", "--value", JSON.stringify({})]),
      error => error.code === "NO_SCANNER_AVAILABLE" || /NO_SCANNER_AVAILABLE|no scanner device/i.test(error.message || "") || /NO_SCANNER_AVAILABLE/i.test(error.stderr || "")
    );
    outcomes.push({
      id: "scan-document",
      blocked: "Missing scanner hardware on target instance; scan-document correctly rejected with NO_SCANNER_AVAILABLE (Requirement 36)"
    });
  } else {
    outcomes.push({id:"scan-document",blocked:"Physical capture requires --scan-fixture with an authorized owned document fixture"});
  }

  // Negative gates: schema bounds and stale target rejections
  await assert.rejects(
    cli(["ui", "semantic", JSON.stringify(target), "command", "scanner.settings.set", "--value", JSON.stringify({ resolution: 20 })]),
    error => error.code === "INVALID_COMMAND_INPUT" || /INVALID_COMMAND_INPUT/i.test(error.message || "") || /INVALID_COMMAND_INPUT/i.test(error.stderr || "")
  );

  await assert.rejects(
    cli(["ui", "semantic", JSON.stringify(target), "command", "scanner.settings.set", "--value", JSON.stringify({ mode: "NonexistentMode" })]),
    error => error.code === "INVALID_COMMAND_INPUT" || /INVALID_COMMAND_INPUT/i.test(error.message || "") || /INVALID_COMMAND_INPUT/i.test(error.stderr || "")
  );

  await assert.rejects(
    cli(["ui", "semantic", JSON.stringify(target), "command", "scanner.refresh", "--value", JSON.stringify({ unexpectedProp: true })]),
    error => error.code === "INVALID_COMMAND_INPUT" || /INVALID_COMMAND_INPUT/i.test(error.message || "") || /INVALID_COMMAND_INPUT/i.test(error.stderr || "")
  );

  await assert.rejects(
    cli(["ui", "semantic", JSON.stringify({ ...target, generation: target.generation + 999 }), "command", "scanner.refresh", "--value", JSON.stringify({})]),
    error => error.code === "STALE_TARGET" || /generation changed/i.test(error.message || "") || /generation changed/i.test(error.stderr || "") || /STALE_TARGET/i.test(error.message || "")
  );

} finally {
  // Owned cleanup: close native window and poll until removed
  const windows = (await rpc("DesktopWindowRpc.listWindows")).filter(item => item.appId === "org.appmage.Scanner" && item.windowInstanceId === instance);
  assert.ok(windows.length <= 1);
  if (windows[0]) {
    await rpc("DesktopWindowRpc.performAction", { id: windows[0].id, action: "close" });
  }

  // Poll until both native window and UI surface are gone
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const wRemain = (await rpc("DesktopWindowRpc.listWindows")).filter(item => item.appId === "org.appmage.Scanner" && item.windowInstanceId === instance);
    const sRemain = target ? (await cli(["ui", "surfaces"])).filter(item => item.controllerInstanceId === target.controllerInstanceId) : [];
    if (wRemain.length === 0 && sRemain.length === 0) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }

  const finalWindows = (await rpc("DesktopWindowRpc.listWindows")).filter(item => item.appId === "org.appmage.Scanner" && item.windowInstanceId === instance);
  assert.equal(finalWindows.length, 0, "Owned Scanner native window must be closed");

  if (target) {
    const finalSurfaces = (await cli(["ui", "surfaces"])).filter(item => item.controllerInstanceId === target.controllerInstanceId);
    assert.equal(finalSurfaces.length, 0, "Owned Scanner surface must be removed");
  }

  await rm(directory, { recursive: true, force: true });
}

const hasBlockers = outcomes.some(item => Boolean(item.blocked));
process.stdout.write(JSON.stringify({
  ok: true,
  target,
  outcomes,
  qualification: hasBlockers ? null : {
    cleanup: true,
    exactTarget: true,
    gates: ["semantic", "human-binding", "verification", "negative", "lifecycle", "cleanup"],
    jobs: [
      "discover-scanners",
      "select-device",
      "configure-settings",
      "scan-document"
    ]
  },
  scope: "isolated semantic scanner discovery, resolution and mode configuration, device selection, negative input rejection, human button click parity, and owned window cleanup"
}) + "\n");
