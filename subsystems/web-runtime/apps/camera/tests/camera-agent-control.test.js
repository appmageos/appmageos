import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { OsCameraApp } from "../src/client/components/OsCameraApp.js";
import { CameraModel, MAX_RECORDING_BYTES, RESOLUTIONS, TIMER_CHOICES, describeCameraError, isCameraInput } from "../src/client/CameraModel.js";
import { CameraCloser } from "../src/client/CameraCloser.js";
import { cameraComponent } from "./helpers/camera-component-fixture.js";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";
import { agentSourceSync } from "../../../../../scripts/lib/agent-catalogue-sources.mjs";

const PHOTO = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]), Buffer.from("synthetic-camera-photo-content")]);
const WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01]), Buffer.from("synthetic-camera-webm-content")]);
const sha = bytes => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const code = expected => error => error.code === expected;
const tick = (ms = 5) => new Promise(resolve => setTimeout(resolve, ms));

class MockMediaRecorder {
  static chunk = WEBM;
  constructor(stream) { this.stream = stream; this.state = "inactive"; }
  start() {
    this.state = "recording";
    queueMicrotask(() => { this.onstart?.(); this.ondataavailable?.({ data: new Blob([MockMediaRecorder.chunk]) }); });
  }
  stop() { this.state = "inactive"; queueMicrotask(() => this.onstop?.()); }
}

function fakeTrack(id = "cam-1") {
  const listeners = new Map();
  return { readyState: "live", label: `Camera ${id}`, stopped: false, listeners,
    getSettings: () => ({ deviceId: id }), applyConstraints: async () => {},
    addEventListener: (type, fn) => listeners.set(type, fn), stop() { this.stopped = true; this.readyState = "ended"; } };
}

/** Everything the domain needs from a browser, switchable per test. */
function build({ devices = ["cam-1", "cam-2"], openFails = false, metadataError = null, gate = null, persist = true, photo = PHOTO, ready = true, digestMismatch = false, freeBytes = Infinity } = {}) {
  const files = new Map();
  const uploads = new Map();   // the chunked-upload service (FileManagerRpc.*Upload), in memory, with its ordering and no-replace rules
  const state = { streams: [], status: [], captured: [], recordingUi: [], rpcCalls: [], writes: [], uploads: [], appends: [], aborted: [], uploadMap: uploads };
  const noSpace = () => Object.assign(new Error("There is not enough free disk space to save the file"), { code: "NO_SPACE" });
  const video = { srcObject: null, videoWidth: 1280, videoHeight: 720 };
  const host = {
    video,
    t: text => text,
    status: message => state.status.push(message),
    captured: item => state.captured.push(item),
    recordingUi: active => state.recordingUi.push(active),
    deviceOptions: () => {},
    createCanvas: () => ({ width: 0, height: 0, getContext: () => ({ drawImage() {} }), toBlob: callback => callback(new Blob([photo], { type: "image/jpeg" })) }),
    MediaRecorder: MockMediaRecorder,
    mediaDevices: () => ({
      enumerateDevices: async () => [...devices.map(deviceId => ({ kind: "videoinput", deviceId, label: `Label ${deviceId}` })), { kind: "audioinput", deviceId: "mic-1", label: "mic" }],
      getUserMedia: async constraints => {
        if (gate) await gate(constraints);
        if (openFails) throw Object.assign(new Error("permission denied"), { name: "NotAllowedError" });
        const id = constraints.video?.deviceId?.exact || devices[0];
        const track = fakeTrack(id);
        const stream = { getVideoTracks: () => [track], getTracks: () => [track], track };
        state.streams.push(stream);
        return stream;
      }
    }),
    rpc: async (method, params) => {
      state.rpcCalls.push(method);
      if (method === "FileManagerRpc.writeFileVerified") {
        state.writes.push(params);
        if (params.createOnly && files.has(params.filePath)) throw Object.assign(new Error("The destination already exists"), { code: "FILE_EXISTS" });
        const bytes = Buffer.from(params.contentBase64, "base64");
        if (persist) files.set(params.filePath, { bytes, sha256: params.expectedSha256 });
        return { success: persist, sha256: persist ? params.expectedSha256 : sha(Buffer.from("x")), bytes: bytes.length };
      }
      if (method === "FileManagerRpc.beginUpload") {
        state.uploads.push(params);
        if (state.freeBytes < 64) throw noSpace();
        const uploadId = `00000000-0000-4000-8000-${String(state.uploads.length).padStart(12, "0")}`;
        uploads.set(uploadId, { filePath: params.filePath, createOnly: params.createOnly, pieces: [], next: 0 });
        return { uploadId, maxBytes: params.maxBytes, chunkMaxBytes: 4 * 1024 * 1024 };
      }
      if (method === "FileManagerRpc.appendUpload") {
        const upload = uploads.get(params.uploadId);
        if (!upload) throw Object.assign(new Error("There is no such upload in progress"), { code: "UPLOAD_NOT_FOUND" });
        if (params.index !== upload.next) throw Object.assign(new Error("Upload pieces must arrive in order"), { code: "OUT_OF_ORDER" });
        const bytes = Buffer.from(params.contentBase64, "base64");
        if (sha(bytes) !== params.chunkSha256) throw Object.assign(new Error("Piece digest does not match"), { code: "DIGEST_MISMATCH" });
        state.freeBytes -= bytes.length;
        if (state.freeBytes < 64) { uploads.delete(params.uploadId); throw noSpace(); }
        state.appends.push({ index: params.index, bytes: bytes.length });
        upload.pieces.push(bytes);
        upload.next += 1;
        return { index: params.index, bytes: upload.pieces.reduce((sum, piece) => sum + piece.length, 0) };
      }
      if (method === "FileManagerRpc.finishUpload") {
        const upload = uploads.get(params.uploadId);
        if (!upload) throw Object.assign(new Error("There is no such upload in progress"), { code: "UPLOAD_NOT_FOUND" });
        const target = params.filePath ?? upload.filePath;
        if (upload.createOnly && files.has(target)) throw Object.assign(new Error("The destination already exists"), { code: "FILE_EXISTS" });
        const bytes = Buffer.concat(upload.pieces);
        if (params.expectedBytes != null && params.expectedBytes !== bytes.length) throw Object.assign(new Error("size"), { code: "SIZE_MISMATCH" });
        uploads.delete(params.uploadId);
        if (persist) files.set(target, { bytes, sha256: sha(bytes) });
        return { success: persist, filePath: `/home/user/${target.slice(2)}`, sha256: persist ? sha(bytes) : sha(Buffer.from("x")), bytes: bytes.length, atomic: true };
      }
      if (method === "FileManagerRpc.abortUpload") {
        state.aborted.push(params.uploadId);
        return { aborted: uploads.delete(params.uploadId) };
      }
      if (method === "FileManagerRpc.getFileMetadata") {
        if (metadataError) throw metadataError;
        if (!files.has(params.filePath)) throw new Error(`File not found: ${params.filePath}`);
        return { size: files.get(params.filePath).bytes.length, isDirectory: false };
      }
      if (method === "FileManagerRpc.getUserDirectories") return state.userDirs;
      if (method === "FileManagerRpc.getFileDigest") {
        const entry = files.get(params.filePath);
        if (!entry) throw Object.assign(new Error("File not found"), { code: "FILE_NOT_FOUND" });
        return { sha256: digestMismatch ? sha(Buffer.from("other")) : entry.sha256, size: entry.bytes.length };
      }
      throw new Error(`unexpected RPC ${method}`);
    }
  };
  state.freeBytes = freeBytes;
  state.userDirs = { home: "/home/user", pictures: "/home/user/Pictures", videos: "/home/user/Videos" };
  const domain = new CameraModel({ host });
  const app = cameraComponent(domain);
  const registry = app.applicationContract;
  return { app, domain, registry, host, files, state, video };
}
async function started(options) { const fixture = build(options); await fixture.domain.startCamera(); await fixture.domain.loadDevices(); return fixture; }
const realController = () => { const controller = Object.create(UiController.prototype); controller.commands = new Map(); controller.controls = new Map(); return controller; };

