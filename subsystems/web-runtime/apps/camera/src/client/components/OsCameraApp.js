import { OsAppShellBase, command, state, escapeHtml } from "@appmage/app-sdk";
import { CameraModel, RESOLUTIONS, TIMER_CHOICES, isAbsent, isCameraInput, pathBasename } from "../CameraModel.js";
import { CameraCloser } from "@appmage/app-sdk";

const empty = { type: "object", additionalProperties: false };
const pathProp = { type: "string", maxLength: 4096 };

const selectDeviceSchema = {
  type: "object",
  properties: { deviceId: { type: "string", maxLength: 256 } },
  required: ["deviceId"],
  additionalProperties: false
};
const photoSchema = { type: "object", properties: { filePath: pathProp, delaySeconds: { type: "integer", minimum: 0, maximum: 10 } }, additionalProperties: false };
const recordSchema = {
  type: "object",
  properties: { filePath: pathProp, durationMs: { type: "integer", minimum: 100, maximum: 20000 } },
  additionalProperties: false
};
const settingsSchema = {
  type: "object",
  properties: {
    mode: { type: "string", enum: ["photo", "video"] },
    timerSeconds: { type: "integer", enum: [0, 3, 10] },
    mirror: { type: "boolean" },
    grid: { type: "boolean" },
    resolution: { type: "string", enum: ["auto", "480p", "720p", "1080p", "1440p", "2160p"] },
    shutterSound: { type: "boolean" }
  },
  additionalProperties: false
};
const captureSchema = { type: "object", properties: { filePath: pathProp }, additionalProperties: false };

/** FileManagerRpc.getFileDigest reads at most this much; a longer recording is confirmed by its size on disk. */
const DIGEST_READ_LIMIT = 32 * 1024 * 1024;

/**
 * Independent on-disk confirmation shared by photo and video: the file's digest and size must match what was written.
 * A recording too large for the digest read is checked by size; its digest was already read back by the file service
 * when the upload was published.
 */
async function verifyStored(domain, result) {
  if (!result?.filePath || !(result.sha256 || result.partial) || !result?.bytes) return { passed: false, reason: "MISSING_RESULT_FIELDS" };
  if (result.bytes > DIGEST_READ_LIMIT || !result.sha256) {
    try {
      const meta = await domain.host.rpc("FileManagerRpc.getFileMetadata", { filePath: result.filePath });
      return { passed: meta?.size === result.bytes && !meta?.isDirectory, filePath: result.filePath, fileBytes: meta?.size ?? null, digestCheckedBy: "file-service" };
    } catch (error) {
      return { passed: false, filePath: result.filePath, reason: error?.code || "FILE_METADATA_UNAVAILABLE" };
    }
  }
  try {
    const onDisk = await domain.host.rpc("FileManagerRpc.getFileDigest", { filePath: result.filePath });
    return { passed: Boolean(onDisk?.sha256 === result.sha256 && onDisk?.size === result.bytes), filePath: result.filePath, fileSha256: onDisk?.sha256 || null, fileBytes: onDisk?.size ?? null };
  } catch (error) {
    return { passed: false, filePath: result.filePath, reason: error?.code || "FILE_DIGEST_UNAVAILABLE" };
  }
}

