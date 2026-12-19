// Installed live qualification for Camera. Invoked by `scripts/just/test-camera-live.sh <instance> <uid> [capture]`, never inline JS.
//
//   * Owns one fresh Camera window (unique windowInstanceId) locked to an exact controllerInstanceId + generation. Opening the Camera
//     window starts the device preview by design; nothing is recorded or stored in the default mode.
//   * Default mode is non-capturing: state, device discovery (semantic AND human refresh click), the device picker, strict input
//     rejection, and control presence. If the instance has no usable camera the preview never becomes ready and the run says so:
//     the capture phases are reported as blocked, never as passed.
//   * `capture` is opt-in because it takes one photo and records one short clip from the user's camera. Both go to an owned directory
//     under ~/.cache that is removed afterwards; the digest on disk is read back by the command's verifier, and again here.
//   * Capture mode clicks the real shutter and record buttons, verifies and decodes their default saved files,
//     and deletes only the exact newly created captures. Browser-download copies are an ancillary affordance, not the save verifier.
//   * Passing evidence is written only after every cleanup step succeeded.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { semanticResult } from "./appmage-live-lib.mjs";

const exec = promisify(execFile);
const CAMERA_ID = "org.appmage.Camera";
// TASK-725: the camera picker is the title bar's camera menu; its rows are the cameras (camera.select-device) and Refresh cameras.
export const CONTROLS = Object.freeze({ picker: '[data-tb-item="camera.device"] > button', photo: "[data-photo]", record: "[data-record]" });
const MENU_ROWS = '.oas-tb-row[data-command="camera.select-device"]';
const REFRESH_ROW = '.oas-tb-row[data-command="camera.list-devices"]';
const menuDeviceIds = `return [...document.querySelectorAll(${JSON.stringify(MENU_ROWS)})].map(row => JSON.parse(row.dataset.commandInput).deviceId);`;
const menuCheckedId = `const row = document.querySelector(${JSON.stringify(`${MENU_ROWS}[aria-checked="true"]`)}); return row ? JSON.parse(row.dataset.commandInput).deviceId : null;`;