test("Selection waits for real frame data instead of declaring an attached track ready", async () => {
  const fixture = build();
  fixture.video.videoWidth = 0;
  fixture.video.videoHeight = 0;
  fixture.video.readyState = 0;
  let settled = false;
  const selected = fixture.domain.selectDevice("cam-1").then(result => { settled = true; return result; });
  await tick(10);
  assert.equal(settled, false);
  assert.equal(fixture.domain.cameraReady(), false);
  Object.assign(fixture.video, { videoWidth: 1280, videoHeight: 720, readyState: 2 });
  assert.equal((await selected).ready, true);
  assert.ok((await fixture.domain.capturePhotoBytes()).blob.size > 0);
});

test("Frame timeout releases the acquired stream and fails device selection", async () => {
  const fixture = build();
  fixture.host.previewTimeoutMs = 1;
  fixture.video.videoWidth = 0;
  fixture.video.readyState = 0;
  await assert.rejects(fixture.domain.selectDevice("cam-1"), code("CAMERA_UNAVAILABLE"));
  assert.equal(fixture.state.streams[0].track.stopped, true);
  assert.equal(fixture.video.srcObject, null);
  assert.equal(fixture.domain.cameraReady(), false);
});

test("contract describes the camera commands and state with strict bounded schemas", () => {
  const { registry } = build();
  const description = registry.describe();
  assert.deepEqual(description.commands.map(item => item.id).sort(), ["camera.capture.copy", "camera.capture.open", "camera.capture.show-in-files", "camera.capture.trash", "camera.list-devices", "camera.next-device", "camera.panel.set", "camera.record-video", "camera.recording.toggle", "camera.restart", "camera.select-device", "camera.settings.set", "camera.take-photo", "camera.timer.cancel"]);
  assert.deepEqual(description.states.map(item => item.id), ["camera.state"]);
  for (const item of [...description.commands, ...description.states]) { assert.equal(item.inputSchema.additionalProperties, false, item.id); assert.ok(item.description.length > 20, item.id); }
});

test("generated Camera schemas match the component's actual frozen schemas", () => {
  const {registry}=build();
  const generated=agentSourceSync("apps");
  const app=generated.apps.find(item=>item.id==="org.appmage.Camera");
  assert.equal(app.package.name,"camera");
  for(const kind of ["commands","states"]) for(const live of registry.describe()[kind]) {
    const baked=app[kind].find(item=>item.id===live.id);
    assert.equal(baked?.schemaCoverage,"source-derived",live.id);
    assert.deepEqual(baked.inputSchema,JSON.parse(JSON.stringify(live.inputSchema)),live.id);
  }
});

test("production registration on the real controller: one connection, duplicate rejected, disconnect and destroy release everything", () => {
  const { registry } = build();
  const controller = realController();
  const disconnect = registry.connectUi(controller);
  const ids = registry.describe().commands.map(item => item.id);
  for (const id of [...ids, "app.state.read", "app.events.read"]) assert.ok(controller.commands.has(id), id);
  assert.throws(() => registry.connectUi(controller), /Duplicate agent command id/u);
  assert.equal(controller.commands.size, ids.length + 2);
  disconnect();
  assert.equal(controller.commands.size, 0);
  registry.connectUi(controller);
  registry.destroy();
  assert.equal(controller.commands.size, 0);
});

test("the shared lifecycle registers component fields without an app-specific registry", () => {
  const source = fs.readFileSync(fileURLToPath(new URL("../src/client/components/OsCameraApp.js", import.meta.url)), "utf8");
  assert.ok(!source.includes("installAgentCameraCommands") && !source.includes("registerCommand("), "legacy per-window registration is gone");
  assert.ok(!source.includes("attachApplicationContract("), "shared lifecycle discovers component fields");
  assert.ok(source.includes("readCameraState = state(") && source.includes("takePhoto = command("));
  assert.ok(!/this\.applicationContract\s*=/u.test(source), "pre-assigning would make attachApplicationContract a no-op");
  assert.ok(!source.includes("FileManagerRpc.writeFileVerified"), "writes remain in the model; the component verifier independently reads the digest");
});