const formatElapsed = ms => {
  const total = Math.floor(ms / 1000);
  const mmss = `${String(Math.floor(total / 60) % 60).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
  return total >= 3600 ? `${Math.floor(total / 3600)}:${mmss}` : mmss;   // recordings are no longer capped at seconds
};
const savePercent = saving => (saving?.totalBytes ? Math.min(100, Math.floor((saving.sentBytes / saving.totalBytes) * 100)) : 100);

export class OsCameraApp extends OsAppShellBase {
  /** Settings, the remembered camera and the recent captures come back on the next opening. */
  static rememberedState = ["cameraPrefs"];
  get cameraPrefs() { return this.model.remembered(); }
  set cameraPrefs(value) { this.model.restoreRemembered(value); }

  readCameraState = state({
    id: "camera.state", private: { none: "cameras, choices and the places of the last pictures, never a picture" }, returns: "others",
    description: "Read preview readiness, any camera error with what to do, selected and discovered cameras, the microphone choice and the microphones found, settings (mode, timer, mirror, grid, resolution, shutter sound), a running countdown, recording progress, its sound (on, remote, muted, none, off or lost) and save progress, a notice the person has not dismissed (such as a full disk), the last saved capture and recent captures",
    inputSchema: empty,
    subscribe: (notify) => this.model.subscribe(notify)
  }, () => this.model.snapshot());

  listDevices = command({
    id: "camera.list-devices", overlaps: true, risk: "read",
    description: "Refresh and list the currently connected cameras (webcams and the AppMage Link phone camera; screen casts are not cameras). Verified by re-enumerating devices.",
    inputSchema: empty,
    verify: async (_payload, result) => {
          const observed = (await this.model.host.mediaDevices().enumerateDevices()).filter(isCameraInput).map(device => device.deviceId);
          return { passed: observed.length === result?.deviceIds?.length && observed.every((id, index) => id === result.deviceIds[index]), deviceIds: observed };
        }
  }, async () => this.model.loadDevices());

  selectDevice = command({
    id: "camera.select-device", overlaps: true, risk: "local-write",
    description: "Select one currently discovered camera for the live preview; it is remembered for the next opening. A running recording is stopped and saved first. Verified by a live track on that device attached to the preview.",
    inputSchema: selectDeviceSchema,
    timeoutMs: 20_000,
    verify: (payload, result) => ({
          passed: this.model.cameraReady() && this.model.selectedDeviceId === payload.deviceId && result?.deviceId === payload.deviceId,
          selectedDeviceId: this.model.selectedDeviceId || null,
          trackState: this.model.stream?.getVideoTracks?.()[0]?.readyState || null
        })
  }, async (payload) => this.model.selectDevice(payload.deviceId));

  nextDevice = command({
    id: "camera.next-device", overlaps: true, risk: "local-write",
    description: "Switch the preview to the next connected camera (the switch-camera button). Verified by a live preview on a camera.",
    inputSchema: empty,
    timeoutMs: 20_000,
    enabled: () => !this.model.isRecording(),
    verify: (_payload, result) => ({ passed: this.model.cameraReady() && this.model.selectedDeviceId === result?.deviceId, selectedDeviceId: this.model.selectedDeviceId || null })
  }, async () => this.model.nextDevice());

  restartCamera = command({
    id: "camera.restart", overlaps: true, risk: "local-write",
    description: "Try again: reopen the current camera, or the remembered or first camera when none is open. Use after camera.state reports an error the person has fixed. Verified by a live preview.",
    inputSchema: empty,
    timeoutMs: 25_000,
    enabled: () => !this.model.isRecording(),
    verify: () => ({ passed: this.model.cameraReady(), selectedDeviceId: this.model.selectedDeviceId || null })
  }, async () => this.model.restart());

  listMicrophones = command({
    id: "camera.list-microphones", overlaps: true, risk: "read", intents: ["list the microphones for videos"],
    description: "Refresh and list the microphones a video can use, and the current choice. Their names are readable only after a microphone was on once in this window, so it may turn one on for a moment. Verified by reading the list back.",
    inputSchema: empty,
    timeoutMs: 15_000,
    verify: (_payload, result) => ({ passed: result?.devices?.length === this.model.sound.snapshot().devices.length, microphones: result?.devices?.length ?? null })
  }, async () => this.model.loadMicrophones());

  selectMicrophone = command({
    id: "camera.select-microphone", overlaps: true, risk: "local-write", intents: ["film with another microphone", "film without sound"],
    description: "Choose the sound of videos: auto (the microphone chosen in Settings, Sound), off (no sound), or the ID of a microphone from camera.list-microphones. Remembered for the next opening; not while recording. Verified by reading the choice back.",
    inputSchema: { type: "object", properties: { microphone: { type: "string", maxLength: 256 } }, required: ["microphone"], additionalProperties: false },
    timeoutMs: 15_000,
    enabled: () => !this.model.isRecording(),
    verify: ({ microphone }) => {
      const { choice, selectedId } = this.model.sound.snapshot();
      return { passed: choice === "device" ? selectedId === microphone : choice === microphone, choice, selectedId };
    }
  }, async ({ microphone }) => this.model.selectMicrophone(microphone));

  dismissNotice = command({
    id: "camera.notice.dismiss", overlaps: true, risk: "local-write",
    description: "Close the notice shown over the preview (camera.state notice). Verified by no notice shown.",
    inputSchema: empty,
    enabled: () => this.model.notice !== null,
    verify: () => ({ passed: this.model.notice === null })
  }, async () => this.model.dismissNotice());

  setSettings = command({
    id: "camera.settings.set", overlaps: true, risk: "local-write",
    description: "Change camera settings: mode (photo or video), timerSeconds (0, 3 or 10, used by the shutter), mirror (preview only), grid (rule-of-thirds lines), resolution (auto, 480p, 720p, 1080p, 1440p, 2160p; reopens the camera) and shutterSound. Remembered between openings. Verified by reading the settings back.",
    inputSchema: settingsSchema,
    timeoutMs: 25_000,
    verify: (payload) => {
          const current = this.model.settings;
          const passed = Object.entries(payload || {}).every(([key, value]) => current[key] === value);
          return { passed, settings: { ...current } };
        }
  }, async (payload) => this.model.setSettings(payload));

  takePhoto = command({
    id: "camera.take-photo", risk: "local-write", paths: { filePath: "write" },
    intents: ["take a photo", "take a selfie"],
    description: "Capture a still photo from the live preview and store it durably (default the Camera folder in Pictures). delaySeconds (0-10) counts down first, as the self-timer does. An explicit filePath ends with .jpg or .png and must not already exist. Confirmed by reading the stored file's digest back.",
    inputSchema: photoSchema,
    enabled: () => this.model.cameraReady() && !this.model.countdown,
    timeoutMs: 30_000,
    verify: async (_payload, result) => verifyStored(this.model, result)
  }, async (payload) => { const { filePath, sha256, bytes, width, height, deviceId } = await this.model.takePhoto(payload); return { filePath, sha256, bytes, width, height, deviceId }; });

  cancelTimer = command({
    id: "camera.timer.cancel", overlaps: true, risk: "local-write",
    description: "Cancel a self-timer countdown before the photo is taken. Verified by no countdown running.",
    inputSchema: empty,
    verify: () => ({ passed: this.model.countdown === 0 })
  }, async () => this.model.cancelCountdown());

  toggleRecording = command({
    id: "camera.recording.toggle", risk: "local-write",
    intents: ["record a video of myself", "film with the camera"], description: "Start recording with sound (see camera.select-microphone) when idle, or stop and store the recording (default the Camera folder in Videos) when one is running; the same action as the record button. The recording is written to disk while it runs, so its length is limited only by free space (when the disk fills up, what was written is kept and the result says partial). Confirmed by recorder state, or on stop by the stored file's digest (its size for a recording over 32 MB).",
    inputSchema: empty,
    enabled: () => this.model.cameraReady() || this.model.isRecording(),
    timeoutMs: 30_000,
    verify: async (_payload, result) => result?.recording === false ? verifyStored(this.model, result) : { passed: result?.recording === true && this.model.isRecording(), recorderState: this.model.recorder?.state || null }
  }, async () => this.model.toggleRecording());

  recordVideo = command({
    id: "camera.record-video", risk: "local-write", paths: { filePath: "write" },
    description: "Record a WebM clip, with sound (see camera.select-microphone), of 100 ms to 20 s from the live preview and store it durably (default the Camera folder in Videos). An explicit filePath must not already exist. If the camera goes away or the disk fills up before the end, what was recorded is saved and the result says endedEarly. Confirmed by reading the stored file's digest back.",
    inputSchema: recordSchema,
    enabled: () => this.model.cameraReady() && !this.model.isRecording(),
    timeoutMs: 30_000,
    verify: async (_payload, result) => verifyStored(this.model, result)
  }, async (payload) => this.model.recordVideo(payload));

  openCapture = command({
    id: "camera.capture.open", risk: "local-write", paths: { filePath: "read" },
    description: "Open a photo or video this app took (the newest when filePath is omitted) in its default app, such as Photos. Verified by the open request being accepted.",
    inputSchema: captureSchema,
    enabled: () => this.model.recent.length > 0,
    verify: (_payload, result) => ({ passed: result?.opened === true, filePath: result?.filePath || null })
  }, async (payload) => this.model.openCapture(payload?.filePath));

  copyCapture = command({
    id: "camera.capture.copy", risk: "local-write", everyday: true, paths: { filePath: "read" },
    description: "Copy a photo (as a picture) or video (as a file) this app took to the clipboard, to paste into a chat, an email or Files; the newest when filePath is omitted. The clipboard reads it back.",
    inputSchema: captureSchema,
    enabled: () => this.model.recent.length > 0,
    verify: (_payload, result) => ({ passed: result?.copied === true, filePath: result?.filePath || null })
  }, async (payload) => this.model.copyCapture(payload?.filePath));

  showCaptureInFiles = command({
    id: "camera.capture.show-in-files", risk: "local-write", paths: { filePath: "read" },
    description: "Show the folder of a photo or video this app took in Files (the newest when filePath is omitted). Verified by the launch request being accepted.",
    inputSchema: captureSchema,
    enabled: () => this.model.recent.length > 0,
    verify: (_payload, result) => ({ passed: result?.shown === true, folder: result?.folder || null })
  }, async (payload) => this.model.showInFiles(payload?.filePath));

  trashCapture = command({
    id: "camera.capture.trash", risk: "local-write", paths: { filePath: "write" },
    description: "Move a photo or video this app took to the Trash (restorable from Files); the newest when filePath is omitted. Verified by the file no longer being at its path.",
    inputSchema: captureSchema,
    enabled: () => this.model.recent.length > 0,
    verify: async (_payload, result) => {
          if (result?.trashed !== true) return { passed: false };
          try { await this.model.host.rpc("FileManagerRpc.getFileMetadata", { filePath: result.filePath }); return { passed: false, reason: "FILE_STILL_PRESENT" }; }
          catch (error) { return isAbsent(error) ? { passed: true, filePath: result.filePath } : { passed: false, reason: "FILE_STATE_UNKNOWN" }; }
        }
  }, async (payload) => this.model.trashCapture(payload?.filePath));

  // The title bar's Camera settings toggle, and the same panels the keys and the gallery button open.
  setPanel = command({
    id: "camera.panel.set", overlaps: true, risk: "local-write", everyday: true,
    description: "Show one panel over the preview: settings (resolution, shutter sound), keys (keyboard shortcuts) or gallery (recent photos and videos); none closes it. Verified by the panel shown.",
    inputSchema: { type: "object", properties: { panel: { type: "string", enum: ["none", "settings", "keys", "gallery"] } }, required: ["panel"], additionalProperties: false },
    verify: (payload) => ({ passed: (this.openPanel || "none") === payload.panel, panel: this.openPanel || "none" })
  }, async ({ panel }) => { this.showPanel(panel === "none" ? null : panel); return { panel: this.openPanel || "none" }; });

  /**
   * The camera menu (each connected camera, then Refresh cameras), in Video mode the microphone menu, and the Camera
   * settings toggle trail the title. The live, recording and saving pills stay on the preview.
   */
  titlebarSpec() {
    const snap = () => this.model.snapshot();
    const name = (device, index) => device.label || this.t("Camera {n}").replace("{n}", String(index + 1));
    return {
      title: { text: () => "Camera" },
      trailing: [
        { id: "camera.device", kind: "menu", icon: "camera-video", showLabel: true, priority: 80,
          label: () => { const s = snap(); const index = s.devices.findIndex(device => device.id === s.selectedDeviceId); return index >= 0 ? name(s.devices[index], index) : "Camera"; },
          items: () => [
            ...snap().devices.map((device, index) => ({ id: device.id, command: "camera.select-device", input: { deviceId: device.id }, label: name(device, index), icon: "camera-video",
              checked: () => this.model.selectedDeviceId === device.id })),
            { id: "refresh", command: "camera.list-devices", label: "Refresh cameras", icon: "arrow-clockwise" }
          ] },
        { id: "camera.microphone", kind: "menu", icon: "mic", showLabel: true, priority: 75,
          hidden: () => this.model.settings.mode !== "video",
          label: () => { const { choice, selectedLabel } = snap().microphone; return choice === "off" ? "No sound" : selectedLabel || "Microphone"; },
          items: () => {
            const { devices } = snap().microphone;
            const row = (id, label, icon) => ({ id, command: "camera.select-microphone", input: { microphone: id }, label, icon,
              checked: () => { const { choice, selectedId } = this.model.sound.snapshot(); return (choice === "device" ? selectedId : choice) === id; } });
            return [
              row("auto", "Microphone from Settings", "mic"),
              ...devices.map((device, index) => row(device.id, device.label || this.t("Microphone {n}").replace("{n}", String(index + 1)), "mic")),
              row("off", "No sound", "mic-mute"),
              { id: "refresh", command: "camera.list-microphones", label: "Refresh microphones", icon: "arrow-clockwise" }
            ];
          } },
        { id: "camera.panel.settings", kind: "toggle", command: "camera.panel.set", input: () => ({ panel: this.openPanel === "settings" ? "none" : "settings" }),
          pressed: () => this.openPanel === "settings", icon: "sliders", label: "Camera settings", priority: 70 }
      ]
    };
  }

  static styles = `${OsAppShellBase.styles}
    .camera-app {
      --cam-danger:#e5484d;
      --cam-live:#30a46c;
      width:100%; height:100%; display:grid; grid-template-rows:1fr auto; background:var(--os-scrim-color, #000); color:var(--os-text-primary,var(--bs-body-color)); container-type:inline-size; overflow:hidden; }
    .camera-app [hidden] { display:none !important; }
    .camera-stage { position:relative; min-height:0; display:grid; place-items:center; overflow:hidden; background:var(--os-scrim-color, #000); }
    .camera-stage video { width:100%; height:100%; object-fit:contain; transition:transform var(--os-motion-duration-base,200ms) var(--os-motion-easing-standard,ease); }
    .camera-app.mirrored .camera-stage video { transform:scaleX(-1); }
    .camera-grid { position:absolute; inset:0; pointer-events:none; background:
      linear-gradient(to right, transparent calc(33.333% - .5px), color-mix(in srgb, var(--os-on-color, #fff) 35%, transparent) calc(33.333% - .5px), color-mix(in srgb, var(--os-on-color, #fff) 35%, transparent) calc(33.333% + .5px), transparent calc(33.333% + .5px), transparent calc(66.666% - .5px), color-mix(in srgb, var(--os-on-color, #fff) 35%, transparent) calc(66.666% - .5px), color-mix(in srgb, var(--os-on-color, #fff) 35%, transparent) calc(66.666% + .5px), transparent calc(66.666% + .5px)),
      linear-gradient(to bottom, transparent calc(33.333% - .5px), color-mix(in srgb, var(--os-on-color, #fff) 35%, transparent) calc(33.333% - .5px), color-mix(in srgb, var(--os-on-color, #fff) 35%, transparent) calc(33.333% + .5px), transparent calc(33.333% + .5px), transparent calc(66.666% - .5px), color-mix(in srgb, var(--os-on-color, #fff) 35%, transparent) calc(66.666% - .5px), color-mix(in srgb, var(--os-on-color, #fff) 35%, transparent) calc(66.666% + .5px), transparent calc(66.666% + .5px)); }
    .camera-flash { position:absolute; inset:0; background:var(--os-on-color, #fff); opacity:0; pointer-events:none; }
    .camera-flash.go { animation:camera-flash var(--os-motion-duration-slow, 380ms) ease-out; }
    @keyframes camera-flash { 0% { opacity:.85; } 100% { opacity:0; } }
    .camera-countdown { position:absolute; inset:0; display:grid; place-items:center; pointer-events:none; font-size:clamp(64px, 22cqi, 180px); font-weight:700; color:var(--os-on-color, #fff); text-shadow:0 4px 24px color-mix(in srgb, var(--os-scrim-color, #000) 60%, transparent); }
    .camera-countdown span { animation:camera-count 1s ease-out; }
    @keyframes camera-count { 0% { transform:scale(1.4); opacity:0; } 25% { transform:scale(1); opacity:1; } 100% { opacity:.85; } }
    .camera-pills { position:absolute; inset-block-start:0; inset-inline-start:0; max-inline-size:100%; display:flex; align-items:center; gap:8px; padding:10px 12px; color:var(--os-on-color, #fff); z-index:2; flex-wrap:wrap; pointer-events:none; }
    .camera-pill { display:inline-flex; align-items:center; gap:6px; padding:4px 10px; border-radius:var(--os-radius-pill,999px); background:color-mix(in srgb, var(--os-scrim-color, #000) 50%, transparent); font-size:var(--os-text-xs,12px); white-space:nowrap; }
    .camera-pill i.dot { width:8px; height:8px; border-radius:50%; background:var(--cam-live); box-shadow:0 0 0 3px color-mix(in srgb, var(--cam-live) 35%, transparent); }
    .camera-saving i.bi { font-size:.85em; }
    .camera-rec i.dot { background:var(--cam-danger); box-shadow:none; animation:camera-blink 1s steps(2) infinite; }
    @keyframes camera-blink { 50% { opacity:.2; } }
    .camera-notice { position:absolute; z-index:3; inset-inline:12px; inset-block-end:12px; margin-inline:auto; max-inline-size:560px; display:flex; align-items:center; gap:10px; padding:10px 10px 10px 14px; border:1px solid var(--os-border-color,rgba(255,255,255,.25)); border-radius:var(--os-radius-md,12px); background:var(--os-surface-1,#1c1c1f); color:var(--os-text-primary,#fff); box-shadow:var(--os-shadow-lg,0 8px 32px rgba(0,0,0,.5)); font-size:var(--os-text-sm,13px); line-height:1.4; }
    .camera-notice span { flex:1; min-inline-size:0; overflow-wrap:anywhere; }
    .camera-notice .camera-icon { flex:none; color:inherit; background:transparent; border-color:transparent; }
    .camera-notice .camera-icon:hover { background:var(--os-hover-bg,#3a3a3f); }
    .camera-shutter[data-cancel-timer] { place-items:center; color:var(--os-text-primary,#fff); font-size:calc(var(--os-text-base, 14px) * 1.86); }
    .camera-shutter[data-cancel-timer]::after { content:none; }
    .camera-shutter[data-cancel-timer]:hover { background:var(--os-hover-bg,#323238); }
    .camera-status { max-width:min(50cqi, 420px); overflow:hidden; text-overflow:ellipsis; }
    .camera-icon { border:1px solid color-mix(in srgb, var(--os-on-color, #fff) 25%, transparent); border-radius:var(--os-radius-sm,8px); color:var(--os-on-color, #fff); background:color-mix(in srgb, var(--os-scrim-color, #000) 45%, transparent); min-height:34px; padding:6px 10px; cursor:pointer; font:inherit; transition:background var(--os-motion-duration-fast,120ms), transform var(--os-motion-duration-fast,120ms), border-color var(--os-motion-duration-fast,120ms); }
    .camera-icon { display:inline-grid; place-items:center; min-width:34px; padding:6px; }
    .camera-icon:hover { background:color-mix(in srgb, var(--os-on-color, #fff) 18%, transparent); border-color:color-mix(in srgb, var(--os-on-color, #fff) 45%, transparent); }
    .camera-icon:active { transform:scale(.94); background:color-mix(in srgb, var(--os-on-color, #fff) 28%, transparent); }
    .camera-icon[aria-pressed="true"] { background:color-mix(in srgb, var(--os-accent,#3b82f6) 70%, transparent); border-color:var(--os-accent,#3b82f6); }
    .camera-icon:focus-visible, .camera-shutter:focus-visible, .camera-record:focus-visible, .camera-mode:focus-visible, .camera-thumb:focus-visible, .camera-card button:focus-visible { outline:2px solid var(--os-accent,#3b82f6); outline-offset:2px; }
    .camera-icon[aria-disabled="true"], .camera-shutter[aria-disabled="true"], .camera-record[aria-disabled="true"] { opacity:.45; cursor:not-allowed; }
    .camera-card { position:absolute; z-index:3; inset-inline:16px; margin-inline:auto; max-width:440px; inset-block-start:50%; transform:translateY(-50%); display:grid; gap:12px; justify-items:center; text-align:center; padding:24px; border-radius:var(--os-card-radius,16px); background:var(--os-surface-1,#1c1c1f); color:var(--os-text-primary,#fff); box-shadow:var(--os-shadow-lg,0 12px 40px rgba(0,0,0,.5)); }
    .camera-card > i { font-size:calc(var(--os-text-base, 14px) * 2.86); color:var(--os-text-secondary,#aaa); }
    .camera-card p { margin:0; line-height:1.45; }
    .camera-card button, .camera-panel button { border:1px solid var(--os-border-color,rgba(255,255,255,.2)); border-radius:var(--os-button-radius,8px); padding:8px 16px; background:var(--os-accent,#3b82f6); color:var(--os-on-accent,#fff); cursor:pointer; font:inherit; transition:filter var(--os-motion-duration-fast,120ms), transform var(--os-motion-duration-fast,120ms); }
    .camera-card button:hover, .camera-panel button:hover { filter:brightness(1.1); }
    .camera-card button:active, .camera-panel button:active { transform:scale(.97); }
    .camera-opening { position:absolute; z-index:1; display:grid; gap:10px; justify-items:center; color:color-mix(in srgb, var(--os-on-color, #fff) 80%, transparent); font-size:var(--os-text-sm,13px); }
    .camera-opening i { font-size:calc(var(--os-text-base, 14px) * 2.57); animation:camera-pulse 1.4s ease-in-out infinite; }
    @keyframes camera-pulse { 50% { opacity:.35; } }
    .camera-panel { position:absolute; z-index:4; inset-block-start:12px; inset-inline-end:12px; width:min(340px, calc(100% - 24px)); max-height:calc(100% - 24px); overflow:auto; padding:14px; border-radius:var(--os-radius-md,12px); background:var(--os-surface-1,#1c1c1f); color:var(--os-text-primary,#fff); box-shadow:var(--os-shadow-lg,0 12px 40px rgba(0,0,0,.5)); display:grid; gap:12px; animation:camera-panel-in var(--os-motion-duration-base,200ms) var(--os-motion-easing-decelerate,ease-out); }
    @keyframes camera-panel-in { from { opacity:0; transform:translateY(-6px); } }
    .camera-panel h3 { margin:0; font-size:var(--os-text-md,15px); }
    .camera-panel label { display:flex; align-items:center; justify-content:space-between; gap:12px; font-size:var(--os-text-sm,13px); }
    .camera-panel select { border:1px solid var(--os-border-color,#444); border-radius:var(--os-radius-sm,8px); padding:6px 8px; background:var(--os-surface-2,#2a2a2e); color:inherit; font:inherit; }
    .camera-keys { display:grid; grid-template-columns:auto 1fr; gap:6px 12px; font-size:var(--os-text-sm,13px); margin:0; }
    .camera-keys kbd { justify-self:start; padding:2px 7px; border-radius:var(--os-radius-sm, 6px); border:1px solid var(--os-border-color,#555); background:var(--os-surface-2,#2a2a2e); font-family:inherit; font-size:var(--os-text-xs,12px); }
    .camera-gallery-list { display:grid; grid-template-columns:repeat(auto-fill, minmax(92px, 1fr)); gap:8px; }
    .camera-gallery-item { position:relative; display:grid; gap:4px; }
    .camera-gallery-item > button.camera-gallery-open { padding:0; aspect-ratio:4/3; border-radius:var(--os-radius-sm,8px); overflow:hidden; background:var(--os-surface-2,#2a2a2e); color:var(--os-text-secondary,#aaa); display:grid; place-items:center; border:2px solid transparent; }
    .camera-gallery-item > button.camera-gallery-open:hover { border-color:var(--os-accent,#3b82f6); filter:none; }
    .camera-gallery-item img { width:100%; height:100%; object-fit:cover; }
    .camera-gallery-actions { display:flex; gap:4px; justify-content:center; }
    .camera-gallery-actions button { padding:4px 6px; background:var(--os-surface-2,#2a2a2e); color:inherit; }
    .camera-gallery-actions button:hover { background:var(--os-hover-bg,#3a3a3f); }
    .camera-empty { margin:0; color:var(--os-text-secondary,#aaa); font-size:var(--os-text-sm,13px); }
    .camera-controls { display:grid; grid-template-columns:1fr auto 1fr; align-items:center; gap:12px; padding:12px 20px 16px; background:var(--os-surface-1,#141416); color:var(--os-text-primary,#fff); }
    .camera-quick { display:flex; gap:6px; justify-self:start; flex-wrap:wrap; }
    .camera-quick .camera-icon { color:var(--os-text-primary,#fff); background:var(--os-surface-2,#232327); border-color:var(--os-border-color,#333); }
    .camera-quick .camera-icon:hover { background:var(--os-hover-bg,#323238); }
    .camera-timer-label { font-size:var(--os-text-2xs,10px); margin-inline-start:2px; }
    .camera-capture { display:flex; align-items:center; gap:18px; }
    .camera-thumb { width:48px; height:48px; border-radius:var(--os-radius-sm,10px); border:2px solid var(--os-border-color,#444); background:var(--os-surface-2,#232327); color:var(--os-text-secondary,#aaa); overflow:hidden; padding:0; cursor:pointer; display:grid; place-items:center; transition:transform var(--os-motion-duration-fast,120ms), border-color var(--os-motion-duration-fast,120ms); }
    .camera-thumb:hover { border-color:var(--os-accent,#3b82f6); transform:scale(1.05); }
    .camera-thumb:active { transform:scale(.95); }
    .camera-thumb.pop { animation:camera-pop var(--os-motion-duration-slow, 420ms) var(--os-motion-easing-spring,cubic-bezier(.3,1.6,.5,1)); }
    @keyframes camera-pop { 0% { transform:scale(.4); } 100% { transform:scale(1); } }
    .camera-thumb img { width:100%; height:100%; object-fit:cover; }
    .camera-shutter, .camera-record { width:68px; height:68px; border-radius:50%; border:4px solid var(--os-text-primary,#fff); padding:4px; cursor:pointer; background:transparent; display:grid; place-items:center; transition:transform var(--os-motion-duration-fast,120ms); }
    .camera-shutter::after { content:""; width:100%; height:100%; border-radius:50%; background:var(--os-text-primary,#fff); transition:transform var(--os-motion-duration-fast,120ms), background var(--os-motion-duration-fast,120ms); }
    .camera-shutter:hover::after { transform:scale(.92); }
    .camera-shutter:active::after { transform:scale(.8); background:var(--os-text-secondary,#ccc); }
    .camera-record::after { content:""; width:100%; height:100%; border-radius:50%; background:var(--cam-danger); transition:border-radius var(--os-motion-duration-base,200ms), transform var(--os-motion-duration-base,200ms); }
    .camera-record:hover::after { transform:scale(.92); }
    .camera-record:active { transform:scale(.94); }
    .camera-record.active::after { border-radius:var(--os-radius-md, 8px); transform:scale(.5); }
    .camera-app[data-mode="photo"] .camera-record, .camera-app[data-mode="video"] .camera-shutter { display:none; }
    .camera-app.recording .camera-modes, .camera-app.recording [data-switch] { visibility:hidden; }
    .camera-modes { justify-self:end; display:flex; gap:4px; padding:3px; border-radius:var(--os-radius-pill,999px); background:var(--os-surface-2,#232327); }
    .camera-mode { border:0; border-radius:var(--os-radius-pill,999px); padding:6px 14px; background:transparent; color:var(--os-text-secondary,#bbb); cursor:pointer; font:inherit; font-size:var(--os-text-sm,13px); transition:background var(--os-motion-duration-fast,120ms), color var(--os-motion-duration-fast,120ms); }
    .camera-mode:hover { color:var(--os-text-primary,#fff); background:var(--os-hover-bg,#323238); }
    .camera-mode[aria-selected="true"] { background:var(--os-accent,#3b82f6); color:var(--os-on-accent,#fff); }
    .camera-limit { position:absolute; inset-inline:0; inset-block-end:0; height:3px; background:transparent; z-index:2; }
    .camera-limit span { display:block; height:100%; width:0; background:var(--cam-danger); transition:width var(--os-motion-duration-slow, 300ms) linear; }
    @container (max-width: 560px) {
      .camera-controls { grid-template-columns:1fr; justify-items:center; padding:10px 12px 12px; gap:10px; }
      .camera-quick, .camera-modes { justify-self:center; }
      .camera-capture { order:-1; }
      .camera-status { display:none; }
    }
    @media (prefers-reduced-motion: reduce) { .camera-app *, .camera-app *::after { animation:none !important; transition:none !important; } }
  `;

  constructor(config) {
    super({ appId:"org.appmage.Camera", tabsEnabled:false, documentMode:false, titlebar: (app) => app.titlebarSpec(), ...config });
    this.applyStyles("OsCameraApp-style", this.constructor.styles);
    const app = this;
    this.thumbs = new Map();   // filePath -> object URL, for photos and videos taken this session or loaded for the gallery
    this.model = config?.model || new CameraModel({
      host: {
        mediaDevices: () => navigator.mediaDevices,
        rpc: (method, params) => this.rpc(method, params),
        get video() { return app.video; },
        play: () => { app.video?.play?.()?.catch?.(error => app.log.debug?.("Preview play() deferred", { message: error?.message })); },
        status: message => { const status = this.root?.querySelector(".camera-status"); if (status) status.textContent = message; },
        recordingUi: active => this.renderRecording(active),
        deviceOptions: (devices, selectedId) => this.renderDeviceOptions(devices, selectedId),
        captured: item => { if (item.kind === "video-unsaved") this.download(item.blob, item.name); },
        thumbnail: item => this.addThumbnail(item),
        forget: filePath => this.forgetThumbnail(filePath),
        flash: () => this.shutterFeedback(),
        tick: seconds => this.countdownFeedback(seconds),
        createCanvas: () => document.createElement("canvas"),
        MediaRecorder: globalThis.MediaRecorder,
        frameCount: () => this.shownFrames(),
        closer: new CameraCloser(),
        t: message => this.t(message)
      }
    });
  }

  /**
   * How many preview pictures have been shown, or null when that says nothing about the camera: a hidden
   * window shows none.
   */
  shownFrames() {
    if (globalThis.document?.visibilityState === "hidden" || !this.video?.isConnected) return null;
    const total = this.video.getVideoPlaybackQuality?.()?.totalVideoFrames;
    return Number.isFinite(total) ? total : null;
  }

  async initialize() {
    await super.initialize();
    this.setWindowTitle("Camera");
    this.setMenuModel([
      { label: "Refresh cameras", icon: "arrow-clockwise", id: "camera.list-devices", action: () => this.listDevices().catch(error => this.log.warn("Camera refresh failed", { message: error.message })) },
      { label: "Try again", icon: "arrow-repeat", commandId: "camera.restart" },
      { label: "Keyboard shortcuts", icon: "keyboard", action: () => this.togglePanel("keys") },
      { label: "Close", icon: "x-lg", action: () => window.AppMageWindow?.control("close") }
    ]);
    this.root = this.el("div", "camera-app");
    this.root.innerHTML = this.template();
    this.workspaceHost.append(this.root);
    this.video = this.root.querySelector("video");
    this.bindControls();
    this.registerShortcuts();
    this.unsubscribeModel = this.model.subscribe(() => this.renderState());
    this.renderState();
    this.loadNewestThumbnail();
    // Not awaited: the window's view is attached only after initialize() returns, and WebKit sends no frame
    // to a detached <video>. Opening here and waiting would always time out on a real camera. camera.state reports
    // `opening` until the preview is live.
    this.model.open().catch(error => this.log.warn("Camera open failed", { code: error?.code, message: error?.message }));
    this.model.showCutOff().catch(error => this.log.warn("Cut-off recordings not checked", { code: error?.code, message: error?.message }));
  }

  // ---- closing while recording (UnsavedWorkGuard) -------------------------------------------------------------------
  unsavedWork() {
    const name = this.model.unfinishedRecording();
    return name ? [{ id: "recording", title: name }] : [];
  }

  /** Closing, logging out and shutting down save the recording first, without a question. A cut or failed one keeps the window once, to say so. */
  async settleUnsavedWork() {
    if (!this.model.unfinishedRecording()) return;
    const saved = await this.model.stopAndSave();
    if (saved.partial) throw Object.assign(new Error("The recording was cut off"), { code: "RECORDING_CUT_OFF", forPerson: this.model.notice?.message });
  }

  async saveUnsavedWork() { await this.settleUnsavedWork(); return true; }

  template() {
    const t = key => escapeHtml(this.t(key));
    return `
      <main class="camera-stage">
        <video autoplay playsinline muted></video>
        <div class="camera-grid" hidden></div>
        <div class="camera-flash"></div>
        <div class="camera-opening" data-opening><i class="bi bi-camera-video" aria-hidden="true"></i><span>${t("Starting camera…")}</span></div>
        <div class="camera-countdown" data-countdown role="timer" aria-live="assertive" hidden></div>
        <div class="camera-pills">
          <span class="camera-pill camera-live" data-live hidden title="${t("This app is using the camera")}"><i class="dot" aria-hidden="true"></i><span>${t("Camera on")}</span></span>
          <span class="camera-pill camera-rec" data-rec hidden><i class="dot" aria-hidden="true"></i><span data-rec-time>00:00</span></span>
          <span class="camera-pill" data-silent role="status" hidden><i class="bi bi-mic-mute" aria-hidden="true"></i><span data-silent-text></span></span>
          <span class="camera-pill camera-saving" data-saving role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-label="${t("Saving video")}" hidden><i class="bi bi-hdd" aria-hidden="true"></i><span data-saving-text></span></span>
          <span class="camera-pill camera-status" role="status" aria-live="polite">${t("Starting camera…")}</span>
        </div>
        <div class="camera-notice" data-notice role="alert" hidden><span data-notice-text></span><button class="camera-icon" data-notice-close title="${t("Dismiss")}" aria-label="${t("Dismiss")}"><i class="bi bi-x-lg" aria-hidden="true"></i></button></div>
        <div class="camera-card" data-error role="alert" hidden>
          <i class="bi bi-camera-video-off" aria-hidden="true"></i>
          <p data-error-text></p>
          <button data-retry><i class="bi bi-arrow-repeat" aria-hidden="true"></i> ${t("Try again")}</button>
        </div>
        <section class="camera-panel" data-panel="settings" hidden aria-label="${t("Camera settings")}">
          <h3>${t("Camera settings")}</h3>
          <label>${t("Resolution")}<select data-resolution></select></label>
          <label>${t("Shutter sound")}<input type="checkbox" data-sound></label>
          <p class="camera-empty">${t("Photos are saved to Pictures and videos to Videos.")}</p>
        </section>
        <section class="camera-panel" data-panel="keys" hidden aria-label="${t("Keyboard shortcuts")}">
          <h3>${t("Keyboard shortcuts")}</h3>
          <dl class="camera-keys">
            <dt><kbd data-i18n-skip>${t("Space")}</kbd></dt><dd>${t("Take a photo, or start and stop recording")}</dd>
            <dt><kbd data-i18n-skip>P</kbd> / <kbd data-i18n-skip>V</kbd></dt><dd>${t("Photo mode / Video mode")}</dd>
            <dt><kbd data-i18n-skip>R</kbd></dt><dd>${t("Start or stop recording")}</dd>
            <dt><kbd data-i18n-skip>T</kbd></dt><dd>${t("Self-timer: off, 3 s, 10 s")}</dd>
            <dt><kbd data-i18n-skip>M</kbd></dt><dd>${t("Mirror the preview")}</dd>
            <dt><kbd data-i18n-skip>G</kbd></dt><dd>${t("Grid lines")}</dd>
            <dt><kbd data-i18n-skip>C</kbd></dt><dd>${t("Switch camera")}</dd>
            <dt><kbd data-i18n-skip>O</kbd></dt><dd>${t("Recent photos and videos")}</dd>
            <dt><kbd data-i18n-skip>Esc</kbd></dt><dd>${t("Cancel the timer or close a panel")}</dd>
          </dl>
        </section>
        <section class="camera-panel" data-panel="gallery" hidden aria-label="${t("Recent photos and videos")}">
          <h3>${t("Recent photos and videos")}</h3>
          <div class="camera-gallery-list" data-gallery-list></div>
        </section>
        <div class="camera-limit" aria-hidden="true"><span data-limit></span></div>
      </main>
      <footer class="camera-controls">
        <div class="camera-quick">
          <button class="camera-icon" data-timer title="${t("Self-timer")} (T)" aria-label="${t("Self-timer")}"><i class="bi bi-stopwatch" aria-hidden="true"></i><span class="camera-timer-label" data-timer-label></span></button>
          <button class="camera-icon" data-mirror title="${t("Mirror the preview")} (M)" aria-label="${t("Mirror the preview")}" aria-pressed="true"><i class="bi bi-symmetry-vertical" aria-hidden="true"></i></button>
          <button class="camera-icon" data-grid title="${t("Grid lines")} (G)" aria-label="${t("Grid lines")}" aria-pressed="false"><i class="bi bi-grid-3x3" aria-hidden="true"></i></button>
        </div>
        <div class="camera-capture">
          <button class="camera-thumb" data-gallery title="${t("Recent photos and videos")} (O)" aria-label="${t("Recent photos and videos")}" aria-expanded="false"><i class="bi bi-images" aria-hidden="true"></i></button>
          <button class="camera-shutter" data-photo title="${t("Take photo")} (${t("Space")})" aria-label="${t("Take photo")}"></button>
          <button class="camera-shutter" data-cancel-timer title="${t("Cancel timer")} (${t("Space")})" aria-label="${t("Cancel timer")}" hidden><i class="bi bi-x-lg" aria-hidden="true"></i></button>
          <button class="camera-record" data-record title="${t("Record video")} (R)" aria-label="${t("Record video")}"></button>
          <button class="camera-icon" data-switch title="${t("Switch camera")} (C)" aria-label="${t("Switch camera")}"><i class="bi bi-arrow-repeat" aria-hidden="true"></i></button>
        </div>
        <div class="camera-modes" role="tablist" aria-label="${t("Camera mode")}">
          <button class="camera-mode" role="tab" data-mode-photo aria-selected="true">${t("Photo")}</button>
          <button class="camera-mode" role="tab" data-mode-video aria-selected="false">${t("Video")}</button>
        </div>
      </footer>`;
  }

  q(selector) { return this.root?.querySelector(selector); }

  bindControls() {
    const human = element => element.addEventListener("click", () => this.model.markHumanGesture(), true);
    const photo = this.q("[data-photo]");
    const record = this.q("[data-record]");
    human(photo); human(record);
    this.bindCommand(photo, { commandId: "camera.take-photo", input: () => ({ delaySeconds: this.model.settings.timerSeconds }) });
    this.bindCommand(this.q("[data-cancel-timer]"), { commandId: "camera.timer.cancel" });
    this.bindCommand(this.q("[data-notice-close]"), { commandId: "camera.notice.dismiss" });
    this.bindCommand(record, { commandId: "camera.recording.toggle" });
    this.bindCommand(this.q("[data-switch]"), { commandId: "camera.next-device" });
    this.bindCommand(this.q("[data-retry]"), { commandId: "camera.restart" });
    this.bindCommand(this.q("[data-mode-photo]"), { commandId: "camera.settings.set", input: { mode: "photo" } });
    this.bindCommand(this.q("[data-mode-video]"), { commandId: "camera.settings.set", input: { mode: "video" } });
    this.bindCommand(this.q("[data-timer]"), { commandId: "camera.settings.set", input: () => ({ timerSeconds: this.nextTimer() }) });
    this.bindCommand(this.q("[data-mirror]"), { commandId: "camera.settings.set", input: () => ({ mirror: !this.model.settings.mirror }) });
    this.bindCommand(this.q("[data-grid]"), { commandId: "camera.settings.set", input: () => ({ grid: !this.model.settings.grid }) });
    this.bindCommand(this.q("[data-resolution]"), { commandId: "camera.settings.set", event: "change", input: ({ element }) => ({ resolution: element.value }) });
    this.bindCommand(this.q("[data-sound]"), { commandId: "camera.settings.set", event: "change", input: ({ element }) => ({ shutterSound: element.checked }) });
    this.q("[data-gallery]").addEventListener("click", () => this.togglePanel("gallery"));
    this.q("[data-gallery-list]").addEventListener("click", event => this.onGalleryClick(event));
    this.renderResolutionOptions();
  }

  nextTimer() {
    const index = TIMER_CHOICES.indexOf(this.model.settings.timerSeconds);
    return TIMER_CHOICES[(index + 1) % TIMER_CHOICES.length];
  }

  /** Keys act only through the same commands as the buttons, so a key and a click can never behave differently. */
  registerShortcuts() {
    const run = (promise) => Promise.resolve(promise).catch(error => this.log.warn("Camera shortcut failed", { code: error?.code, message: error?.message }));
    const keys = [
      ["shutter", { key: " " }, this.t("Take a photo, or start and stop recording"), () => {
        this.model.markHumanGesture();
        if (this.model.countdown) return run(this.cancelTimer());
        return run(this.model.settings.mode === "video" || this.model.isRecording() ? this.toggleRecording() : this.takePhoto({ delaySeconds: this.model.settings.timerSeconds }));
      }],
      ["record", { key: "r" }, this.t("Start or stop recording"), () => { this.model.markHumanGesture(); return run(this.toggleRecording()); }],
      ["photo-mode", { key: "p" }, this.t("Photo mode"), () => run(this.setSettings({ mode: "photo" }))],
      ["video-mode", { key: "v" }, this.t("Video mode"), () => run(this.setSettings({ mode: "video" }))],
      ["timer", { key: "t" }, this.t("Self-timer"), () => run(this.setSettings({ timerSeconds: this.nextTimer() }))],
      ["mirror", { key: "m" }, this.t("Mirror the preview"), () => run(this.setSettings({ mirror: !this.model.settings.mirror }))],
      ["grid", { key: "g" }, this.t("Grid lines"), () => run(this.setSettings({ grid: !this.model.settings.grid }))],
      ["switch", { key: "c" }, this.t("Switch camera"), () => run(this.nextDevice())],
      ["gallery", { key: "o" }, this.t("Recent photos and videos"), () => this.togglePanel("gallery")],
      ["help", { key: "?", shiftKey: true }, this.t("Keyboard shortcuts"), () => this.togglePanel("keys")],
      ["escape", { key: "Escape" }, this.t("Cancel the timer or close a panel"), () => {
        if (this.model.countdown) return run(this.cancelTimer());
        return this.togglePanel(null);
      }]
    ];
    this.shortcutCleanups = [];
    for (const [name, shortcut, description, callback] of keys) {
      try { this.shortcutCleanups.push(this.registerHotkey(`camera-${name}`, shortcut, description, callback)); }
      catch (error) { this.log.warn("Camera shortcut not registered", { name, message: error?.message }); }
    }
  }

  togglePanel(name) {
    this.showPanel(name && this.openPanel !== name ? name : null);
  }

  showPanel(next) {
    this.openPanel = next;
    for (const panel of this.root?.querySelectorAll("[data-panel]") || []) panel.hidden = panel.dataset.panel !== next;
    this.q("[data-gallery]")?.setAttribute("aria-expanded", String(next === "gallery"));
    this.titlebar?.sync();   // the Camera settings toggle shows whether its panel is open
    if (next === "gallery") {
      this.renderGallery();
      this.model.pruneRecent().catch(error => this.log.debug?.("Recent captures not checked", { message: error?.message }));
    }
  }

  renderState() {
    if (!this.root) return;
    const snap = this.model.snapshot();
    const { settings } = snap;
    this.root.dataset.mode = settings.mode;
    this.root.classList.toggle("mirrored", settings.mirror);
    this.q(".camera-grid").hidden = !settings.grid;
    this.q("[data-mirror]").setAttribute("aria-pressed", String(settings.mirror));
    this.q("[data-grid]").setAttribute("aria-pressed", String(settings.grid));
    this.q("[data-timer]").setAttribute("aria-pressed", String(settings.timerSeconds > 0));
    this.q("[data-timer-label]").textContent = settings.timerSeconds ? this.t("{n} s").replace("{n}", String(settings.timerSeconds)) : "";
    this.q("[data-mode-photo]").setAttribute("aria-selected", String(settings.mode === "photo"));
    this.q("[data-mode-video]").setAttribute("aria-selected", String(settings.mode === "video"));
    this.q("[data-resolution]").value = settings.resolution;
    this.q("[data-sound]").checked = settings.shutterSound;
    this.q("[data-live]").hidden = !snap.ready;
    this.q("[data-opening]").hidden = !(snap.opening && !snap.ready && !snap.error);
    const error = this.q("[data-error]");
    error.hidden = !snap.error;
    this.q(".camera-status").hidden = Boolean(snap.error || snap.notice);   // the card or the notice already says it
    if (snap.error) this.q("[data-error-text]").textContent = this.t(snap.error.message);
    const countdown = this.q("[data-countdown]");
    countdown.hidden = !snap.countdown;
    this.q("[data-photo]").hidden = Boolean(snap.countdown);
    this.q("[data-cancel-timer]").hidden = !snap.countdown;
    const notice = this.q("[data-notice]");
    notice.hidden = !snap.notice;
    this.q("[data-notice-text]").textContent = snap.notice?.message || "";
    const silent = snap.recording.active ? { none: "No microphone: recording without sound", off: "No sound", remote: "Sound from the microphone of the remote viewer", muted: "The microphone is muted in Settings", lost: "No sound" }[snap.recording.sound] : null;
    this.q("[data-silent]").hidden = !silent;
    if (silent) this.q("[data-silent-text]").textContent = this.t(silent);
    this.titlebar?.sync();
    this.unsavedWorkChanged?.();
    this.renderResolutionOptions(snap);
    this.renderLimit(snap.recording);
    this.renderSaving(snap.recording.saving);
    if (this.openPanel === "gallery") this.renderGallery();
  }

  renderResolutionOptions(snap = this.model.snapshot()) {
    const select = this.q("[data-resolution]");
    if (!select) return;
    const labels = { auto: this.t("Automatic"), "480p": "480p", "720p": "720p HD", "1080p": "1080p Full HD", "1440p": "1440p", "2160p": "4K" };
    const key = `${snap.maxWidth || 0}x${snap.maxHeight || 0}`;
    if (select.dataset.caps !== key) {
      select.dataset.caps = key;
      const fits = ([id, size]) => id === "auto" || !snap.maxWidth || !snap.maxHeight || (size.width <= snap.maxWidth && size.height <= snap.maxHeight) || id === snap.settings.resolution;
      select.replaceChildren(...Object.entries(RESOLUTIONS).filter(fits).map(([id]) => {
        const option = document.createElement("option");
        option.value = id;
        option.textContent = labels[id];
        return option;
      }));
    }
    select.value = snap.settings.resolution;
  }

  /** The cameras themselves are the title bar's camera menu; here only the switch button follows the count. */
  renderDeviceOptions(devices) {
    this.titlebar?.sync();
    const toggle = this.q("[data-switch]");
    if (toggle) toggle.hidden = devices.length < 2;
  }

  renderRecording(active) {
    this.root?.classList.toggle("recording", Boolean(active));
    this.q("[data-record]")?.classList.toggle("active", Boolean(active));
    this.q("[data-record]")?.setAttribute("aria-label", active ? this.t("Stop recording") : this.t("Record video"));
    const pill = this.q("[data-rec]");
    if (pill) pill.hidden = !active;
    clearInterval(this.recTimer);
    this.recTimer = null;
    if (active) {
      const tick = () => {
        const snap = this.model.snapshot();
        const time = this.q("[data-rec-time]");
        if (time) time.textContent = formatElapsed(snap.recording.elapsedMs);
        this.renderLimit(snap.recording);
      };
      tick();
      this.recTimer = setInterval(tick, 500);
    } else this.renderLimit({ active: false });
  }

  renderLimit(recording) {
    const bar = this.q("[data-limit]");
    if (!bar) return;
    if (recording?.saving) bar.style.width = `${savePercent(recording.saving)}%`;   // while saving, the bar shows save progress
    else bar.style.width = recording?.active ? `${Math.min(100, (recording.bytes / recording.maxBytes) * 100).toFixed(1)}%` : "0";
  }

  /** A long recording takes a moment to finish writing; show how far it is. */
  renderSaving(saving) {
    const pill = this.q("[data-saving]");
    if (!pill) return;
    pill.hidden = !saving;
    if (!saving) return;
    const percent = savePercent(saving);
    pill.setAttribute("aria-valuenow", String(percent));
    this.q("[data-saving-text]").textContent = this.t("Saving {percent}%").replace("{percent}", String(percent));
  }

  // ---- feedback -----------------------------------------------------------------------------------------------------
  shutterFeedback() {
    const flash = this.q(".camera-flash");
    if (flash) { flash.classList.remove("go"); void flash.offsetWidth; flash.classList.add("go"); }
    if (this.model.settings.shutterSound) this.playTone("shutter");
  }

  countdownFeedback(seconds) {
    const box = this.q("[data-countdown]");
    if (box) { box.hidden = false; box.innerHTML = `<span>${escapeHtml(seconds)}</span>`; }
    if (this.model.settings.shutterSound) this.playTone("tick");
  }

  /**
   * The shutter and the timer tick are system sound events (camera-shutter,
   * appmage-camera-timer): the style's sounds, the notification volume, mute and Settings › Sound
   * (Reduce Sounds) apply. The camera's own "Shutter sound" switch still decides first.
   */
  playTone(kind) {
    const event = kind === "tick" ? "appmage-camera-timer" : "camera-shutter";
    Promise.resolve(this.rpc("AudioEngineRpc.playEvent", { event }))
      .catch((error) => this.log.debug?.("Shutter sound unavailable", { message: error?.message }));
  }

  // ---- gallery ------------------------------------------------------------------------------------------------------
  addThumbnail({ kind, filePath, blob }) {
    if (blob && !this.thumbs.has(filePath)) this.thumbs.set(filePath, { kind, url: URL.createObjectURL(blob) });
    this.renderThumbButton(true);
  }

  forgetThumbnail(filePath) {
    const entry = this.thumbs.get(filePath);
    if (entry) URL.revokeObjectURL(entry.url);
    this.thumbs.delete(filePath);
    this.renderThumbButton(false);
  }

  /** A photo from an earlier opening has no blob: read it once (bounded by the photo size limit) for its thumbnail. */
  async loadThumb(item) {
    if (this.thumbs.has(item.filePath) || item.kind !== "photo") return this.thumbs.get(item.filePath) || null;
    try {
      const reply = await this.rpc("FileManagerRpc.readFile", { filePath: item.filePath, encoding: "base64" });
      const binary = atob(reply?.content || "");
      const bytes = Uint8Array.from(binary, ch => ch.charCodeAt(0));
      if (!bytes.length) return null;
      const entry = { kind: "photo", url: URL.createObjectURL(new Blob([bytes], { type: "image/jpeg" })) };
      this.thumbs.set(item.filePath, entry);
      return entry;
    } catch (error) {
      this.log.debug?.("Capture thumbnail unavailable", { message: error?.message });
      return null;
    }
  }

  async loadNewestThumbnail() {
    await this.model.pruneRecent().catch(error => this.log.debug?.("Recent captures not checked", { message: error?.message }));
    const newest = this.model.recent[0];
    if (newest) await this.loadThumb(newest);
    this.renderThumbButton(false);
  }

  renderThumbButton(pop) {
    const button = this.q("[data-gallery]");
    if (!button) return;
    const newest = this.model.recent[0];
    const entry = newest && this.thumbs.get(newest.filePath);
    if (entry?.kind === "photo") button.innerHTML = `<img alt="" src="${escapeHtml(entry.url)}">`;
    else button.innerHTML = `<i class="bi ${newest?.kind === "video" ? "bi-film" : "bi-images"}" aria-hidden="true"></i>`;
    if (pop) { button.classList.remove("pop"); void button.offsetWidth; button.classList.add("pop"); }
  }

  async renderGallery() {
    const list = this.q("[data-gallery-list]");
    if (!list) return;
    const items = this.model.recent;
    if (!items.length) {
      list.innerHTML = `<p class="camera-empty">${escapeHtml(this.t("No photos or videos yet. Press the shutter to take one."))}</p>`;
      return;
    }
    const signature = items.map(item => item.filePath).join("|") + `#${this.thumbs.size}`;
    if (list.dataset.signature === signature) return;
    list.dataset.signature = signature;
    const t = key => escapeHtml(this.t(key));
    list.innerHTML = items.map((item, index) => {
      const entry = this.thumbs.get(item.filePath);
      const name = escapeHtml(pathBasename(item.filePath));
      const preview = entry?.kind === "photo" ? `<img alt="" src="${escapeHtml(entry.url)}">` : `<i class="bi ${item.kind === "video" ? "bi-film" : "bi-image"}" aria-hidden="true"></i>`;
      return `<div class="camera-gallery-item" data-index="${index}">
        <button class="camera-gallery-open" data-action="open" title="${t("Open")}: ${name}" aria-label="${t("Open")}: ${name}">${preview}</button>
        <div class="camera-gallery-actions">
          <button data-action="copy" title="${t("Copy")}" aria-label="${t("Copy")}"><i class="bi bi-clipboard" aria-hidden="true"></i></button>
          <button data-action="folder" title="${t("Show in Files")}" aria-label="${t("Show in Files")}"><i class="bi bi-folder2-open" aria-hidden="true"></i></button>
          <button data-action="trash" title="${t("Move to Trash")}" aria-label="${t("Move to Trash")}"><i class="bi bi-trash3" aria-hidden="true"></i></button>
        </div>
      </div>`;
    }).join("");
    const missing = items.slice(0, 12).filter(item => item.kind === "photo" && !this.thumbs.has(item.filePath));
    if (missing.length) {
      await Promise.all(missing.map(item => this.loadThumb(item)));
      delete list.dataset.signature;
      if (this.openPanel === "gallery") this.renderGallery();
    }
  }

  async onGalleryClick(event) {
    const button = event.target.closest?.("button[data-action]");
    const item = this.model.recent[Number(button?.closest(".camera-gallery-item")?.dataset.index)];
    if (!button || !item) return;
    const action = button.dataset.action, input = { filePath: item.filePath };
    try {
      // A command runs only when it is called on its component: taken out into a list, it is refused.
      if (action === "open") await this.openCapture(input);
      else if (action === "copy") await this.copyCapture(input);
      else if (action === "folder") await this.showCaptureInFiles(input);
      else if (action === "trash") await this.trashCapture(input);
    } catch (error) {
      this.log.warn("Gallery action failed", { action, code: error?.code, message: error?.message });
      this.model.announce("CAPTURE_ACTION_FAILED", this.t("That did not work. Try again."));
    }
  }

  download(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = name || `Capture-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  destroy() {
    clearInterval(this.recTimer);
    for (const cleanup of this.shortcutCleanups || []) { try { cleanup(); } catch { /* already gone */ } }
    this.unsubscribeModel?.();
    this.releaseCommandBindings(this.root);
    this.model.destroy();   // releases hardware even after a failed initialization
    for (const entry of this.thumbs.values()) { try { URL.revokeObjectURL(entry.url); } catch { /* closing */ } }
    this.thumbs.clear();
    try { this.audio?.close?.(); } catch { /* closing */ }
    super.destroy();
  }
}