async function main() {
  const uid = process.argv[2];
  const capture = process.argv[3] === "capture";
  assert.match(uid || "", /^\d+$/u, "Explicit session UID required");
  assert.ok(["undefined", "capture"].includes(String(process.argv[3])), "The only optional argument is 'capture'");
  const scratch = await mkdtemp(path.join(os.tmpdir(), "appmage-camera-live-"));
  const outcomes = [];
  const opened = [];
  const stored = [];   // capture artifacts to delete
  const generatedFiles = []; // exact newly-created default destinations, never existing user files
  let failed = null;

  async function verifyMedia(filePath, kind) {
    const { stdout: account } = await exec("getent", ["passwd", uid], { timeout: 5000 });
    const home = account.trim().split(":")[5];
    assert.ok(home?.startsWith("/"), "capture account must have an absolute home");
    const absolute = filePath.startsWith("~/") ? path.join(home, filePath.slice(2)) : filePath;
    const { stdout } = await exec("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", absolute], { timeout: 15000, maxBuffer: 1024 * 1024 });
    const media = JSON.parse(stdout);
    const video = media.streams.find(stream => stream.codec_type === "video");
    assert.ok(video?.width > 0 && video?.height > 0, `${kind} has a decodable video/image stream`);
    if (kind === "photo") assert.equal(video.codec_name, "mjpeg", "photo is an actual JPEG");
    else assert.match(media.format.format_name, /webm/u, "clip is an actual WebM");
    await exec("ffmpeg", ["-v", "error", "-xerror", "-i", absolute, "-f", "null", "-"], { timeout: 20000, maxBuffer: 1024 * 1024 });
    outcomes.push({ id: `${kind}-independent-decode`, codec: video.codec_name, width: video.width, height: video.height });
  }

  async function cli(args, { allowFailure = false } = {}) {
    try {
      const { stdout } = await exec("os-cfg", [...args, "--uid", uid], { timeout: 90000, maxBuffer: 4 * 1024 * 1024 });
      return JSON.parse(stdout);
    } catch (cause) {
      let parsed;
      try { parsed = JSON.parse(cause.stdout); } catch { /* not JSON */ }
      if (allowFailure && parsed) return parsed;
      const step = parsed?.results?.find(item => item.ok === false);
      const error = new Error(step?.error || cause.stderr || "os-cfg operation failed");
      error.code = step?.code || parsed?.code;
      throw error;
    }
  }
  const rpc = (method, params = {}) => cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function until(check, { timeout = 5000, interval = 150, message = "condition" } = {}) {
    const deadline = Date.now() + timeout;
    for (;;) {
      const value = await check();
      if (value) return value;
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${message}`);
      await sleep(interval);
    }
  }
  const surfaces = () => cli(["ui", "surfaces"]);
  const listWindows = () => rpc("DesktopWindowRpc.listWindows");
  const rejects = async (promise, pattern, label) => {
    try { await promise; } catch (error) { const seen = `${error.code} ${error.message}`; if (!pattern.test(seen)) assert.fail(`${label}: rejected with a different error: ${seen.slice(0, 300)}`); return; }
    assert.fail(`${label}: should have been rejected`);
  };

  async function openCamera() {
    const instance = `camera-test-${crypto.randomUUID()}`;
    opened.push(instance);
    await rpc("DesktopAppRegistryRpc.launchApp", { id: CAMERA_ID, startupIntent: "new", windowInstanceId: instance });
    let target;
    const readyBy = Date.now() + 25000;
    while (Date.now() < readyBy && !target) {
      const matches = (await surfaces()).filter(item => item.appId === CAMERA_ID && item.windowInstanceId === instance);
      assert.ok(matches.length <= 1, "AMBIGUOUS_TARGET: owned Camera window");
      if (matches[0]?.readinessPhase === "ready") target = Object.fromEntries(["appId", "surface", "windowInstanceId", "controllerInstanceId", "generation"].map(key => [key, matches[0][key]]));
      else await sleep(100);
    }
    assert.ok(target, "Owned Camera window must become operationally ready");
    outcomes.push({id:"exact-live-target",target});
    const session = {
      instance, target,
      async command(id, value = {}) {
        const response = await cli(["ui", "semantic", JSON.stringify(target), "command", id, "--value", JSON.stringify(value)]);
        const result = semanticResult(response, target, id);
        outcomes.push({ id, verified: result.verification });
        return result;
      },
      async read(id = "camera.state") { return (await session.command("app.state.read", { id })).data.value; },
      async diagnostic(name, code) {
        const file = path.join(scratch, `${name}.js`);
        await writeFile(file, code);
        const result = await cli(["ui", "eval", file, "--surface", target.controllerInstanceId]);
        if (!result?.results) return result;
        assert.equal(result.generation, target.generation, "STALE_TARGET: generation changed");
        assert.equal(result.results[0]?.ok, true, `diagnostic ${name} failed`);
        return result.results[0].value;
      },
      async batch(name, steps) {
        const file = path.join(scratch, `${name}.json`);
        await writeFile(file, JSON.stringify({ steps }));
        const result = await cli(["ui", "batch", file, "--surface", target.controllerInstanceId], { allowFailure: true });
        assert.equal(result.ok, true, `batch ${name} failed: ${JSON.stringify(result.results?.filter(step => !step.ok))}`);
        assert.equal(result.generation ?? target.generation, target.generation, `STALE_TARGET: batch ${name} ran against another generation`);
        outcomes.push({ id: `human:${name}`, steps: result.results.length });
        return result.results.map(step => step.value);
      },
      gone: () => until(async () => {
        const controller = (await surfaces()).some(item => item.controllerInstanceId === target.controllerInstanceId);
        const window = (await listWindows()).some(item => item.appId === CAMERA_ID && item.windowInstanceId === instance);
        return !controller && !window;
      }, { timeout: 10000, message: "Camera window and controller to disappear" })
    };
    return session;
  }

  try {
    const camera = await openCamera();
    const inspected = await camera.batch("inspect", Object.values(CONTROLS).map(selector => ({ action: "inspect", selector })));
    for (const [index, state] of inspected.entries()) assert.ok(state && state.visible !== false, `Camera control missing or hidden: ${Object.values(CONTROLS)[index]}`);
    const counts = await camera.diagnostic("counts", `return ${JSON.stringify(Object.values(CONTROLS))}.map(selector => document.querySelectorAll(selector).length);`);
    assert.deepEqual(counts, [1, 1, 1], "each Camera control selector must match exactly one element");

    const initial = await camera.read();
    assert.equal(typeof initial.ready, "boolean");
    assert.equal(initial.recording.active, false, "a fresh window is not recording");
    assert.ok(initial.devices.length <= 16);

    // discovery: semantic command verified against a fresh enumeration, then the human refresh click reaches the same executor
    const listed = await camera.command("camera.list-devices");
    assert.deepEqual((await camera.read()).devices.map(device => device.id), listed.data.deviceIds, "state reflects discovery");
    await camera.batch("picker-open", [{ action: "click", selector: CONTROLS.picker }, { action: "wait", selector: REFRESH_ROW, state: "visible" }]);
    const refreshedBefore = await camera.diagnostic("options-before", menuDeviceIds);
    await camera.batch("refresh-click", [{ action: "click", selector: REFRESH_ROW }]);
    await camera.batch("picker-reopen", [{ action: "click", selector: CONTROLS.picker }, { action: "wait", selector: REFRESH_ROW, state: "visible" }]);
    const refreshedAfter = await camera.diagnostic("options-after", menuDeviceIds);
    await camera.batch("picker-close", [{ action: "click", selector: CONTROLS.picker }]);
    assert.deepEqual(refreshedAfter, listed.data.deviceIds, "the camera menu shows exactly the discovered devices");
    assert.ok(refreshedBefore.length === refreshedAfter.length, "the human refresh keeps the device list stable");

    // strict rejection, no side effects. Without a ready preview the capture commands are not actionable at all (and that is itself
    // checked); input validation is then proven by the host tests only, and the run says so instead of claiming it.
    const inputRejection = initial.ready ? /INVALID_COMMAND_INPUT/u : /INVALID_COMMAND_INPUT|CONTROL_NOT_ACTIONABLE/u;
    await rejects(camera.command("camera.take-photo", { filePath: "~/Pictures/not-an-image.txt" }), initial.ready ? /INVALID_EXTENSION/u : /INVALID_EXTENSION|CONTROL_NOT_ACTIONABLE/u, "bad photo extension");
    await rejects(camera.command("camera.record-video", { durationMs: 5 }), inputRejection, "too-short clip");
    await rejects(camera.command("camera.record-video", { durationMs: 20001 }), inputRejection, "too-long clip");
    await rejects(camera.command("camera.select-device", { deviceId: "definitely-not-a-camera" }), /CAMERA_DEVICE_NOT_FOUND/u, "stale device");
    await rejects(camera.command("camera.take-photo", { unknown: true }), inputRejection, "unknown property");
    if (!initial.ready) outcomes.push({ id: "capture-input-validation", blocked: "no usable camera: capture commands are not actionable, so their input validation is covered by host tests only" });
    assert.equal((await camera.read()).lastCapture, null, "rejections stored nothing");

    if (listed.data.deviceIds.length > 0 && initial.ready) {
      const first = listed.data.deviceIds[0];
      const selected = await camera.command("camera.select-device", { deviceId: first });
      assert.equal(selected.data.deviceId, first);
      assert.equal((await camera.read()).selectedDeviceId, first);
      await camera.batch("picker-open-selected", [{ action: "click", selector: CONTROLS.picker }, { action: "wait", selector: REFRESH_ROW, state: "visible" }]);
      const pickerValue = await camera.diagnostic("picker", menuCheckedId);
      await camera.batch("picker-close-selected", [{ action: "click", selector: CONTROLS.picker }]);
      assert.equal(pickerValue, first, "the camera menu marks the selected camera");
    } else outcomes.push({ id: "select-device", blocked: "no usable camera on this instance: the preview never became ready" });

    // capture: opt-in, owned directory, digest read back independently
    if (!capture) outcomes.push({ id: "capture", skipped: "opt-in: pass 'capture' to take one photo and record one short clip from the camera" });
    else if (!(await camera.read()).ready) outcomes.push({ id: "capture", blocked: "no usable camera: nothing was captured, this is not a pass" });
    else {
      const folder = `~/.cache/appmage-camera-live-${crypto.randomUUID()}`;
      stored.push(folder);
      const photoPath = `${folder}/live.jpg`;
      const photo = await camera.command("camera.take-photo", { filePath: photoPath });
      assert.equal(photo.data.filePath, photoPath);
      assert.ok(photo.data.bytes > 0 && photo.data.width > 0, "the photo has content");
      const photoDigest = await rpc("FileManagerRpc.getFileDigest", { filePath: photoPath });
      assert.equal(photoDigest.sha256, photo.data.sha256, "the stored photo matches the reported digest");
      await verifyMedia(photoPath, "photo");
      const videoPath = `${folder}/live.webm`;
      const clip = await camera.command("camera.record-video", { durationMs: 1500, filePath: videoPath });
      assert.ok(clip.data.bytes > 0, "the clip has content");
      const videoDigest = await rpc("FileManagerRpc.getFileDigest", { filePath: videoPath });
      assert.equal(videoDigest.sha256, clip.data.sha256, "the stored clip matches the reported digest");
      await verifyMedia(videoPath, "video");
      const after = await camera.read();
      assert.equal(after.recording.active, false, "recording ended");
      assert.equal(after.lastCapture.kind, "video");
      outcomes.push({ id: "capture", photoBytes: photo.data.bytes, clipBytes: clip.data.bytes });

      // TASK-721: the shutter shows in photo mode and the record button in video mode; the self-timer would delay the click.
      // The person's own settings are put back after the human-control checks.
      const personSettings = (await camera.read()).settings;
      await camera.command("camera.settings.set", { mode: "photo", timerSeconds: 0 });
      const previousPhoto = (await camera.read()).lastCapture;
      await camera.batch("photo-click", [{ action: "click", selector: CONTROLS.photo }]);
      await until(async () => {
        const state = await camera.read();
        return state.lastCapture?.kind === "photo" && state.lastCapture.filePath !== previousPhoto.filePath;
      }, { timeout: 10000, message: "human shutter to persist its photo" });
      const humanPhoto = (await camera.read()).lastCapture;
      generatedFiles.push(humanPhoto.filePath);
      assert.equal((await rpc("FileManagerRpc.getFileDigest", { filePath: humanPhoto.filePath })).sha256, humanPhoto.sha256);
      await verifyMedia(humanPhoto.filePath, "photo");
      outcomes.push({ id: "human-photo-persisted", bytes: humanPhoto.bytes });

      await camera.batch("video-mode-click", [{ action: "click", selector: "[data-mode-video]" }]);
      await camera.batch("record-start-click", [{ action: "click", selector: CONTROLS.record }]);
      await until(async () => (await camera.read()).recording.active, { timeout: 10000, message: "human record button to start recording" });
      assert.equal((await camera.read()).recording.active, true);
      await sleep(1200);
      await camera.batch("record-stop-click", [{ action: "click", selector: CONTROLS.record }]);
      await until(async () => {
        const state = await camera.read();
        return !state.recording.active && state.lastCapture?.kind === "video";
      }, { timeout: 10000, message: "human record button to stop and persist recording" });
      const stopped = { data: (await camera.read()).lastCapture };
      assert.match(stopped.data.filePath, /^~\/Videos\/Video-[a-zA-Z0-9.-]+\.webm$/u, "toggle returns the generated no-overwrite destination");
      generatedFiles.push(stopped.data.filePath);
      const toggleDigest = await rpc("FileManagerRpc.getFileDigest", { filePath: stopped.data.filePath });
      assert.equal(toggleDigest.sha256, stopped.data.sha256);
      await verifyMedia(stopped.data.filePath, "video");
      assert.equal((await camera.read()).recording.active, false);
      outcomes.push({ id: "recording-toggle-start-stop-persisted", bytes: stopped.data.bytes });
      await camera.command("camera.settings.set", { mode: personSettings.mode, timerSeconds: personSettings.timerSeconds });
    }

    // closing: the window and controller disappear and the camera is released (no further surfaces)
    const closing = (await listWindows()).find(item => item.appId === CAMERA_ID && item.windowInstanceId === camera.instance);
    assert.ok(closing, "the owned Camera window is listed");
    await rpc("DesktopWindowRpc.performAction", { id: closing.id, action: "close" });
    await camera.gone();
    outcomes.push({ id: "close-released-window-and-controller" });
  } catch (failure) {
    failed = failure;
    outcomes.push({ id: "failure", message: failure.message, code: failure.code });
  } finally {
    const problems = [];
    const attempt = async (label, step) => { try { await step(); } catch (error) { problems.push(`${label}: ${error.message}`); } };
    await attempt("close leftover Camera windows", async () => {
      for (const item of (await listWindows()).filter(window => window.appId === CAMERA_ID && opened.includes(window.windowInstanceId))) await rpc("DesktopWindowRpc.performAction", { id: item.id, action: "close" });
      await until(async () => !(await listWindows()).some(item => item.appId === CAMERA_ID && opened.includes(item.windowInstanceId)), { timeout: 10000, message: "owned Camera windows to disappear" });
      await until(async () => !(await surfaces()).some(item => item.appId === CAMERA_ID && opened.includes(item.windowInstanceId)), { timeout: 10000, message: "owned Camera controllers to disconnect" });
    });
    for (const folder of stored) {
      await attempt(`remove ${folder}`, async () => {
        await rpc("FileManagerRpc.deletePaths", { paths: [folder], recursive: true });
        await rejects(rpc("FileManagerRpc.getFileDigest", { filePath: `${folder}/live.jpg` }), /./u, "stored photo is gone");
      });
    }
    for (const filePath of generatedFiles) {
      await attempt(`remove generated recording ${filePath}`, async () => {
        await rpc("FileManagerRpc.deletePaths", { paths: [filePath], recursive: false });
        const { stdout: account } = await exec("getent", ["passwd", uid], { timeout: 5000 });
        const home = account.trim().split(":")[5];
        const { stat } = await import("node:fs/promises");
        await assert.rejects(stat(path.join(home, filePath.slice(2))), error => error.code === "ENOENT", "generated recording removed");
      });
    }
    await attempt("remove scratch directory", () => rm(scratch, { recursive: true, force: true }));
    if (problems.length > 0) {
      process.exitCode = 1;
      process.stderr.write(`${JSON.stringify({ passed: false, cleanupProblems: problems, failure: failed?.message ?? null, ownedPaths: stored })}\n`);
    } else if (failed) {
      process.exitCode = 1;
      process.stderr.write(`${JSON.stringify({ passed: false, failure: failed.message, code: failed.code, cleanedUp: true })}\n`);
    } else {
      const covered = capture && !outcomes.some(item => item.blocked || item.skipped);
      process.stdout.write(`${JSON.stringify({ passed: true, mode: capture ? "capture" : "no-capture", outcomes,
        qualification: covered ? { cleanup: true, exactTarget: true,
          gates: ["semantic", "human-binding", "verification", "negative", "lifecycle", "cleanup"],
          jobs: ["discover-camera-devices", "select-camera-preview", "save-photo", "record-clip", "toggle-recording"] } : null })}\n`);
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
