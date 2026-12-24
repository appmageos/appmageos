import { contractError } from "@appmage/app-sdk";
import { ChunkedFileWriter, base64Bytes, digestBytes } from "./ChunkedFileWriter.js";

/**
 * A recording is written to disk while it runs, so its length is bounded by this cap and free disk space, not
 * by one RPC: 2 GiB is about three hours at the recorder's bitrate. Only a short clip's bytes stay in memory
 * (RETAIN_PREVIEW_BYTES), for its gallery thumbnail and the human download offered when saving fails.
 */
export const MAX_RECORDING_BYTES = 2 * 1024 * 1024 * 1024;
export const RETAIN_PREVIEW_BYTES = 8 * 1024 * 1024;
export const MAX_PHOTO_BYTES = 8 * 1024 * 1024;
export const DEFAULT_RECORDING_DURATION_MS = 1000;
export const MAX_RECORDING_DURATION_MS = 30000;
export const MAX_DELAY_SECONDS = 10;
export const RECENT_LIMIT = 24;
const DEVICE_LIMIT = 16;
const text = (value, max) => String(value ?? "").slice(0, max);
const CONTROL = /[\x00-\x1f\x7f]/u;

/**
 * Resolutions the person (or an agent) can ask for. They are passed to getUserMedia as ideal sizes, so the device
 * picks its nearest real mode. "auto" asks for Full HD, which most webcams either have or fall back from cleanly.
 */
export const RESOLUTIONS = Object.freeze({
  auto: { width: 1920, height: 1080 },
  "480p": { width: 640, height: 480 },
  "720p": { width: 1280, height: 720 },
  "1080p": { width: 1920, height: 1080 },
  "1440p": { width: 2560, height: 1440 },
  "2160p": { width: 3840, height: 2160 }
});
export const TIMER_CHOICES = Object.freeze([0, 3, 10]);
export const MODES = Object.freeze(["photo", "video"]);
export const DEFAULT_SETTINGS = Object.freeze({ mode: "photo", timerSeconds: 0, mirror: true, grid: false, resolution: "auto", shutterSound: true });

/**
 * WebKit lists every PipeWire Video/Source node as a camera, including a running screen cast (xdg-desktop-portal-wlr,
 * which the remote-desktop service keeps open). Those are not cameras: never open one by default or offer it.
 * The MageLink phone camera is a real Video/Source camera node and stays listed.
 */
// On a test laptop the screen-cast node has no description and WebKit labels it "unknown" (a real camera node always has one).
const SCREEN_SOURCE = /xdg-desktop-portal|screen ?cast|screen ?shar|monitor of|appmage-streamd|^unknown$/iu;
export function isCameraInput(device) {
  return device?.kind === "videoinput" && !SCREEN_SOURCE.test(String(device.label || ""));
}
/** WebKit prefixes the system default device's label with "default: ". */
export function cameraLabel(device) { return text(String(device?.label || "").replace(/^default:\s*/u, ""), 128); }

/**
 * What a camera failure means for the person, and what they can do about it. `code` is stable for agents.
 * Messages are translation keys.
 */
export function describeCameraError(error) {
  const name = typeof error?.code === "string" ? error.code : (error?.name || "");   // DOMException.code is a legacy number
  if (name === "NotAllowedError" || name === "SecurityError" || name === "PermissionDeniedError") {
    return { code: "CAMERA_PERMISSION_DENIED", message: "Camera access was blocked. Turn off any camera privacy switch or shutter, then press Try again." };
  }
  if (name === "NotFoundError" || name === "OverconstrainedError" || name === "CAMERA_DEVICE_NOT_FOUND" || name === "NO_CAMERA") {
    return { code: "CAMERA_NOT_FOUND", message: "No camera found. Connect a webcam, or start your phone camera in MageLink, then press Try again." };
  }
  if (name === "CAMERA_OPEN_TIMEOUT" || name === "NotReadableError" || name === "AbortError" || name === "TrackStartError") {
    return { code: "CAMERA_BUSY", message: "The camera is in use or not responding. Close other apps using it (the camera light in the panel shows which), then press Try again." };
  }
  if (name === "CAMERA_NOT_READY") {
    return { code: "CAMERA_NO_PICTURE", message: "The camera opened but sent no picture. Press Try again, or pick another camera." };
  }
  if (name === "CAMERA_DISCONNECTED") {
    return { code: "CAMERA_DISCONNECTED", message: "The camera was disconnected. Reconnect it, or pick another camera." };
  }
  return { code: "CAMERA_UNAVAILABLE", message: "The camera could not be started. Press Try again, or pick another camera." };
}

export function pathBasename(filePath) {
  return String(filePath || "").split(/[/\\]/).filter(Boolean).pop() || "";
}

/**
 * Camera domain: the ONE place preview, settings, photo, recording and gallery operations run. The window's shutter,
 * record, device picker, settings and gallery controls call these methods through the shared command executor, as
 * does the agent contract. Capture is dispatch-independent: a photo only counts once it has been written with
 * FileManagerRpc.writeFileVerified, and a recording once its chunked upload is published; both read their on-disk
 * digest back.
 *
 * The preview stream is never renegotiated while it runs: WebKit's GStreamer capture uses pipewiresrc,
 * which stalls on a live caps change. A resolution is requested in getUserMedia, and a change reopens the stream.
 *
 * `host` supplies everything environmental so the domain is testable without a browser:
 *   mediaDevices(), rpc(method, params), video (element with srcObject/videoWidth/videoHeight), status(text), recordingUi(active),
 *   deviceOptions(devices, selectedId), t(text), createCanvas(), MediaRecorder, play(), flash(kind), captured(item).
 */