test("list-devices and select-device verify against discovery and a live track; stale ids are rejected", async () => {
  const { registry, domain, state } = await started();
  const listed = await registry.execute("camera.list-devices");
  assert.deepEqual(listed.result.deviceIds, ["cam-1", "cam-2"]);
  assert.equal(listed.verification.passed, true);
  const selected = await registry.execute("camera.select-device", { deviceId: "cam-2" });
  assert.equal(selected.verification.passed, true);
  assert.equal(domain.snapshot().selectedDeviceId, "cam-2");
  assert.equal(state.streams[0].track.stopped, true, "the previous stream is released");
  await assert.rejects(registry.execute("camera.select-device", { deviceId: "gone" }), code("CAMERA_DEVICE_NOT_FOUND"));
  await assert.rejects(registry.execute("camera.select-device", { deviceId: "" }), code("CAMERA_DEVICE_NOT_FOUND"));
  await assert.rejects(registry.execute("camera.select-device", { deviceId: "x".repeat(257) }), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(registry.execute("camera.select-device", {}), code("INVALID_COMMAND_INPUT"));
  assert.equal(domain.snapshot().selectedDeviceId, "cam-2", "a rejected selection leaves the preview alone");
});

test("a device that fails to open reports unavailable instead of success", async () => {
  const fixture = build({ openFails: true });
  const result = await fixture.domain.startCamera();
  assert.deepEqual(result, { ready: false, deviceId: null });
  assert.match(fixture.state.status.at(-1), /blocked.*Try again/u, "the error says what to do");
  assert.equal(fixture.domain.snapshot().error.code, "CAMERA_PERMISSION_DENIED");
  fixture.domain.devices = [{ deviceId: "cam-1" }];
  await assert.rejects(fixture.registry.execute("camera.select-device", { deviceId: "cam-1" }), code("CAMERA_UNAVAILABLE"));
  await assert.rejects(fixture.registry.execute("camera.take-photo"), code("CONTROL_NOT_ACTIONABLE"));
});

test("take-photo stores verified JPEG bytes at the explicit or default path and verifies the digest on disk", async () => {
  const { registry, files } = await started();
  const explicit = await registry.execute("camera.take-photo", { filePath: "~/Pictures/portrait.jpg" });
  assert.equal(explicit.result.filePath, "~/Pictures/portrait.jpg");
  assert.equal(explicit.result.sha256, sha(PHOTO));
  assert.equal(explicit.result.bytes, PHOTO.length);
  assert.equal(explicit.result.width, 1280);
  assert.equal(explicit.verification.passed, true);
  assert.equal(explicit.verification.evidence.fileSha256, sha(PHOTO));
  files.set("~/Pictures/portrait.jpg", { bytes: PHOTO, sha256: sha(Buffer.from("tampered")) });
  const implicit = await registry.execute("camera.take-photo");
  assert.match(implicit.result.filePath, /^~\/Pictures\/Camera\/Photo-.*\.jpg$/u);
  assert.equal(implicit.verification.passed, true);
});

test("verification is independent: a mismatched or missing on-disk file fails the command", async () => {
  const mismatch = await started({ digestMismatch: true });
  await assert.rejects(mismatch.registry.execute("camera.take-photo", { filePath: "~/Pictures/a.jpg" }), code("VERIFICATION_FAILED"));
  const unwritten = await started({ persist: false });
  await assert.rejects(unwritten.registry.execute("camera.take-photo", { filePath: "~/Pictures/a.jpg" }), code("PHOTO_SAVE_FAILED"));
  await assert.rejects(unwritten.registry.execute("camera.record-video", { durationMs: 100, filePath: "~/Videos/a.webm" }), code("VIDEO_SAVE_FAILED"));
});

test("invalid destinations and an unready preview are rejected before anything is captured or written", async () => {
  const { registry, state, domain } = await started();
  state.rpcCalls.length = 0;
  await assert.rejects(registry.execute("camera.take-photo", { filePath: "~/Pictures/file.txt" }), code("INVALID_EXTENSION"));
  await assert.rejects(registry.execute("camera.take-photo", { filePath: "~/Pictures/bad\0name.jpg" }), code("INVALID_FILE_PATH"));
  await assert.rejects(registry.execute("camera.take-photo", { filePath: `~/${"a".repeat(4100)}.jpg` }), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(registry.execute("camera.take-photo", { filePath: "~/x.jpg", extra: 1 }), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(registry.execute("camera.record-video", { filePath: "~/Videos/clip.mp4" }), code("INVALID_EXTENSION"));
  await assert.rejects(registry.execute("camera.record-video", { durationMs: 50 }), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(registry.execute("camera.record-video", { durationMs: 20001 }), code("INVALID_COMMAND_INPUT"));
  assert.deepEqual(state.rpcCalls, [], "no write was attempted");
  domain.stream.track.readyState = "ended";
  await assert.rejects(registry.execute("camera.take-photo"), code("CONTROL_NOT_ACTIONABLE"));
  await assert.rejects(domain.takePhoto(), code("CAMERA_NOT_READY"));
  await assert.rejects(domain.recordVideo({}), code("CAMERA_NOT_READY"));
});

test("record-video stores a bounded WebM, verifies the digest, and leaves the recorder idle", async () => {
  const { registry, domain, files } = await started();
  const outcome = await registry.execute("camera.record-video", { durationMs: 150, filePath: "~/Videos/clip.webm" });
  assert.equal(outcome.result.sha256, sha(WEBM));
  assert.equal(outcome.result.durationMs, 150);
  assert.equal(outcome.verification.passed, true);
  assert.equal(domain.snapshot().recording.active, false);
  files.delete("~/Videos/clip.webm");
  assert.equal((await registry.execute("camera.take-photo", { filePath: "~/Pictures/z.jpg" })).verification.passed, true);
});

test("toggle starts then stops and stores a recording; the human download is only requested for a human gesture", async () => {
  const { registry, domain, state } = await started();
  const started1 = await registry.execute("camera.recording.toggle");
  assert.equal(started1.result.recording, true);
  assert.equal(started1.verification.passed, true);
  assert.equal(domain.snapshot().recording.active, true);
  await assert.rejects(registry.execute("camera.record-video", {}), code("CONTROL_NOT_ACTIONABLE"));
  await tick();
  const stopped = await registry.execute("camera.recording.toggle");
  assert.equal(stopped.result.recording, false);
  assert.equal(stopped.verification.passed, true);
  assert.match(stopped.result.filePath, /^~\/Videos\/Camera\/Video-.*\.webm$/u);
  assert.deepEqual(state.captured, [], "agent calls never trigger a browser download");

  await registry.execute("camera.recording.toggle");
  await tick();
  domain.markHumanGesture();
  await registry.execute("camera.recording.toggle");
  assert.equal(state.captured.length, 1);
  assert.equal(state.captured[0].kind, "video");
  await registry.execute("camera.take-photo");
  assert.equal(state.captured.length, 1, "the gesture flag does not leak to later agent calls");
  domain.markHumanGesture();
  await registry.execute("camera.take-photo");
  assert.equal(state.captured.at(-1).kind, "photo");
});

test("a recording that cannot be stored is still offered to the human as a download and the command fails", async () => {
  const { domain, state } = await started({ persist: false });
  await domain.toggleRecording();
  await tick();
  domain.markHumanGesture();
  await assert.rejects(domain.toggleRecording(), code("VIDEO_SAVE_FAILED"));
  assert.equal(state.captured.at(-1).kind, "video-unsaved");
  assert.match(state.status.at(-1), /download requested/u);
});

test("recording bytes are bounded: a chunk past the limit stops the recorder, is dropped, and what came before is saved", async () => {
  const { domain, files, state } = await started();
  domain.maxRecordingBytes = WEBM.length + 10;
  await domain.startRecording();
  await tick();
  domain.recorder.ondataavailable({ data: new Blob([Buffer.alloc(20)]) });
  await tick(20);
  assert.equal(domain.limitReached, true);
  assert.equal(domain.recorder.state, "inactive");
  const saved = domain.snapshot().lastCapture;
  assert.equal(saved.kind, "video");
  assert.deepEqual(files.get(saved.filePath).bytes, WEBM, "the excess chunk was never written");
  assert.match(state.status.at(-1), /Maximum length reached/u);
});

const MiB = 1024 * 1024;
const emit = (domain, bytes) => domain.recorder.ondataavailable({ data: new Blob([bytes]) });

test("A recording longer than one verified write is streamed to disk in ordered pieces while it runs and saved whole", async () => {
  const { domain, files, state } = await started();
  await domain.startRecording();
  await tick();
  const parts = [WEBM];
  for (let n = 0; n < 12; n++) { const part = Buffer.alloc(MiB, n + 1); parts.push(part); emit(domain, part); }   // 12 MiB, past the old 8 MiB cap
  for (let waited = 0; state.appends.length < 10 && waited < 3000; waited += 10) await tick(10);
  assert.ok(state.appends.length >= 10, "pieces are written while recording, not held until the end");
  assert.equal(domain.isRecording(), true);
  assert.equal(domain.recorded, null, "a long recording is not kept in memory");
  const result = await domain.stopAndSave();
  const expected = Buffer.concat(parts);
  assert.equal(result.bytes, expected.length);
  assert.equal(result.sha256, sha(expected));
  assert.equal(result.limitReached, false);
  assert.deepEqual(files.get(result.filePath).bytes, expected);
  assert.deepEqual(state.appends.map(item => item.index), state.appends.map((_item, index) => index), "pieces arrive in order");
  assert.ok(state.appends.every(item => item.bytes <= 4 * MiB));
  assert.ok(!state.rpcCalls.includes("FileManagerRpc.writeFileVerified"), "no single whole-file write");
  assert.equal(state.uploadMap.size, 0, "the upload was finished");
  assert.ok(state.status.some(message => /^Saving video… \d+%$/u.test(message)), "save progress is shown");
  assert.match(state.status.at(-1), /Video saved to/u);
  assert.equal(domain.snapshot().recording.saving, null);
});

test("No free disk space fails cleanly: before recording starts, and in the middle of one", async () => {
  const empty = await started({ freeBytes: 0 });
  await assert.rejects(empty.domain.toggleRecording(), code("NO_SPACE"));
  assert.equal(empty.domain.isRecording(), false, "no recording was started");
  assert.match(empty.state.status.at(-1), /Not enough free disk space to record/u);

  const { domain, files, state } = await started({ freeBytes: 3 * MiB });
  await domain.toggleRecording();
  await tick();
  for (let n = 0; n < 5; n++) emit(domain, Buffer.alloc(MiB, n));
  for (let waited = 0; domain.isRecording() && waited < 3000; waited += 10) await tick(10);
  await tick(20);
  assert.equal(domain.isRecording(), false, "the recording stopped when the disk was full");
  assert.equal(state.uploadMap.size, 0, "no partial upload is left");
  assert.equal(files.size, 0, "nothing was published");
  assert.equal(domain.snapshot().lastCapture, null);
  assert.match(state.status.at(-1), /Not enough free disk space to save the video/u);
  await assert.rejects(domain.stopAndSave(), code("NOT_RECORDING"));
});

test("A camera switch while recording aborts the upload; a stop during the save joins it", async () => {
  const switched = await started();
  await switched.domain.startRecording();
  await tick();
  await switched.domain.selectDevice("cam-2");
  await tick();
  assert.equal(switched.state.aborted.length, 1);
  assert.equal(switched.state.uploadMap.size, 0);

  const { domain } = await started();
  await domain.startRecording();
  await tick();
  const [first, second] = await Promise.all([domain.stopAndSave(), domain.toggleRecording()]);
  assert.equal(second.recording, false);
  assert.equal(second.filePath, first.filePath, "the second stop joined the first save");
});

test("device disconnection stops an active recording and reports it", async () => {
  const { domain, state } = await started();
  await domain.startRecording();
  await tick();
  state.streams[0].track.listeners.get("ended")();
  await tick(20);
  assert.equal(domain.recorder.state, "inactive");
  assert.equal(domain.snapshot().error.code, "CAMERA_DISCONNECTED");
  assert.equal(domain.snapshot().lastCapture?.kind, "video", "what was recorded before the disconnect is kept");
});

test("switching cameras while recording discards the recording and releases the old stream", async () => {
  const { domain, state } = await started();
  await domain.startRecording();
  await tick();
  await domain.selectDevice("cam-2");
  assert.equal(domain.recorder, null);
  assert.equal(state.recordingUi.at(-1), false);
  assert.equal(state.streams[0].track.stopped, true);
});

test("lifecycle: destroying the window stops the recorder and tracks, and later commands are stale", async () => {
  const { app, domain, state } = await started();
  await domain.startRecording();
  await tick();
  app.destroy();
  assert.throws(()=>app.takePhoto(),code("CONTRACT_CLOSED"));
  assert.equal(state.streams[0].track.stopped, true);
  assert.equal(domain.recorder, null);
  await assert.rejects(domain.takePhoto(), code("STALE_TARGET"));
  await assert.rejects(domain.loadDevices(), code("STALE_TARGET"));
  const late = build();
  const pending = late.domain.startCamera();
  late.domain.destroy();
  await pending;
  assert.equal(late.state.streams[0].track.stopped, true, "a stream granted after the window closed is released");
});

test("state is bounded and serializable: no blobs, bytes or unbounded labels", async () => {
  const { domain } = await started({ devices: Array.from({ length: 40 }, (_unused, index) => `cam-${index}`) });
  await domain.takePhoto();
  const snapshot = domain.snapshot();
  assert.equal(snapshot.devices.length, 16);
  assert.ok(snapshot.lastCapture.sha256 && !("blob" in snapshot.lastCapture));
  JSON.stringify(snapshot);
});

test("human controls run the shared executor: shutter, record toggle, refresh and picker", async () => {
  const { app, domain, state } = await started();
  const make = extra => ({ dataset: {}, disabled: false, isConnected: true, listeners: new Map(), addEventListener(event, handler) { this.listeners.set(event, handler); }, removeEventListener(event) { this.listeners.delete(event); }, setAttribute() {}, getAttribute() { return null; }, ...extra });
  const shutter = make();
  app.bindCommand(shutter, { commandId: "camera.take-photo" });
  domain.markHumanGesture();
  shutter.listeners.get("click")({ preventDefault() {} });
  await tick(30);
  assert.equal(domain.lastCapture.kind, "photo");
  assert.equal(state.captured.at(-1).kind, "photo");
  const picker = make({ value: "cam-2" });
  app.bindCommand(picker, { commandId: "camera.select-device", event: "change", input: ({ element }) => ({ deviceId: element.value }) });
  picker.listeners.get("change")({ preventDefault() {} });
  await tick(30);
  assert.equal(domain.snapshot().selectedDeviceId, "cam-2");
  const record = make();
  app.bindCommand(record, { commandId: "camera.recording.toggle" });
  record.listeners.get("click")({ preventDefault() {} });
  await tick(30);
  assert.equal(domain.recorder.state, "recording");
  record.listeners.get("click")({ preventDefault() {} });
  await tick(30);
  assert.equal(domain.lastCapture.kind, "video");
  assert.equal(app.releaseCommandBindings({ contains: () => true }), 3);
});

test("a human capture failure is shown in the window instead of being swallowed", async () => {
  const { domain, state } = await started({ persist: false });
  await assert.rejects(domain.takePhoto());
  assert.match(state.status.at(-1), /Photo capture failed/u);
  domain.stream.track.readyState = "ended";
  await assert.rejects(domain.takePhoto());
  assert.match(state.status.at(-1), /not ready/u);
});

test("live scenario: owned window and files, opt-in capture, no default-path writes, evidence only after cleanup", () => {
  const read = relative => fs.readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
  const live = read("../../../../../scripts/test/camera-live-contract.mjs");
  const wrapper = read("../../../../../scripts/just/test-camera-live.sh");
  assert.ok(live.includes("windowInstanceId") && live.includes("semanticResult") && live.includes("generation"), "locked to an owned window, generation and the shared result helper");
  assert.ok(!/~\/Pictures|~\/Videos/u.test(live.replace(/\/\/.*$/gmu, "").replace(/"~\/Pictures\/not-an-image\.txt"/u, "")), "captures never use the default folders");
  assert.ok(live.includes("~/.cache/appmage-camera-live-") && live.includes("FileManagerRpc.deletePaths"), "captures go to an owned folder that is deleted");
  assert.ok(live.indexOf('process.stdout.write(`${JSON.stringify({ passed: true') > live.indexOf("remove scratch directory"), "passing evidence is printed only after cleanup");
  assert.ok(live.includes('process.argv[3] === "capture"') && /blocked: "no usable camera/u.test(live), "capture is opt-in and an absent camera is reported as blocked, not passed");
  assert.ok(wrapper.includes('mode" != "capture"') && wrapper.includes("just write --instance"), "the wrapper validates its argument and copies the shared helper");
  for (const selector of ["[data-photo]", "[data-record]"]) assert.ok(fs.readFileSync(fileURLToPath(new URL("../src/client/components/OsCameraApp.js", import.meta.url)), "utf8").includes(selector.slice(1, -1)), selector);
});

test("C1: the newest camera request wins even when an older permission prompt resolves last, and the loser releases its stream", async () => {
  const releases = [];
  let order = 0;
  const gate = async constraints => { const id = constraints.video?.deviceId?.exact; if (id === "cam-1") await new Promise(resolve => releases.push(resolve)); order += 1; };
  const { domain, state } = build({ gate });
  const slow = domain.startCamera("cam-1");                 // A: waits on its permission prompt
  const fast = await domain.startCamera("cam-2");           // B: resolves first
  assert.equal(fast.ready, true);
  releases[0]();                                            // A resolves late
  const late = await slow;
  assert.deepEqual([late.ready, late.superseded], [false, true]);
  assert.equal(domain.snapshot().selectedDeviceId, "cam-2", "the later request is the preview");
  assert.equal(state.streams.find(stream => stream.track.label.endsWith("cam-1")).track.stopped, true, "the stale stream is released");
  assert.equal(domain.stream.track.stopped, false);
  assert.equal(domain.host.video.srcObject, domain.stream);
  void order;
});

test("C1: a stale permission failure cannot overwrite a newer request's status or state, and a superseded select reports it", async () => {
  const releases = [];
  const { domain, registry, state } = await started();
  state.status.length = 0;
  domain.host.mediaDevices = () => ({
    enumerateDevices: async () => [{ kind: "videoinput", deviceId: "cam-1", label: "a" }, { kind: "videoinput", deviceId: "cam-2", label: "b" }],
    getUserMedia: async constraints => {
      if (constraints.video?.deviceId?.exact === "cam-1") { await new Promise(resolve => releases.push(resolve)); throw Object.assign(new Error("old prompt denied"), { name: "NotAllowedError" }); }
      const track = fakeTrack("cam-2"); const stream = { getVideoTracks: () => [track], getTracks: () => [track], track }; state.streams.push(stream); return stream;
    }
  });
  const stale = domain.selectDevice("cam-1");   // the domain call: the contract runs one command at a time, so the older request is an in-flight one
  await tick();
  await registry.execute("camera.select-device", { deviceId: "cam-2" });
  releases[0]();
  await assert.rejects(stale, code("CAMERA_SUPERSEDED"));
  assert.ok(!state.status.some(message => /old prompt denied/u.test(message)), "the stale failure is not shown");
  assert.equal(domain.snapshot().selectedDeviceId, "cam-2");
  assert.equal(domain.cameraReady(), true);
});

test("C1: closing the window while a permission prompt is open releases the stream and leaves no preview", async () => {
  let release;
  const { domain, state } = build({ gate: () => new Promise(resolve => { release = resolve; }) });
  const pending = domain.startCamera("cam-1");
  await tick();
  domain.destroy();
  release();
  const result = await pending;
  assert.equal(result.ready, false);
  assert.equal(state.streams[0].track.stopped, true);
  assert.equal(domain.stream, null);
});

test("C2: an explicit destination that already exists is rejected before anything is captured, recorded or written", async () => {
  const { registry, domain, files, state } = await started();
  files.set("~/Pictures/mine.jpg", { bytes: Buffer.from("precious"), sha256: sha(Buffer.from("precious")) });
  files.set("~/Videos/mine.webm", { bytes: Buffer.from("precious"), sha256: sha(Buffer.from("precious")) });
  state.rpcCalls.length = 0;
  let captured = 0;
  const original = domain.capturePhotoBytes.bind(domain);
  domain.capturePhotoBytes = async () => { captured += 1; return original(); };
  await assert.rejects(registry.execute("camera.take-photo", { filePath: "~/Pictures/mine.jpg" }), code("FILE_EXISTS"));
  await assert.rejects(registry.execute("camera.record-video", { durationMs: 100, filePath: "~/Videos/mine.webm" }), code("FILE_EXISTS"));
  assert.equal(captured, 0, "no frame was captured");
  assert.equal(domain.recorder, null, "no recording was started");
  assert.ok(!state.rpcCalls.includes("FileManagerRpc.writeFileVerified"), "nothing was written");
  assert.equal(files.get("~/Pictures/mine.jpg").bytes.toString(), "precious");
  assert.equal(files.get("~/Videos/mine.webm").bytes.toString(), "precious");
  assert.equal(domain.snapshot().lastCapture, null);
});

test("C2: a free explicit destination still works, and default timestamped destinations are not pre-checked", async () => {
  const { registry, state } = await started();
  state.rpcCalls.length = 0;
  const free = await registry.execute("camera.take-photo", { filePath: "~/Pictures/free.jpg" });
  assert.equal(free.verification.passed, true);
  assert.ok(state.rpcCalls.indexOf("FileManagerRpc.getFileMetadata") !== -1 && state.rpcCalls.indexOf("FileManagerRpc.getFileMetadata") < state.rpcCalls.indexOf("FileManagerRpc.writeFileVerified"));
  state.rpcCalls.length = 0;
  await registry.execute("camera.take-photo");
  assert.ok(!state.rpcCalls.includes("FileManagerRpc.getFileMetadata"));
});

test("C2: every save is createOnly, so the file service (not a racy lookup) refuses to replace anything", async () => {
  const { registry, state } = await started();
  await registry.execute("camera.take-photo", { filePath: "~/Pictures/a.jpg" });
  await registry.execute("camera.take-photo");
  await registry.execute("camera.record-video", { durationMs: 100 });
  assert.equal(state.writes.length, 2);
  assert.equal(state.uploads.length, 1);
  assert.ok([...state.writes, ...state.uploads].every(params => params.createOnly === true), "all writes ask for no-replace publication");
});

test("C2: the early lookup is only advisory: an unreadable lookup does not block a free name, and cannot let an existing file be replaced", async () => {
  const unreadable = await started({ metadataError: Object.assign(new Error("EACCES permission denied"), { code: "EACCES" }) });
  const saved = await unreadable.registry.execute("camera.take-photo", { filePath: "~/Pictures/free.jpg" });
  assert.equal(saved.verification.passed, true, "a failing lookup does not decide");
  unreadable.files.set("~/Pictures/taken.jpg", { bytes: Buffer.from("precious"), sha256: sha(Buffer.from("precious")) });
  await assert.rejects(unreadable.registry.execute("camera.take-photo", { filePath: "~/Pictures/taken.jpg" }), code("FILE_EXISTS"));
  assert.equal(unreadable.files.get("~/Pictures/taken.jpg").bytes.toString(), "precious", "createOnly refused the replacement");
});

test("C2: a file that appears after the early lookup (during capture) is not replaced", async () => {
  const { domain, files } = await started();
  const originalCapture = domain.capturePhotoBytes.bind(domain);
  domain.capturePhotoBytes = async () => { const captured = await originalCapture(); files.set("~/Pictures/raced.jpg", { bytes: Buffer.from("appeared"), sha256: sha(Buffer.from("appeared")) }); return captured; };
  await assert.rejects(domain.takePhoto({ filePath: "~/Pictures/raced.jpg" }), code("FILE_EXISTS"));
  assert.equal(files.get("~/Pictures/raced.jpg").bytes.toString(), "appeared");
  assert.equal(domain.snapshot().lastCapture, null, "nothing is reported as saved");
});

test("C2: a recording that cannot be stored because the name was taken meanwhile is reported, and a human still gets the download", async () => {
  const { domain, files, state } = await started();
  await domain.startRecording();
  await tick();
  files.set("~/Videos/taken.webm", { bytes: Buffer.from("x"), sha256: sha(Buffer.from("x")) });
  domain.markHumanGesture();
  await assert.rejects(domain.stopAndSave({ filePath: "~/Videos/taken.webm" }), code("FILE_EXISTS"));
  assert.equal(state.captured.at(-1).kind, "video-unsaved");
  assert.equal(files.get("~/Videos/taken.webm").bytes.toString(), "x");
});

test("C2: a generated name that collides gets a numeric suffix, while an explicit name never does", async () => {
  const { domain, files, state } = await started();
  const fixed = "2026-01-01T00-00-00-000Z";
  const realIso = Date.prototype.toISOString;
  Date.prototype.toISOString = function () { return `${fixed.slice(0, 10)}T${fixed.slice(11, 19).replaceAll("-", ":")}.000Z`; };
  try {
    const first = await domain.takePhoto();
    const second = await domain.takePhoto();
    const third = await domain.takePhoto();
    assert.match(first.filePath, /Photo-2026-01-01T00-00-00-000Z\.jpg$/u);
    assert.match(second.filePath, /Photo-2026-01-01T00-00-00-000Z-2\.jpg$/u);
    assert.match(third.filePath, /-3\.jpg$/u);
    assert.equal(files.size, 3, "nothing was replaced");
    assert.equal(domain.snapshot().lastCapture.filePath, third.filePath, "state names the file actually written");
    const writes = state.writes.length;
    await assert.rejects(domain.takePhoto({ filePath: first.filePath }), code("FILE_EXISTS"));
    assert.equal(state.writes.length, writes, "an explicit taken name is refused without any suffixed alternative being written");
    const racing = files.size;
    domain.adviseFree = async () => {};   // even when the early lookup misses, createOnly refuses and no suffix is invented for an explicit name
    await assert.rejects(domain.takePhoto({ filePath: first.filePath }), code("FILE_EXISTS"));
    assert.equal(files.size, racing);
    assert.equal(state.writes.at(-1).filePath, first.filePath);
  } finally { Date.prototype.toISOString = realIso; }
});

// WebKit 2.54 captures every camera through pipewiresrc, which cannot renegotiate caps on a running
// stream. Calling applyConstraints on the live track at open stalled the feed until a person re-picked the camera
// (that path skipped applyConstraints). The model must ask for the resolution in getUserMedia and never renegotiate.
function stallingFixture() {
  const fixture = build();
  const frames = { flowing: true };
  Object.defineProperties(fixture.video, {
    videoWidth: { get: () => (frames.flowing ? 1280 : 0), configurable: true },
    videoHeight: { get: () => (frames.flowing ? 720 : 0), configurable: true }
  });
  const constraints = [];
  fixture.host.previewTimeoutMs = 60;
  fixture.host.mediaDevices = () => ({
    enumerateDevices: async () => [{ kind: "videoinput", deviceId: "cam-1", label: "HD User Facing" }],
    getUserMedia: async request => {
      constraints.push(request);
      frames.flowing = true;
      const track = fakeTrack(request.video?.deviceId?.exact || "cam-1");
      track.applyConstraints = async () => { frames.flowing = false; };   // pipewiresrc renegotiation: no more frames
      const stream = { getVideoTracks: () => [track], getTracks: () => [track], track };
      fixture.state.streams.push(stream);
      return stream;
    }
  });
  return { ...fixture, constraints, frames };
}

test("Opening the app shows the feed without a hand-picked camera: no live renegotiation, resolution asked up front", async () => {
  const fixture = stallingFixture();
  const result = await fixture.domain.startCamera();
  await tick(80);
  assert.equal(result.ready, true);
  assert.equal(fixture.domain.cameraReady(), true, "frames still flow after open");
  assert.ok(fixture.constraints[0].video.width?.ideal >= 1280, "the resolution is part of getUserMedia");
});

/** A camera fixture with labelled devices, device-change events and a record of every getUserMedia request. */
function deviceFixture(list) {
  const fixture = build();
  const requests = [];
  const handlers = new Set();
  const devices = { list };
  fixture.host.mediaDevices = () => ({
    enumerateDevices: async () => devices.list.map(([deviceId, label]) => ({ kind: "videoinput", deviceId, label })),
    addEventListener: (type, fn) => type === "devicechange" && handlers.add(fn),
    removeEventListener: (type, fn) => handlers.delete(fn),
    getUserMedia: async request => {
      requests.push(request);
      const id = request.video?.deviceId?.exact || devices.list[0]?.[0];
      if (!id) throw Object.assign(new Error("no device"), { name: "NotFoundError" });
      const track = fakeTrack(id);
      track.label = devices.list.find(([deviceId]) => deviceId === id)?.[1] || "";
      track.applyConstraints = async () => { throw new Error("live renegotiation is not allowed"); };
      const stream = { getVideoTracks: () => [track], getTracks: () => [track], track };
      fixture.state.streams.push(stream);
      return stream;
    }
  });
  const fire = async () => { for (const fn of handlers) await fn(); };
  return { ...fixture, requests, devices, fire, handlers };
}

test("A screen cast is not a camera: never listed or opened; the MageLink phone camera is", async () => {
  const fixture = deviceFixture([["cast", "xdg-desktop-portal-wlr"], ["cast2", "unknown"], ["phone", "Phone camera (MageLink)"], ["webcam", "default: HD User Facing"]]);
  await fixture.domain.open();
  assert.deepEqual(fixture.requests.map(request => request.video.deviceId?.exact), ["phone"], "one open, straight to a real camera");
  assert.deepEqual(fixture.domain.snapshot().devices.map(device => device.label), ["Phone camera (MageLink)", "HD User Facing"]);
  await assert.rejects(fixture.registry.execute("camera.select-device", { deviceId: "cast" }), code("CAMERA_DEVICE_NOT_FOUND"));
  assert.equal(isCameraInput({ kind: "videoinput", label: "Integrated Camera" }), true);
});

test("The camera the person used last is opened first, by ID or (when IDs changed) by name", async () => {
  const fixture = deviceFixture([["a", "HD User Facing"], ["b", "Phone camera (MageLink)"]]);
  fixture.domain.restoreRemembered({ preferredDevice: { id: "stale-id", label: "Phone camera (MageLink)" } });
  const result = await fixture.domain.open();
  assert.equal(result.ready, true);
  assert.deepEqual(fixture.requests.map(request => request.video.deviceId?.exact), ["b"]);
  await fixture.registry.execute("camera.select-device", { deviceId: "a" });
  assert.deepEqual(fixture.domain.remembered().preferredDevice, { id: "a", label: "HD User Facing" }, "the new choice is what is remembered");
});

test("A resolution change reopens the stream with the size in getUserMedia; refused while recording", async () => {
  const fixture = deviceFixture([["a", "HD User Facing"]]);
  await fixture.domain.open();
  const changed = await fixture.registry.execute("camera.settings.set", { resolution: "720p" });
  assert.equal(changed.verification.passed, true);
  assert.deepEqual([fixture.requests.at(-1).video.width.ideal, fixture.requests.at(-1).video.height.ideal], [1280, 720]);
  assert.equal(fixture.requests.at(-1).video.deviceId.exact, "a", "the same camera is reopened");
  assert.equal(fixture.state.streams[0].track.stopped, true);
  assert.equal(fixture.domain.cameraReady(), true);
  await fixture.domain.startRecording();
  await tick();
  await assert.rejects(fixture.registry.execute("camera.settings.set", { resolution: "1080p" }), code("CAMERA_BUSY"));
  await assert.rejects(fixture.registry.execute("camera.settings.set", { resolution: "8k" }), code("INVALID_COMMAND_INPUT"));
});

test("A camera that sends no frame is reopened once, then the person is told what to do", async () => {
  const fixture = build();
  fixture.host.previewTimeoutMs = 20;
  const frames = { flowing: false, opens: 0 };
  Object.defineProperty(fixture.video, "videoWidth", { get: () => (frames.flowing ? 1280 : 0), configurable: true });
  const media = fixture.host.mediaDevices;
  fixture.host.mediaDevices = () => ({ ...media(), getUserMedia: async request => { frames.opens += 1; frames.flowing = frames.opens === 2; return media().getUserMedia(request); } });
  assert.equal((await fixture.domain.startCamera()).ready, true, "the second open produced frames");
  assert.equal(frames.opens, 2);
  frames.opens = 5;
  const failed = await fixture.domain.startCamera();
  assert.equal(failed.ready, false);
  assert.equal(frames.opens, 7, "exactly one automatic retry");
  assert.equal(fixture.domain.snapshot().error.code, "CAMERA_NO_PICTURE");
  assert.match(fixture.state.status.at(-1), /Try again/u);
  assert.ok(fixture.state.streams.every(stream => stream.track.stopped), "every failed stream is released");
});

test("Errors name what to do, including DOMExceptions whose code is a legacy number", () => {
  const dom = name => Object.assign(new Error("x"), { name, code: 8 });
  assert.equal(describeCameraError(dom("NotAllowedError")).code, "CAMERA_PERMISSION_DENIED");
  assert.equal(describeCameraError(dom("NotFoundError")).code, "CAMERA_NOT_FOUND");
  assert.equal(describeCameraError(dom("NotReadableError")).code, "CAMERA_BUSY");
  for (const name of ["NotAllowedError", "NotFoundError", "NotReadableError", "Weird"]) assert.match(describeCameraError(dom(name)).message, /(Try again|another camera|panel)/u);
});

test("A camera plugged in later (or the phone camera starting) opens by itself when there was none", async () => {
  const fixture = deviceFixture([]);
  await fixture.domain.open();
  assert.equal(fixture.domain.snapshot().error.code, "CAMERA_NOT_FOUND");
  fixture.devices.list = [["phone", "Phone camera (MageLink)"]];
  await fixture.fire();
  assert.equal(fixture.domain.cameraReady(), true);
  assert.equal(fixture.domain.snapshot().error, null);
  fixture.domain.destroy();
  assert.equal(fixture.handlers.size, 0, "the device watch is removed on close");
});

test("The self-timer counts down before the photo; cancelling writes nothing", async () => {
  const fixture = await started();
  fixture.host.countdownStepMs = 5;
  const ticks = [];
  fixture.host.tick = seconds => ticks.push(seconds);
  const photo = await fixture.registry.execute("camera.take-photo", { delaySeconds: 3 });
  assert.deepEqual(ticks, [3, 2, 1]);
  assert.equal(photo.verification.passed, true);
  fixture.host.countdownStepMs = 1000;
  const writes = fixture.state.writes.length;
  const pending = fixture.domain.takePhoto({ delaySeconds: 10 });
  await tick();
  assert.equal(fixture.domain.snapshot().countdown, 10);
  await assert.rejects(fixture.registry.execute("camera.take-photo"), code("CONTROL_NOT_ACTIONABLE"), "no second photo during a countdown");
  assert.equal((await fixture.registry.execute("camera.timer.cancel")).verification.passed, true);
  await assert.rejects(pending, code("CAPTURE_CANCELLED"));
  assert.equal(fixture.state.writes.length, writes);
  await assert.rejects(fixture.registry.execute("camera.take-photo", { delaySeconds: 11 }), code("INVALID_COMMAND_INPUT"));
});

test("Settings are validated, verified, remembered and restored leniently", async () => {
  const fixture = await started();
  const set = await fixture.registry.execute("camera.settings.set", { mode: "video", timerSeconds: 3, mirror: false, grid: true, shutterSound: false });
  assert.equal(set.verification.passed, true);
  await assert.rejects(fixture.registry.execute("camera.settings.set", { timerSeconds: 5 }), code("INVALID_COMMAND_INPUT"));
  const remembered = JSON.parse(JSON.stringify(fixture.domain.remembered()));
  const again = build();
  again.domain.restoreRemembered({ ...remembered, settings: { ...remembered.settings, timerSeconds: 99, resolution: "nope" }, recent: [{ kind: "photo", filePath: "~/Pictures/a.jpg" }, { kind: "exe", filePath: "/bin/sh" }, ...Array(40).fill({ kind: "video", filePath: "~/Videos/v.webm" })] });
  assert.deepEqual(again.domain.settings, { ...remembered.settings, timerSeconds: 0, resolution: "auto" }, "bad stored values fall back to defaults, good ones stay");
  assert.equal(again.domain.recent.length, 24);
  assert.equal(again.domain.recent[0].filePath, "~/Pictures/a.jpg");
});

test("The agent schemas list exactly the model's resolutions and timer choices", () => {
  const { registry } = build();
  const settings = registry.describe().commands.find(item => item.id === "camera.settings.set").inputSchema.properties;
  assert.deepEqual(settings.resolution.enum, Object.keys(RESOLUTIONS));
  assert.deepEqual(settings.timerSeconds.enum, [...TIMER_CHOICES]);
});

test("Gallery: open, copy (absolute path), show in Files and trash act on this app's own captures only", async () => {
  const fixture = await started();
  const calls = [];
  const rpc = fixture.host.rpc;
  fixture.host.rpc = async (method, params) => {
    if (method === "FileManagerRpc.getUserDirectories") return { home: "/home/me" };
    if (["DesktopAppRegistryRpc.openFile", "ClipboardRpc.write", "DesktopAppRegistryRpc.launchApp"].includes(method)) { calls.push([method, params]); return { ok: true, success: true }; }
    if (method === "FileManagerRpc.trashPaths") { calls.push([method, params]); fixture.files.delete(params.paths[0]); return { success: true }; }
    return rpc(method, params);
  };
  await assert.rejects(fixture.registry.execute("camera.capture.open"), code("CONTROL_NOT_ACTIONABLE"), "nothing taken yet");
  const photo = await fixture.registry.execute("camera.take-photo", { filePath: "~/Pictures/me.jpg" });
  assert.equal(fixture.domain.snapshot().recent[0].filePath, photo.result.filePath);
  assert.equal((await fixture.registry.execute("camera.capture.open")).verification.passed, true);
  await fixture.registry.execute("camera.capture.copy");
  await fixture.registry.execute("camera.capture.show-in-files");
  assert.deepEqual(calls.slice(0, 3), [
    ["DesktopAppRegistryRpc.openFile", { filePath: "~/Pictures/me.jpg" }],
    ["ClipboardRpc.write", { imagePath: "/home/me/Pictures/me.jpg" }],
    ["DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Files", filePath: "~/Pictures" }]
  ]);
  await assert.rejects(fixture.registry.execute("camera.capture.trash", { filePath: "~/.ssh/id_ed25519" }), code("CAPTURE_NOT_FOUND"));
  const trashed = await fixture.registry.execute("camera.capture.trash");
  assert.equal(trashed.verification.passed, true);
  assert.equal(fixture.domain.snapshot().recent.length, 0);
});

test("Captures deleted outside the app drop out of the gallery; an unreadable lookup keeps them", async () => {
  const fixture = await started();
  await fixture.domain.takePhoto({ filePath: "~/Pictures/keep.jpg" });
  await fixture.domain.takePhoto({ filePath: "~/Pictures/gone.jpg" });
  fixture.files.delete("~/Pictures/gone.jpg");
  assert.deepEqual(await fixture.domain.pruneRecent(), { removed: 1 });
  assert.deepEqual(fixture.domain.recent.map(item => item.filePath), ["~/Pictures/keep.jpg"]);
  assert.equal(fixture.domain.lastCapture, null, "the last capture was the deleted one");
  const rpc = fixture.host.rpc;
  fixture.host.rpc = async (method, params) => { if (method === "FileManagerRpc.getFileMetadata") throw Object.assign(new Error("EACCES"), { code: "EACCES" }); return rpc(method, params); };
  assert.deepEqual(await fixture.domain.pruneRecent(), { removed: 0 });
});

// Root cause (confirmed on a test laptop): the window opened the camera inside initialize(), before its view was
// attached to the document. WebKit decodes no frame into a detached <video>, so the first preview always timed out.
test("A preview element that is attached late still gets its full wait; initialize does not block on the camera", async () => {
  const fixture = build();
  fixture.host.previewTimeoutMs = 60;
  let attached = false;
  Object.defineProperty(fixture.video, "isConnected", { get: () => attached, configurable: true });
  Object.defineProperty(fixture.video, "videoWidth", { get: () => (attached ? 1280 : 0), configurable: true });
  setTimeout(() => { attached = true; }, 120);   // the layout attaches the view after initialize() returns
  const result = await fixture.domain.startCamera();
  assert.equal(result.ready, true, "the timeout did not run while the element was detached");
  const source = fs.readFileSync(fileURLToPath(new URL("../src/client/components/OsCameraApp.js", import.meta.url)), "utf8");
  assert.ok(!/await this\.model\.open\(\)/u.test(source), "initialize must not wait for the camera before the view is attached");
});

// Seen on a test laptop: right after a stream on the same device stops, WebKit's PipeWire capture refuses an exact
// deviceId for a moment (OverconstrainedError "deviceId"); 1.5 s later the same request succeeds.
test("A device refused right after its last stream stopped is retried, then works", async () => {
  const fixture = deviceFixture([["a", "HD User Facing (V4L2)"]]);
  fixture.host.retryDelayMs = 5;
  const media = fixture.host.mediaDevices;
  let refusals = 2;
  fixture.host.mediaDevices = () => ({ ...media(), getUserMedia: async request => {
    if (refusals-- > 0) throw Object.assign(new Error("Invalid constraint"), { name: "OverconstrainedError", constraint: "deviceId" });
    return media().getUserMedia(request);
  } });
  assert.equal((await fixture.domain.open()).ready, true);
  assert.equal(fixture.domain.snapshot().error, null);
  refusals = 5;
  assert.equal((await fixture.domain.startCamera("a")).ready, false, "a device that keeps refusing is reported");
  assert.equal(refusals, 2, "three attempts, then the person is told");
  assert.equal(fixture.domain.snapshot().error.code, "CAMERA_NOT_FOUND");
});

// usage.md "Where captures are saved" / user-home-persistence.md U6: a capture with no name goes to the Camera folder of the
// person's Pictures or Videos folder from the shared resolver; a renamed folder is followed; never bare home.
test("USERDIRS: default captures follow the resolver's Pictures and Videos folders, never home", async () => {
  const fixture = await started();
  fixture.state.userDirs = { home: "/home/user", pictures: "/home/user/Fotos", videos: "/data/clips" };
  const photo = await fixture.registry.execute("camera.take-photo", {});
  assert.match(photo.result.filePath, /^~\/Fotos\/Camera\/Photo-[^/]+\.jpg$/u, "a customised Pictures folder is followed");
  const video = await fixture.registry.execute("camera.record-video", { durationMs: 100 });
  assert.match(video.result.filePath, /^\/data\/clips\/Camera\/Video-[^/]+\.webm$/u, "a Videos folder outside home is followed");
  fixture.state.userDirs = { home: "/home/user", pictures: "/home/user", videos: "/home/user/" };
  await assert.rejects(fixture.registry.execute("camera.take-photo", {}), code("TARGET_NOT_READY"), "never saves into bare home");
  await assert.rejects(fixture.domain.startRecording(), code("TARGET_NOT_READY"));
});

// The camera menu (each camera, then Refresh cameras) and the Camera settings toggle are the
// title bar; each item is a camera command, and the in-page picker, refresh and panel buttons are gone.
test("Camera's title bar: every camera row, Refresh cameras and the settings toggle run their commands", async () => {
  const { clickEveryTitlebarItem } = await import("../../system-ui-server/tests/helpers/titlebar-clicks.js");
  const fixture = await started();
  const { app } = fixture;
  try {
    const spec = app.titlebarSpec();
    const clicks = await clickEveryTitlebarItem(app);
    assert.deepEqual(clicks.map(c => [c.item, c.ran]), [
      ["camera.device/cam-1", ["camera.select-device", { deviceId: "cam-1" }]],
      ["camera.device/cam-2", ["camera.select-device", { deviceId: "cam-2" }]],
      ["camera.device/refresh", ["camera.list-devices", {}]],
      ["camera.panel.settings", ["camera.panel.set", { panel: "settings" }]]
    ]);
    const [device, settings] = spec.trailing;
    assert.deepEqual(device.items().filter(row => row.checked).map(row => row.checked()), fixture.domain.devices.map(item => item.deviceId === fixture.domain.selectedDeviceId));
    assert.notEqual(device.label(), "Camera", "the menu names the selected camera");
    const opened = await fixture.registry.execute("camera.panel.set", { panel: "settings" });
    assert.equal(opened.verification.passed, true);
    assert.deepEqual([app.openPanel, settings.pressed(), settings.input()], ["settings", true, { panel: "none" }], "pressed again, the toggle closes its panel");
    assert.equal((await fixture.registry.execute("camera.panel.set", { panel: "none" })).verification.passed, true);
    assert.equal(app.openPanel, null);
    await assert.rejects(fixture.registry.execute("camera.panel.set", { panel: "nope" }), code("INVALID_COMMAND_INPUT"));
  } finally { app.destroy(); }
});

test("Camera's in-page picker, refresh and panel buttons are gone", () => {
  const source = fs.readFileSync(fileURLToPath(new URL("../src/client/components/OsCameraApp.js", import.meta.url)), "utf8");
  for (const old of ["camera-top", "data-camera ", "data-refresh", "data-settings-toggle", "data-keys-toggle"]) assert.ok(!source.includes(old), `${old} is gone`);
  assert.match(source, /titlebar: \(app\) => app\.titlebarSpec\(\)/u);
});

test("Camera's title bar fits at 1200 and 400 px, in both directions", { timeout: 60_000 }, async (t) => {
  const { findChrome, measureTitlebar, layoutProblems } = await import("../../system-ui-server/tests/helpers/titlebar-layout.js");
  const chrome = await findChrome();
  if (!chrome) { t.skip("no headless Chrome"); return; }
  const fixture = await started();
  try {
    const stills = process.env.TITLEBAR_STILLS || null;
    const spec = fixture.app.titlebarSpec();
    const ltr = await measureTitlebar(chrome, spec, { appName: "Camera", stills, name: "camera" });
    const rtl = await measureTitlebar(chrome, spec, { appName: "Camera", widths: [400], dir: "rtl", stills, name: "camera" });
    for (const [width, result] of [...Object.entries(ltr), ["400-rtl", rtl[400]]]) assert.deepEqual(layoutProblems(result, parseInt(width, 10)), [], `${width}: ${JSON.stringify(result)}`);
    assert.deepEqual(ltr[1200].steps, []);
  } finally { fixture.app.destroy(); }
});

// A phone camera that was connected but sent no picture (2026-12-23): every control of the window answered
// COMMAND_BUSY, and nothing said what was wrong.
test("A camera that never answers gets a deadline and a plain message; a late stream is turned off", async () => {
  let answer;
  const fixture = build({ gate: () => new Promise(resolve => { answer = resolve; }) });
  fixture.host.openTimeoutMs = 30;
  const result = await Promise.race([fixture.domain.startCamera("cam-1"), tick(1000).then(() => "hung")]);
  assert.notEqual(result, "hung");
  assert.equal(result.ready, false);
  assert.equal(fixture.domain.snapshot().opening, false);
  assert.equal(fixture.domain.snapshot().error.code, "CAMERA_BUSY");
  answer();
  await tick(20);
  assert.equal(fixture.state.streams[0].track.stopped, true, "nothing keeps filming");
});

test("While a dead camera is still opening, settings work and Switch camera goes to the other one", async () => {
  const fixture = build({ gate: request => (request.video?.deviceId?.exact === "cam-1" ? new Promise(() => {}) : null) });
  fixture.host.openTimeoutMs = 5000;
  const dead = fixture.registry.execute("camera.select-device", { deviceId: "cam-1" });
  dead.catch(() => { /* superseded below */ });
  await tick(20);
  assert.equal((await fixture.registry.execute("camera.settings.set", { mode: "video" })).verification.passed, true);
  const switched = await fixture.registry.execute("camera.next-device");
  assert.equal(switched.result.deviceId, "cam-2", "on from the camera being opened, not back to it");
  assert.equal(fixture.domain.cameraReady(), true);
});

test("A picture that freezes is noticed: the recording is kept and the camera reopened", async () => {
  const fixture = build();
  let shown = 0;
  let flowing = true;
  fixture.host.stallTimeoutMs = 60;
  fixture.host.frameCount = () => (flowing ? ++shown : shown);
  await fixture.domain.startCamera("cam-1");
  await tick(150);
  assert.equal(fixture.state.streams.length, 1, "a flowing picture is left alone");
  await fixture.domain.startRecording();
  await tick();
  flowing = false;
  await tick(150);
  assert.equal(fixture.domain.isRecording(), false);
  assert.equal(fixture.files.size, 1, "what was recorded is saved");
  assert.ok(fixture.state.streams.length >= 2, "the camera is reopened");
  fixture.domain.destroy();
});

test("When the phone's camera goes away the window says so, turns on no other camera, and takes the phone back", async () => {
  const phone = ["phone", "Pixel 9 camera"];
  const webcam = ["webcam", "HD User Facing"];
  const fixture = deviceFixture([phone, webcam]);
  let shown = 0;
  let flowing = true;
  fixture.host.stallTimeoutMs = 40;
  fixture.host.frameCount = () => (flowing ? ++shown : shown);
  assert.equal((await fixture.domain.open()).deviceId, "phone");
  fixture.devices.list = [webcam];
  flowing = false;
  await tick(120);
  await fixture.fire();
  assert.equal(fixture.domain.snapshot().error?.code, "CAMERA_DISCONNECTED");
  assert.equal(fixture.requests.length, 1, "the computer's own camera stays off");
  flowing = true;
  fixture.devices.list = [webcam, ["phone-2", "Pixel 9 camera"]];
  await fixture.fire();
  assert.equal(fixture.domain.cameraReady(), true);
  assert.equal(fixture.domain.snapshot().selectedDeviceId, "phone-2", "the same phone in a new session");
  fixture.domain.destroy();
});

// WebKit stands still for up to 30 s when a camera is turned off before its first picture (measured 2026-12-23).
test("Switching before the first picture opens the new camera at once and turns the old one off after its first picture", async () => {
  const shown = [];
  const document = {
    createElement: () => ({ style: {}, readyState: 0, videoWidth: 0, setAttribute() {}, remove() { this.removed = true; } }),
    body: { append: element => shown.push(element) }
  };
  const fixture = build();
  fixture.host.closer = new CameraCloser({ document });
  fixture.host.video.readyState = 0;
  const first = fixture.domain.startCamera("cam-1");
  await tick(20);
  const second = fixture.domain.startCamera("cam-2");
  assert.equal((await first).superseded, true);
  fixture.host.video.readyState = 4;
  assert.equal((await second).deviceId, "cam-2", "the old camera does not hold up the new one");
  const [old, current] = fixture.state.streams;
  assert.ok(!old.track.stopped, "not turned off before its first picture");
  assert.equal(shown.length, 1);
  Object.assign(shown[0], { readyState: 2, videoWidth: 1280 });
  await tick(60);
  assert.equal(old.track.stopped, true);
  assert.equal(shown[0].removed, true, "nothing stays in the document");
  fixture.domain.releaseStream();
  await tick(5);
  assert.equal(current.track.stopped, true, "a camera that has shown a picture is turned off at once");
  assert.equal(shown.length, 1);
});

test("A camera that never shows a picture is turned off once PipeWire has given up on it", async () => {
  const document = { createElement: () => ({ style: {}, readyState: 0, videoWidth: 0, setAttribute() {}, remove() {} }), body: { append() {} } };
  let stopped = false;
  await new CameraCloser({ document, neverStartedMs: 40 }).close({ getTracks: () => [{ stop: () => { stopped = true; } }] });
  assert.equal(stopped, true);
});