export class CameraModel {
  constructor({ host }) {
    this.host = host;
    this.stream = null;
    this.recorder = null;
    this.recorded = [];           // the first RETAIN_PREVIEW_BYTES of a recording, or null once it is longer
    this.recordedBytes = 0;
    this.limitReached = false;
    this.recordingStartedAt = null;
    this.maxRecordingBytes = host.maxRecordingBytes ?? MAX_RECORDING_BYTES;
    this.writer = null;           // the chunked write of the running recording
    this.recordingTarget = null;  // { filePath, generated } chosen when the recording started
    this.pendingSave = null;      // the save in progress, joined by any other stop request
    this.saving = null;           // { sentBytes, totalBytes } while a stopped recording is being written out
    this.selectedDeviceId = null;
    this.selectedLabel = null;
    this.startToken = 0;
    this.devices = [];
    this.opening = false;
    this.openingDeviceId = null;  // the camera being opened, so Switch camera goes on from it
    this.pictureWatch = null;
    this.error = null;            // { code, message } while the preview is not available, for the window and agents
    this.settings = { ...DEFAULT_SETTINGS };
    this.preferredDevice = null;  // { id, label } of the camera the person last used, remembered between openings
    this.recent = [];             // [{ kind, filePath, bytes, at }] newest first, bounded
    this.countdown = 0;
    this.countdownCancel = null;
    this.lastCapture = null;      // serializable summary of the last saved artifact
    this.lastBlob = null;         // the bytes of the last capture, for the human download only; never part of a result
    this.userDirs = null;
    this.destroyed = false;
    this.humanGesture = false;
    this.listeners = new Set();
    this.deviceWatch = null;
  }

  get log() { return this._log || (this._log = globalThis.window?.Logger ? new globalThis.window.Logger("CameraModel") : null); }
  subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  notify() { for (const listener of [...this.listeners]) { try { listener(); } catch { /* observer failure cannot corrupt the model */ } } }
  say(message) { this.host.status?.(message); }
  t(message) { return this.host.t ? this.host.t(message) : message; }

  cameraReady() {
    const track = this.stream?.getVideoTracks?.()[0];
    const video = this.host.video;
    return Boolean(track && track.readyState === "live" && video?.srcObject === this.stream
      && video.videoWidth > 0 && video.videoHeight > 0 && (video.readyState === undefined || video.readyState >= 2));
  }

  /**
   * Wait for a real frame. WebKit decodes no frame into a <video> that is not in the document (the window used
   * to open the camera before its view was attached, so the first preview always timed out on real hardware). The
   * timeout only starts once the element is attached; a detached element gets a longer bound before giving up.
   */
  async waitForPreview(token) {
    const timeout = this.host.previewTimeoutMs ?? 8000;
    const started = Date.now();
    let deadline = null;
    while (true) {
      if (token !== this.startToken || this.destroyed) return false;
      if (this.cameraReady()) return true;
      const attached = this.host.video?.isConnected !== false;
      if (attached && deadline === null) deadline = Date.now() + timeout;
      if ((deadline !== null && Date.now() > deadline) || Date.now() - started > timeout * 4) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw contractError("CAMERA_NOT_READY", "Camera did not produce a usable preview frame");
  }

  /** The window marks a real click/tap just before dispatch; agent calls never set it, so only humans get a browser download. */
  markHumanGesture() { this.humanGesture = true; }
  consumeHumanGesture() { const value = this.humanGesture === true; this.humanGesture = false; return value; }

  live() {
    if (this.destroyed) throw contractError("STALE_TARGET", "The Camera window was closed");
    return this;
  }

  requireReady() {
    this.live();
    if (!this.cameraReady()) throw contractError("CAMERA_NOT_READY", "Camera preview is not ready");
  }

  isRecording() { return this.recorder?.state === "recording"; }

  snapshot() {
    const track = this.stream?.getVideoTracks?.()[0];
    const recording = this.isRecording();
    const caps = track?.getCapabilities?.() || null;
    return {
      ready: this.cameraReady(),
      opening: this.opening,
      error: this.error ? { code: this.error.code, message: text(this.error.message, 256) } : null,
      selectedDeviceId: this.selectedDeviceId ? text(this.selectedDeviceId, 256) : null,
      selectedLabel: this.selectedLabel ? text(this.selectedLabel, 128) : null,
      trackState: track?.readyState ? text(track.readyState, 16) : null,
      width: Number.isFinite(this.host.video?.videoWidth) ? this.host.video.videoWidth : null,
      height: Number.isFinite(this.host.video?.videoHeight) ? this.host.video.videoHeight : null,
      maxWidth: Number.isFinite(caps?.width?.max) ? caps.width.max : null,
      maxHeight: Number.isFinite(caps?.height?.max) ? caps.height.max : null,
      devices: this.devices.slice(0, DEVICE_LIMIT).map(device => ({ id: text(device.deviceId, 256), label: cameraLabel(device) })),
      settings: { ...this.settings },
      countdown: this.countdown,
      recording: { active: recording, bytes: this.recordedBytes, maxBytes: this.maxRecordingBytes, limitReached: this.limitReached, elapsedMs: recording && this.recordingStartedAt ? Math.max(0, Date.now() - this.recordingStartedAt) : 0,
        saving: this.saving ? { ...this.saving } : null },
      lastCapture: this.lastCapture ? { ...this.lastCapture } : null,
      recent: this.recent.slice(0, RECENT_LIMIT).map(item => ({ kind: item.kind, filePath: text(item.filePath, 4096), bytes: item.bytes, at: item.at }))
    };
  }

  // ---- remembered state (restored by the app shell before initialize) ----------------------------------------------
  restoreRemembered({ settings, preferredDevice, recent } = {}) {
    if (settings && typeof settings === "object") this.settings = this.normalizeSettings({ ...DEFAULT_SETTINGS, ...settings }, { lenient: true });
    if (preferredDevice && typeof preferredDevice === "object" && (preferredDevice.id || preferredDevice.label)) {
      this.preferredDevice = { id: text(preferredDevice.id, 256) || null, label: text(preferredDevice.label, 128) || null };
    }
    if (Array.isArray(recent)) {
      this.recent = recent.filter(item => item && (item.kind === "photo" || item.kind === "video") && typeof item.filePath === "string" && item.filePath && !CONTROL.test(item.filePath))
        .slice(0, RECENT_LIMIT).map(item => ({ kind: item.kind, filePath: text(item.filePath, 4096), bytes: Number(item.bytes) || 0, at: Number(item.at) || 0 }));
    }
  }

  remembered() {
    return { settings: { ...this.settings }, preferredDevice: this.preferredDevice ? { ...this.preferredDevice } : null, recent: this.recent.map(item => ({ ...item })) };
  }

  // ---- settings ---------------------------------------------------------------------------------------------------
  normalizeSettings(input, { lenient = false } = {}) {
    const next = { ...this.settings };
    const fail = (field, message) => { if (!lenient) throw contractError("INVALID_SETTING", message); return next[field]; };
    if (input.mode !== undefined) next.mode = MODES.includes(input.mode) ? input.mode : fail("mode", "mode must be photo or video");
    if (input.timerSeconds !== undefined) next.timerSeconds = TIMER_CHOICES.includes(input.timerSeconds) ? input.timerSeconds : fail("timerSeconds", "timerSeconds must be 0, 3 or 10");
    if (input.resolution !== undefined) next.resolution = Object.hasOwn(RESOLUTIONS, input.resolution) ? input.resolution : fail("resolution", "Unknown resolution");
    for (const key of ["mirror", "grid", "shutterSound"]) {
      if (input[key] !== undefined) next[key] = typeof input[key] === "boolean" ? input[key] : fail(key, `${key} must be true or false`);
    }
    return next;
  }

  /** Change one or more settings. A new resolution reopens the current camera (never a live renegotiation). */
  async setSettings(patch = {}) {
    this.live();
    const next = this.normalizeSettings(patch);
    const resolutionChanged = next.resolution !== this.settings.resolution;
    if (resolutionChanged && this.isRecording()) throw contractError("CAMERA_BUSY", "Stop the recording before changing the resolution");
    this.settings = next;
    this.notify();
    if (resolutionChanged && (this.stream || this.selectedDeviceId)) {
      const result = await this.startCamera(this.selectedDeviceId || undefined);
      if (result.superseded) throw contractError("CAMERA_SUPERSEDED", "A newer camera request replaced this one");
    }
    return { settings: { ...this.settings }, ready: this.cameraReady() };
  }

  // ---- paths ------------------------------------------------------------------------------------------------------------------
  validatePath(targetPath, { kind, pattern, defaultDirectory, defaultPrefix, defaultExtension }) {
    if (targetPath != null) {
      if (typeof targetPath !== "string" || !targetPath.length || targetPath.length > 4096 || CONTROL.test(targetPath)) throw contractError("INVALID_FILE_PATH", `Invalid destination ${kind} path`);
      if (!pattern.test(targetPath)) throw contractError("INVALID_EXTENSION", `The ${kind} path must end with ${defaultExtension}`);
      return targetPath;
    }
    if (!defaultDirectory) throw contractError("TARGET_NOT_READY", `The ${kind} folder is unknown`);
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    return `${defaultDirectory}/${defaultPrefix}-${timestamp}${defaultExtension}`;
  }

  /**
   * Where a capture with no explicit name goes (usage.md "Where captures are saved"; user-home-persistence.md U6): the Camera
   * folder inside the person's Pictures (photos) or Videos (videos) folder, both from the shared resolver
   * (FileManagerRpc.getUserDirectories), so a renamed Pictures folder is followed and nothing lands in bare home.
   * Asked on every capture, so a folder changed while the window is open is honoured. Returned as "~/..." inside home.
   */
  async defaultFolder(kind) {
    const dirs = await this.host.rpc("FileManagerRpc.getUserDirectories", {});
    this.userDirs = dirs;
    const home = String(dirs?.home || "").replace(/\/+$/u, "");
    const folder = String((kind === "photo" ? dirs?.pictures : dirs?.videos) || "").replace(/\/+$/u, "");
    if (!home.startsWith("/") || !folder.startsWith("/") || folder === home || home.startsWith(`${folder}/`)) {
      throw contractError("TARGET_NOT_READY", `The ${kind === "photo" ? "Pictures" : "Videos"} folder is unknown`);
    }
    const base = folder.startsWith(`${home}/`) ? `~${folder.slice(home.length)}` : folder;
    return `${base}/Camera`;
  }

  validatePhotoPath(targetPath, defaultDirectory = null) {
    if (targetPath != null && !/\.(jpe?g|png)$/iu.test(String(targetPath))) {
      if (typeof targetPath !== "string" || !targetPath.length || targetPath.length > 4096 || CONTROL.test(targetPath)) throw contractError("INVALID_FILE_PATH", "Invalid destination photo path");
      throw contractError("INVALID_EXTENSION", "Photo path must end with .jpg or .png");
    }
    return this.validatePath(targetPath, { kind: "photo", pattern: /\.(jpe?g|png)$/iu, defaultDirectory, defaultPrefix: "Photo", defaultExtension: ".jpg" });
  }

  validateVideoPath(targetPath, defaultDirectory = null) {
    return this.validatePath(targetPath, { kind: "video", pattern: /\.webm$/iu, defaultDirectory, defaultPrefix: "Video", defaultExtension: ".webm" });
  }

  /**
   * Advisory early check: a taken explicit name fails before any frame is captured or recording starts. It is NOT the
   * authority: any failure to look is ignored, and the save itself uses createOnly, which publishes with an atomic no-replace link.
   */
  async adviseFree(filePath) {
    let exists = false;
    try { await this.host.rpc("FileManagerRpc.getFileMetadata", { filePath }); exists = true; } catch { /* absent or unreadable: createOnly decides */ }
    if (exists) throw contractError("FILE_EXISTS", "The destination already exists; choose a new file name");
  }

  /** "~/..." as an absolute path, for services that take real paths (the clipboard). */
  async absolutePath(filePath) {
    if (!String(filePath).startsWith("~")) return filePath;
    if (!this.userDirs) this.userDirs = await this.host.rpc("FileManagerRpc.getUserDirectories", {});
    const home = String(this.userDirs?.home || "").replace(/\/+$/u, "");
    if (!home.startsWith("/")) throw contractError("TARGET_NOT_READY", "The home folder is unknown");
    return `${home}${String(filePath).slice(1)}`;
  }

  // ---- devices and preview ----------------------------------------------------------------------------------------------------
  async listCameras() {
    return (await this.host.mediaDevices().enumerateDevices()).filter(isCameraInput);
  }

  async loadDevices() {
    this.live();
    const devices = await this.listCameras();
    this.devices = devices;
    this.host.deviceOptions?.(devices, this.selectedDeviceId);
    this.notify();
    return { deviceIds: devices.map(device => device.deviceId) };
  }

  /** The remembered camera, by ID, then by name, when it is connected. */
  preferredListed(devices) {
    const cameras = devices.filter(device => isCameraInput(device) && device.deviceId);
    const preferred = this.preferredDevice;
    return (preferred?.id && cameras.find(device => device.deviceId === preferred.id))
      || (preferred?.label && cameras.find(device => cameraLabel(device) === preferred.label)) || null;
  }

  /** The camera to open: the remembered one, else the first real camera. */
  pickDevice(devices) {
    return this.preferredListed(devices) || devices.find(device => isCameraInput(device) && device.deviceId) || null;
  }

  videoConstraints(deviceId) {
    const size = RESOLUTIONS[this.settings.resolution] || RESOLUTIONS.auto;
    const video = { width: { ideal: size.width }, height: { ideal: size.height } };
    if (deviceId) video.deviceId = { exact: deviceId };
    return video;
  }

  /**
   * getUserMedia with a deadline: a camera that never answers must not leave the window at "Starting camera…". A
   * stream that arrives after the deadline is turned off again.
   */
  async acquire(constraints) {
    const request = this.host.mediaDevices().getUserMedia(constraints);
    let timer;
    const expired = new Promise((_, reject) => {
      timer = setTimeout(() => {
        request.then(stream => this.turnOff(stream), () => { /* it failed late: nothing to release */ });
        reject(contractError("CAMERA_OPEN_TIMEOUT", "The camera did not answer"));
      }, this.host.openTimeoutMs ?? 10_000);
    });
    try { return await Promise.race([request, expired]); } finally { clearTimeout(timer); }
  }

  /**
   * A camera can stop sending while its track still says "live" (a phone whose screen went off or that left the
   * network). The picture then freezes without any event. After a few seconds without a new picture the
   * recording so far is saved, and the camera is reopened once if it is still connected.
   */
  watchPicture(stream) {
    this.stopPictureWatch();
    const limit = this.host.stallTimeoutMs ?? 5000;
    let seen = null;
    let since = Date.now();
    this.pictureWatch = setInterval(() => {
      if (this.stream !== stream || this.destroyed) return this.stopPictureWatch();
      const count = this.host.frameCount?.() ?? null;
      if (count === null || count !== seen) { seen = count; since = Date.now(); return; }
      if (Date.now() - since < limit) return;
      this.stopPictureWatch();
      this.pictureStopped(stream).catch(error => this.log?.warn?.("Camera recovery failed", { code: error?.code, message: error?.message }));
    }, Math.max(5, Math.min(1000, limit / 4)));
    this.pictureWatch.unref?.();
  }

  stopPictureWatch() {
    clearInterval(this.pictureWatch);
    this.pictureWatch = null;
  }

  async pictureStopped(stream) {
    const deviceId = this.selectedDeviceId;
    this.log?.warn?.("The camera stopped sending a picture", { deviceId });
    if (this.isRecording() || this.writer) await this.stopAndSave().catch(error => this.log?.warn?.("Recording not saved after the picture stopped", { code: error?.code }));
    if (this.stream !== stream || this.destroyed) return;
    const connected = await this.listCameras().then(devices => devices.some(device => device.deviceId === deviceId), () => false);
    if (this.stream !== stream || this.destroyed) return;
    if (connected) { await this.startCamera(deviceId); return; }
    this.releaseStream();
    this.setError({ code: "CAMERA_DISCONNECTED" });
  }

  /** Turns a camera off; one that has shown no picture yet only after its first one (CameraCloser). */
  turnOff(stream) {
    if (!this.host.closer) { stream?.getTracks().forEach(track => track.stop()); return; }
    this.host.closer.close(stream).catch(error => this.log?.warn?.("Camera could not be turned off", { message: error?.message }));
  }

  releaseStream() {
    this.stopPictureWatch();
    this.turnOff(this.stream);
    this.stream = null;
    if (this.host.video) this.host.video.srcObject = null;
  }

  /**
   * Open the preview when the window opens: the remembered camera if it is still there, else the first real camera.
   * Listing first lets the first getUserMedia go straight to the right device (no screen cast, no second open).
   */
  async open() {
    this.live();
    this.watchDevices();
    let devices = [];
    try { devices = await this.listCameras(); } catch (error) { this.log?.warn?.("Camera listing before open failed", { message: error?.message }); }
    const target = this.pickDevice(devices);
    // No listed device yet (no prior grant): open the default, then look again below.
    const result = await this.startCamera(target?.deviceId || undefined);
    await this.loadDevices().catch(error => this.log?.warn?.("Camera device listing failed", { message: error?.message }));
    if (!target && !result.superseded) {
      const better = this.pickDevice(this.devices);
      const current = this.devices.find(device => device.deviceId === this.selectedDeviceId);
      if (better && better.deviceId !== this.selectedDeviceId && (!result.ready || !current)) return this.startCamera(better.deviceId);
    }
    if (!result.ready && !result.superseded && !this.devices.length && !this.error) this.setError({ code: "NO_CAMERA" });
    return result;
  }

  setError(error) {
    this.error = describeCameraError(error);
    this.say(this.t(this.error.message));
    this.notify();
  }

  /**
   * A device was plugged in or removed (also the phone camera starting): refresh, and open one if there is no preview.
   * After the camera in use went away, only that camera opens by itself again: turning on another one unasked
   * would film the person from somewhere they did not choose.
   */
  watchDevices() {
    if (this.deviceWatch) return;
    const media = this.host.mediaDevices?.();
    if (!media?.addEventListener) return;
    const handler = async () => {
      if (this.destroyed) return;
      try {
        await this.loadDevices();
        if (this.cameraReady() || this.opening || this.isRecording() || !this.devices.length) return;
        if (this.error?.code === "CAMERA_DISCONNECTED" && !this.preferredListed(this.devices)) return;
        await this.open();
      } catch (error) { this.log?.warn?.("Camera device change handling failed", { message: error?.message }); }
    };
    media.addEventListener("devicechange", handler);
    this.deviceWatch = () => media.removeEventListener?.("devicechange", handler);
  }

  async startCamera(deviceId, { retry = true } = {}) {
    this.live();
    const token = ++this.startToken;   // the newest request wins; an older one that resolves later must release its stream
    if (!this.pendingSave && (this.isRecording() || this.writer)) this.discardRecording();
    this.releaseStream();
    this.selectedDeviceId = null;
    this.selectedLabel = null;
    this.opening = true;
    this.openingDeviceId = deviceId || null;
    this.error = null;
    this.notify();
    const superseded = () => ({ ready: false, deviceId: null, superseded: !this.destroyed });
    for (let attempt = 1; ; attempt += 1) {
      let stream = null;
      try {
        stream = await this.acquire({ video: this.videoConstraints(deviceId), audio: false });
        if (token !== this.startToken || this.destroyed) {     // a newer request won the race, or the window closed while the prompt was open
          this.turnOff(stream);
          return superseded();
        }
        this.stream = stream;
        const track = stream.getVideoTracks()[0];
        if (track) {
          track.addEventListener?.("ended", () => {
            if (this.stream !== stream) return;
            this.setError({ code: "CAMERA_DISCONNECTED" });
            // what was recorded is already on disk: keep it
            if (this.isRecording() || this.writer) this.stopAndSave().catch(() => {});
          }, { once: true });
        }
        if (this.host.video) this.host.video.srcObject = stream;
        this.host.play?.();
        if (!await this.waitForPreview(token)) return superseded();
        this.host.closer?.markStarted(stream);
        this.selectedDeviceId = deviceId || track?.getSettings?.().deviceId || null;
        this.selectedLabel = cameraLabel(track) || cameraLabel(this.devices.find(device => device.deviceId === this.selectedDeviceId)) || null;
        if (this.selectedDeviceId || this.selectedLabel) this.preferredDevice = { id: this.selectedDeviceId, label: this.selectedLabel };
        this.opening = false;
        this.host.deviceOptions?.(this.devices, this.selectedDeviceId);
        this.say(this.selectedLabel || this.t("Camera ready"));
        this.watchPicture(stream);
        this.notify();
        return { ready: this.cameraReady(), deviceId: this.selectedDeviceId };
      } catch (error) {
        if (token !== this.startToken || this.destroyed) {    // a stale failure must not overwrite a newer request's state
          this.turnOff(stream);
          return superseded();
        }
        this.releaseStream();
        // Transient failures are retried before the person is asked to do anything (seen on a test laptop):
        //  - a camera that opens but sends no frame is reopened once;
        //  - right after a stream on the same device stops (a resolution change, a camera switch, the window reopened),
        //    WebKit's PipeWire capture refuses the device for a moment with OverconstrainedError("deviceId"), or the
        //    device reports busy: wait a little and try twice more.
        const noFrame = error?.code === "CAMERA_NOT_READY";
        const busy = ["OverconstrainedError", "NotReadableError", "AbortError", "TrackStartError"].includes(error?.name);
        if (retry && ((noFrame && attempt < 2) || (busy && attempt < 3))) {
          this.log?.warn?.(`Camera open attempt ${attempt} failed (${error?.code || error?.name}); retrying`, { deviceId: deviceId || null });
          if (busy) await new Promise(resolve => setTimeout(resolve, this.host.retryDelayMs ?? 500 * attempt));
          if (token !== this.startToken || this.destroyed) return superseded();
          continue;
        }
        this.selectedDeviceId = null;
        this.selectedLabel = null;
        this.opening = false;
        this.log?.warn?.(`Camera unavailable: ${error?.name || ""} ${error?.code || ""} ${error?.message || ""}`, { deviceId: deviceId || null });
        this.setError(error);
        return { ready: false, deviceId: null };
      }
    }
  }

  async selectDevice(deviceId) {
    this.live();
    if (typeof deviceId !== "string" || !deviceId) throw contractError("CAMERA_DEVICE_NOT_FOUND", "A current video-input device ID is required");
    const devices = await this.listCameras();
    if (!devices.some(device => device.deviceId === deviceId)) throw contractError("CAMERA_DEVICE_NOT_FOUND", "Requested camera is no longer discovered");
    const result = await this.startCamera(deviceId);
    if (result.superseded) throw contractError("CAMERA_SUPERSEDED", "A newer camera request replaced this one");
    if (!result.ready) throw contractError("CAMERA_UNAVAILABLE", "Requested camera did not become ready");
    return result;
  }

  /** Try again: reopen the current camera, or pick one as on open. */
  async restart() {
    this.live();
    const result = this.selectedDeviceId ? await this.startCamera(this.selectedDeviceId) : await this.open();
    if (result.superseded) throw contractError("CAMERA_SUPERSEDED", "A newer camera request replaced this one");
    if (!result.ready) throw contractError(this.error?.code || "CAMERA_UNAVAILABLE", this.error?.message || "The camera did not become ready");
    return { ready: true, deviceId: this.selectedDeviceId };
  }

  /** The next camera in the list (the switch-camera button and C key). */
  async nextDevice() {
    this.live();
    const devices = await this.listCameras();
    if (!devices.length) throw contractError("CAMERA_DEVICE_NOT_FOUND", "No camera is connected");
    // Also while a camera is still opening, or failed to: go on from that one, not back to it.
    const index = devices.findIndex(device => device.deviceId === (this.selectedDeviceId || this.openingDeviceId));
    return this.selectDevice(devices[(index + 1) % devices.length].deviceId);
  }

  // ---- photo ------------------------------------------------------------------------------------------------------------------
  async capturePhotoBytes() {
    const video = this.host.video;
    if (!this.cameraReady() || !video?.videoWidth || !video?.videoHeight) throw contractError("CAMERA_NOT_READY", "Camera preview is not ready");
    const canvas = this.host.createCanvas();
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const context = canvas.getContext("2d");
    if (!context) throw contractError("CAMERA_CAPTURE_FAILED", "Camera capture is unavailable");
    context.drawImage(video, 0, 0);
    this.host.flash?.("photo");
    const blob = await new Promise((resolve, reject) => {
      canvas.toBlob(result => (!result || !result.size ? reject(contractError("CAMERA_CAPTURE_FAILED", "Camera did not produce a photo")) : resolve(result)), "image/jpeg", 0.94);
    });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (bytes.length > MAX_PHOTO_BYTES) throw contractError("PHOTO_TOO_LARGE", "Photo exceeds maximum byte limit");
    return { bytes, blob, width: video.videoWidth, height: video.videoHeight };
  }

  /**
   * Every capture is written createOnly: the file service publishes it atomically and refuses to replace anything that exists.
   * A generated (timestamp) name that collides gets a numeric suffix; an explicit name never does, it fails with FILE_EXISTS.
   */
  async writeVerified(filePath, bytes, failureCode, failureMessage, { generated = false } = {}) {
    const expectedSha256 = await digestBytes(bytes);
    const contentBase64 = base64Bytes(bytes);
    const candidates = this.nameCandidates(filePath, generated);
    let written, finalPath;
    for (const candidate of candidates) {
      try {
        written = await this.host.rpc("FileManagerRpc.writeFileVerified", { filePath: candidate, contentBase64, expectedSha256, createOnly: true });
        finalPath = candidate;
        break;
      } catch (error) {
        if (error?.code === "FILE_EXISTS" || /already exists/iu.test(String(error?.message))) {
          if (candidate === candidates.at(-1)) throw contractError("FILE_EXISTS", "The destination already exists; choose a new file name");
          continue;
        }
        throw error;
      }
    }
    if (written?.success !== true || written.sha256 !== expectedSha256) throw contractError(failureCode, failureMessage);
    return { filePath: finalPath, sha256: written.sha256, bytes: written.bytes ?? bytes.length };
  }

  remember(kind, saved, blob) {
    this.lastBlob = blob || null;
    this.lastCapture = { kind, filePath: text(saved.filePath, 4096), sha256: saved.sha256, bytes: saved.bytes, at: Date.now() };
    this.recent = [{ kind, filePath: this.lastCapture.filePath, bytes: saved.bytes, at: this.lastCapture.at }, ...this.recent.filter(item => item.filePath !== this.lastCapture.filePath)].slice(0, RECENT_LIMIT);
    this.host.thumbnail?.({ kind, filePath: this.lastCapture.filePath, blob });
  }

  /** Count down before a timed photo. Cancel (Escape, or the shutter again) rejects with CAPTURE_CANCELLED. */
  runCountdown(seconds) {
    return new Promise((resolve, reject) => {
      let left = seconds;
      let timer = null;
      const finish = (error) => {
        clearTimeout(timer);
        this.countdown = 0;
        this.countdownCancel = null;
        this.notify();
        if (error) reject(error); else resolve();
      };
      this.countdownCancel = () => finish(contractError("CAPTURE_CANCELLED", "The timed photo was cancelled"));
      const step = () => {
        if (this.destroyed) return finish(contractError("STALE_TARGET", "The Camera window was closed"));
        if (left <= 0) return finish();
        this.countdown = left;
        this.host.tick?.(left);
        this.notify();
        left -= 1;
        timer = setTimeout(step, this.host.countdownStepMs ?? 1000);
      };
      step();
    });
  }

  cancelCountdown() {
    if (!this.countdownCancel) return { cancelled: false };
    this.countdownCancel();
    return { cancelled: true };
  }

  async takePhoto(options = {}) {
    const interactive = this.consumeHumanGesture();
    try {
      this.requireReady();
      if (this.countdownCancel) throw contractError("CAPTURE_IN_PROGRESS", "A timed photo is already counting down");
      const explicit = typeof options === "string" ? options : options?.filePath;
      const filePath = this.validatePhotoPath(explicit, explicit == null ? await this.defaultFolder("photo") : null);
      if (explicit != null) await this.adviseFree(filePath);
      const delay = Math.min(Math.max(Math.trunc(Number(options?.delaySeconds) || 0), 0), MAX_DELAY_SECONDS);
      if (delay > 0) { await this.runCountdown(delay); this.requireReady(); }
      const { bytes, blob, width, height } = await this.capturePhotoBytes();
      const saved = await this.writeVerified(filePath, bytes, "PHOTO_SAVE_FAILED", "Durable photo verification failed", { generated: explicit == null });
      this.remember("photo", saved, blob);
      if (interactive) this.host.captured?.({ kind: "photo", blob, name: pathBasename(saved.filePath) });
      this.say(this.t("Photo saved to {name}.").replace("{name}", pathBasename(saved.filePath)));
      this.notify();
      return { ...saved, width, height, deviceId: this.selectedDeviceId };
    } catch (error) {
      if (error?.code === "CAPTURE_CANCELLED") this.say(this.t("Timer cancelled."));
      else this.say(error?.code === "CAMERA_NOT_READY" ? this.t("Camera preview is not ready.") : `${this.t("Photo capture failed")}: ${error.message}`);
      throw error;
    }
  }

  // ---- recording --------------------------------------------------------------------------------------------------------------
  /** What a failed recording write means for the person; running out of disk says what to do. */
  saveFailureMessage(error) {
    if (error?.code === "NO_SPACE") return this.t("Not enough free disk space to save the video. Free some space, then record again.");
    if (error?.code === "WRITE_TOO_SLOW") return this.t("The disk could not keep up with the recording.");
    return `${this.t("Recording stopped with error")}: ${error?.message}`;
  }

  /** Throw away the running recording and its partial upload (a camera switch, or the window closing). */
  discardRecording() {
    if (this.recorder) {
      try { this.recorder.onstop = null; this.recorder.onerror = null; this.recorder.ondataavailable = null; if (this.recorder.state === "recording") this.recorder.stop(); } catch { /* the recorder is being discarded */ }
      this.recorder = null;
      this.host.recordingUi?.(false);
    }
    const writer = this.writer;
    this.writer = null;
    this.recordingTarget = null;
    writer?.abort().catch(() => {});
  }

  /**
   * The destination is chosen and its chunked upload opened BEFORE the recorder starts, so a full disk fails up front
   * and every chunk the recorder produces goes straight to disk.
   */
  async startRecording(options = {}) {
    this.requireReady();
    if (this.isRecording() || this.writer || this.pendingSave) throw contractError("ALREADY_RECORDING", "Recording is already in progress");
    const explicit = options?.filePath;
    const filePath = this.validateVideoPath(explicit, explicit == null ? await this.defaultFolder("video") : null);
    const writer = new ChunkedFileWriter({
      rpc: (method, params) => this.host.rpc(method, params), filePath, maxBytes: this.maxRecordingBytes,
      ...(this.host.pieceBytes ? { pieceBytes: this.host.pieceBytes } : {}),
      onError: error => this.recordingWriteFailed(writer, error)
    });
    try { await writer.open(); }
    catch (error) {
      this.say(error?.code === "NO_SPACE" ? this.t("Not enough free disk space to record. Free some space, then try again.") : `${this.t("Recording unavailable")}: ${error.message}`);
      throw error;
    }
    if (this.destroyed || !this.cameraReady() || this.isRecording() || this.writer) { await writer.abort(); this.requireReady(); throw contractError("ALREADY_RECORDING", "Recording is already in progress"); }
    this.writer = writer;
    this.recordingTarget = { filePath, generated: explicit == null };
    this.recorded = [];
    this.recordedBytes = 0;
    this.limitReached = false;
    return new Promise((resolve, reject) => {
      try {
        this.recorder = new this.host.MediaRecorder(this.stream, { mimeType: "video/webm", videoBitsPerSecond: 1_500_000 });
        this.recorder.ondataavailable = event => {
          if (!event.data?.size || this.writer !== writer) return;
          if (this.recordedBytes + event.data.size > this.maxRecordingBytes) {
            this.limitReached = true;                         // the excess chunk is dropped; what came before is saved
            this.stopAndSave().catch(() => {});
            return;
          }
          this.recordedBytes += event.data.size;
          // only a short clip is kept in memory (thumbnail, download if saving fails); a long one lives on disk only
          if (this.recorded) { if (this.recordedBytes <= RETAIN_PREVIEW_BYTES) this.recorded.push(event.data); else this.recorded = null; }
          writer.push(event.data);
        };
        this.recorder.onerror = error => {
          this.host.recordingUi?.(false);
          this.say(this.t("Recording failed."));
          this._recordingStopReject?.(error);
        };
        this.recorder.onstart = () => {
          this.recordingStartedAt = Date.now();
          this.host.recordingUi?.(true);
          this.say(this.t("Recording…"));
          this.notify();
          resolve({ recording: true });
        };
        this.recorder.start(100);
        if (this.recorder.state === "recording") {
          this.recordingStartedAt ||= Date.now();
          this.host.recordingUi?.(true);
          resolve({ recording: true });
        }
      } catch (error) {
        this.discardRecording();
        this.say(`${this.t("Recording unavailable")}: ${error.message}`);
        reject(error);
      }
    });
  }

  /** The disk write failed while recording (no space, too slow): stop now; the save reports the failure. */
  recordingWriteFailed(writer, error) {
    if (this.writer !== writer) return;
    this.log?.warn?.("Recording write failed", { code: error?.code, message: error?.message });
    this.say(this.saveFailureMessage(error));
    this.stopAndSave().catch(() => {});
  }

  /** Stop the recorder; resolves once its last chunk has been handed to the writer. */
  stopRecording() {
    return new Promise((resolve, reject) => {
      const done = () => resolve({ bytes: this.recordedBytes, blob: this.recorded?.length ? new Blob(this.recorded, { type: "video/webm" }) : null });
      if (!this.recorder || this.recorder.state !== "recording") { done(); return; }
      this._recordingStopReject = reject;
      this.recorder.onstop = () => {
        this.host.recordingUi?.(false);
        this.recordingStartedAt = null;
        done();
        this.notify();
      };
      try { this.recorder.stop(); }
      catch (error) { this.host.recordingUi?.(false); reject(error); }
    });
  }

  /** "~/Videos/a.webm", then -2 … -6 for a generated (timestamp) name; an explicit name has no alternatives. */
  nameCandidates(filePath, generated) {
    const candidates = [filePath];
    if (generated) { const dot = filePath.lastIndexOf("."); for (let n = 2; n <= 6; n++) candidates.push(`${filePath.slice(0, dot)}-${n}${filePath.slice(dot)}`); }
    return candidates;
  }

  /** Finish the upload under the first free name; the file service publishes it atomically and never replaces anything. */
  async publishRecording(writer, filePath, generated, expectedBytes) {
    const candidates = this.nameCandidates(filePath, generated);
    for (const candidate of candidates) {
      let reply;
      try { reply = await writer.finish({ filePath: candidate, expectedBytes }); }
      catch (error) {
        if (error?.code === "FILE_EXISTS" || /already exists/iu.test(String(error?.message))) {
          if (candidate === candidates.at(-1)) throw contractError("FILE_EXISTS", "The destination already exists; choose a new file name");
          continue;
        }
        throw error;
      }
      if (reply?.success !== true || !/^sha256:[a-f0-9]{64}$/u.test(String(reply.sha256)) || reply.bytes !== expectedBytes) throw contractError("VIDEO_SAVE_FAILED", "Durable video verification failed");
      return { filePath: candidate, sha256: reply.sha256, bytes: reply.bytes };
    }
    throw contractError("VIDEO_SAVE_FAILED", "Durable video verification failed");
  }

  /**
   * Stop the active recording and persist it: the rest of its upload is sent (with progress) and published. A second stop
   * request while that runs joins it. If persisting fails the upload is removed and a short clip is still offered to the
   * human as a download.
   */
  async stopAndSave(options = {}) {
    if (this.pendingSave) return this.pendingSave;
    const interactive = this.consumeHumanGesture();
    this.live();
    if (!this.isRecording() && !this.writer) throw contractError("NOT_RECORDING", "There is no recording in progress");
    const explicit = options?.filePath;
    const filePath = explicit != null ? this.validateVideoPath(explicit) : this.recordingTarget?.filePath;
    const generated = explicit == null && this.recordingTarget?.generated !== false;
    this.pendingSave = this.saveRecording({ interactive, filePath, generated });
    try { return await this.pendingSave; } finally { this.pendingSave = null; }
  }

  async saveRecording({ interactive, filePath, generated }) {
    const writer = this.writer;
    let blob = null;
    try {
      const stopped = await this.stopRecording();
      blob = stopped.blob;
      if (!stopped.bytes) throw contractError("RECORDING_EMPTY", "Recording produced no video data");
      if (!writer) throw contractError("VIDEO_SAVE_FAILED", "The recording has no open file");
      const report = ({ sentBytes, totalBytes }) => {
        this.saving = { sentBytes, totalBytes };
        const percent = totalBytes ? Math.min(100, Math.floor((sentBytes / totalBytes) * 100)) : 100;
        this.say(this.t("Saving video… {percent}%").replace("{percent}", String(percent)));
        this.notify();
      };
      writer.onProgress = report;
      report({ sentBytes: writer.sentBytes, totalBytes: writer.totalBytes });
      const saved = await this.publishRecording(writer, filePath, generated, stopped.bytes);
      this.writer = null;
      this.recordingTarget = null;
      this.remember("video", saved, blob?.size ? blob : null);
      if (interactive && blob?.size) this.host.captured?.({ kind: "video", blob, name: pathBasename(saved.filePath) });
      this.say((this.limitReached ? this.t("Maximum length reached. Video saved to {name}.") : this.t("Video saved to {name}.")).replace("{name}", pathBasename(saved.filePath)));
      return { ...saved, limitReached: this.limitReached, deviceId: this.selectedDeviceId };
    } catch (error) {
      if (this.writer === writer) { this.writer = null; this.recordingTarget = null; }
      await writer?.abort();
      this.lastBlob = blob?.size ? blob : null;
      if (blob?.size && error?.code !== "RECORDING_EMPTY") {
        if (interactive) this.host.captured?.({ kind: "video-unsaved", blob, name: pathBasename(filePath) });
        this.say(`${this.saveFailureMessage(error)} ${this.t("Video download requested.")}`);
      } else this.say(error?.code === "RECORDING_EMPTY" ? this.t("Recording produced no video data.") : this.saveFailureMessage(error));
      throw error;
    } finally {
      this.saving = null;
      this.notify();
    }
  }

  async toggleRecording() {
    this.live();
    if (this.isRecording() || this.writer || this.pendingSave) return { recording: false, ...(await this.stopAndSave()) };
    this.consumeHumanGesture();
    try { return await this.startRecording(); }
    catch (error) {
      this.host.recordingUi?.(false);
      if (error?.code !== "NO_SPACE") this.say(`${this.t("Recording unavailable")}: ${error.message}`);   // the full-disk message stays
      throw error;
    }
  }

  async recordVideo(options = {}) {
    this.requireReady();
    const requested = Number(typeof options === "number" ? options : options?.durationMs);
    const durationMs = Math.min(Math.max(Number.isFinite(requested) && requested > 0 ? requested : DEFAULT_RECORDING_DURATION_MS, 100), MAX_RECORDING_DURATION_MS);
    const explicit = typeof options === "object" ? options?.filePath : null;
    if (explicit != null) await this.adviseFree(this.validateVideoPath(explicit));   // before recording, so a taken name costs nothing
    await this.startRecording({ filePath: explicit ?? undefined });
    await new Promise(resolve => setTimeout(resolve, durationMs));
    if (this.destroyed) throw contractError("STALE_TARGET", "The Camera window was closed during recording");
    const result = await this.stopAndSave({ filePath: explicit ?? undefined });
    return { ...result, durationMs };
  }

  // ---- gallery ----------------------------------------------------------------------------------------------------------------
  /** A capture made in this app: the given one (must be in the recent list) or the newest. */
  galleryItem(filePath) {
    this.live();
    const item = filePath == null ? this.recent[0] : this.recent.find(entry => entry.filePath === filePath);
    if (!item) throw contractError(filePath == null ? "NO_CAPTURE" : "CAPTURE_NOT_FOUND", filePath == null ? "No photo or video has been taken yet" : "That file is not one of this app's recent captures");
    return item;
  }

  /** Drop captures that were deleted or moved outside the app, so the gallery never shows a dead entry. */
  async pruneRecent() {
    const checks = await Promise.all(this.recent.map(async item => {
      try { await this.host.rpc("FileManagerRpc.getFileMetadata", { filePath: item.filePath }); return true; }
      catch (error) { return !/not found|ENOENT/iu.test(String(error?.message || error?.code || "")); }   // only a confirmed absence removes it
    }));
    const before = this.recent.length;
    this.recent = this.recent.filter((_item, index) => checks[index]);
    if (this.recent.length !== before) {
      if (this.lastCapture && !this.recent.some(item => item.filePath === this.lastCapture.filePath)) { this.lastCapture = null; this.lastBlob = null; }
      this.notify();
    }
    return { removed: before - this.recent.length };
  }

  async openCapture(filePath) {
    const item = this.galleryItem(filePath);
    await this.host.rpc("DesktopAppRegistryRpc.openFile", { filePath: item.filePath });
    return { opened: true, filePath: item.filePath, kind: item.kind };
  }

  async copyCapture(filePath) {
    const item = this.galleryItem(filePath);
    const absolute = await this.absolutePath(item.filePath);
    const reply = await this.host.rpc("ClipboardRpc.write", item.kind === "photo" ? { imagePath: absolute } : { filePaths: [absolute] });
    if (reply && reply.ok === false) throw contractError(reply.code || "CLIPBOARD_FAILED", reply.error || "Could not copy");
    this.say(this.t("Copied. Paste it into a chat, an email or Files."));
    return { copied: true, filePath: item.filePath, kind: item.kind };
  }

  async showInFiles(filePath) {
    const item = this.galleryItem(filePath);
    const folder = item.filePath.slice(0, item.filePath.lastIndexOf("/")) || "~";
    await this.host.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Files", filePath: folder });
    return { shown: true, folder };
  }

  async trashCapture(filePath) {
    const item = this.galleryItem(filePath);
    const reply = await this.host.rpc("FileManagerRpc.trashPaths", { paths: [item.filePath] });
    if (reply?.success !== true) throw contractError("TRASH_FAILED", "The file could not be moved to the Trash");
    this.recent = this.recent.filter(entry => entry.filePath !== item.filePath);
    if (this.lastCapture?.filePath === item.filePath) { this.lastCapture = null; this.lastBlob = null; }
    this.host.forget?.(item.filePath);
    this.say(this.t("Moved to the Trash."));
    this.notify();
    return { trashed: true, filePath: item.filePath };
  }

  destroy() {
    this.destroyed = true;
    this.startToken += 1;
    this.countdownCancel?.();
    this.deviceWatch?.();
    this.deviceWatch = null;
    this.stopPictureWatch();
    if (!this.pendingSave) this.discardRecording();   // a save already under way finishes on its own
    this.turnOff(this.stream);
    this.stream = null;
    this.lastBlob = null;
    this.listeners.clear();
  }
}
