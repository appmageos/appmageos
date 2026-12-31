import { DesktopComponentBase, command, state, contractError } from "@appmage/app-sdk/component";
import { cleanSound } from "../SoundLevel.js";

const STATES = new Set(["idle", "recording", "paused", "finalizing", "finished", "failed", "unknown", "starting"]);
const ACTIVE = new Set(["recording", "paused"]);
const SOUND_EVERY_MS = 250;

function cleanState(value, now = Date.now()) {
  const recording = ACTIVE.has(value?.state);
  return {
    state: STATES.has(value?.state) ? value.state : "unknown",
    recordingId: typeof value?.recordingId === "string" && value.recordingId.length <= 64 ? value.recordingId : null,
    filepath: typeof value?.filepath === "string" ? value.filepath.slice(0, 1024) : null,
    startedAt: Number.isFinite(value?.startedAt) ? value.startedAt : null,
    bytes: Number.isFinite(value?.bytes) ? value.bytes : null,
    error: typeof value?.error === "string" ? value.error.slice(0, 512) : null,
    // recorded time so far, pauses left out; while recording it grows from `since` (this client's clock)
    elapsedMs: recording && Number.isFinite(value?.elapsedMs) ? Math.max(0, value.elapsedMs) : (recording ? 0 : (Number.isFinite(value?.elapsedMs) ? value.elapsedMs : null)),
    since: value?.state === "recording" ? (Number.isFinite(value?.since) ? value.since : now) : null
  };
}

/** Recorded time now (pauses left out), from a session snapshot. */
export function recordedMs(snapshot, now = Date.now()) {
  if (!snapshot || !ACTIVE.has(snapshot.state)) return snapshot?.elapsedMs || 0;
  return (snapshot.elapsedMs || 0) + (snapshot.state === "recording" && snapshot.since ? Math.max(0, now - snapshot.since) : 0);
}

/** Canonical recording UI state, owned for the panel lifetime, not the capture popup. */
export class RecordingSession extends DesktopComponentBase {
  recordingState = state({
    id: "screenshot.recording.state",
    description: "The user's recording status (recording, paused, finished ...), its opaque identity and the recorded time so far; sound is how loud each recorded source is (peakDb, null: nothing heard now) and for how many seconds it has been silent, so it answers whether the microphone is heard; errors and paths appear only in this explicit state query.",
    subscribe(notify) { return this.subscribe(notify); }
  }, function () { return { ...this.snapshot(), recordedMs: recordedMs(this.snapshot()), sound: this.sound }; });

  refreshRecording = command({
    id: "screenshot.recording.refresh", risk: "read",
    description: "Read authoritative recording status from the backend and update the recording UI state.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
    verify(_input, result) { return { passed: Boolean(result?.state), state: result?.state || null, recordingId: result?.recordingId || null }; }
  }, async function () { return this.refresh(); });

  stopRecording = command({
    id: "screenshot.recording.stop", risk: "local-write",
    description: "Stop only the specified recording (recording or paused) and independently verify its finalized video; a stale identity cannot stop another recording.",
    inputSchema: { type: "object", additionalProperties: false, required: ["recordingId"], properties: { recordingId: { type: "string", maxLength: 64 } } },
    enabled() { return ACTIVE.has(this.snapshot().state); },
    async verify(input, result) {
      const status = await this.refresh();
      return { passed: result?.recordingId === input.recordingId && status.state === "finished" && status.recordingId === input.recordingId && Number(status.bytes) > 0,
        state: status.state, recordingId: status.recordingId, bytes: status.bytes, filepath: status.filepath };
    }
  }, async function ({ recordingId }) {
    const result = await this.rpc("SystemRpc.stopScreencast", { recordingId });
    if (result?.success !== true) throw contractError(result?.code === "STALE_RECORDING" ? "STALE_TARGET" : result?.code || "RECORDING_STOP_FAILED", result?.error || "The recording could not be stopped");
    if (result.recordingId !== recordingId) throw contractError("STALE_TARGET", "The backend answered for a different recording");
    this.finished = { recordingId, filepath: result.filepath, durationMs: result.durationMs };
    return result;
  });

  pauseRecording = command({
    id: "screenshot.recording.pause", risk: "local-write",
    description: "Pause the specified screen recording: nothing is recorded until screenshot.recording.resume, and the pause is not in the video.",
    inputSchema: { type: "object", additionalProperties: false, required: ["recordingId"], properties: { recordingId: { type: "string", maxLength: 64 } } },
    enabled() { return this.snapshot().state === "recording"; },
    async verify(input) {
      const status = await this.refresh();
      return { passed: status.state === "paused" && status.recordingId === input.recordingId, state: status.state };
    }
  }, async function ({ recordingId }) {
    const result = await this.rpc("SystemRpc.pauseScreencast", { recordingId });
    if (result?.success !== true) throw contractError(result?.code === "STALE_RECORDING" ? "STALE_TARGET" : result?.code || "RECORDING_PAUSE_FAILED", result?.error || "The recording could not be paused");
    this.onPaused(result);
    return result;
  });

  resumeRecording = command({
    id: "screenshot.recording.resume", risk: "local-write",
    description: "Resume the specified paused screen recording, into the same video.",
    inputSchema: { type: "object", additionalProperties: false, required: ["recordingId"], properties: { recordingId: { type: "string", maxLength: 64 } } },
    enabled() { return this.snapshot().state === "paused"; },
    async verify(input) {
      const status = await this.refresh();
      return { passed: status.state === "recording" && status.recordingId === input.recordingId, state: status.state };
    }
  }, async function ({ recordingId }) {
    const result = await this.rpc("SystemRpc.resumeScreencast", { recordingId });
    if (result?.success !== true) throw contractError(result?.code === "STALE_RECORDING" ? "STALE_TARGET" : result?.code || "RECORDING_RESUME_FAILED", result?.error || "The recording could not be resumed");
    this.onResumed(result);
    return result;
  });

  constructor(config = {}) {
    super(config);
    this._recordingState = cleanState({ state: "idle" });
    this.subscribers = new Set();
    this.sound = [];
    this.soundListeners = new Set();
    this.finished = null;
  }

  async initialize() {
    await super.initialize?.();
    const socket = this.appClient?.socket || (typeof window !== "undefined" ? window.appClient?.socket : null);
    if (socket?.on) {
      this._onPausedEvent = (data) => this.onPaused(data || {});
      this._onResumedEvent = (data) => this.onResumed(data || {});
      socket.on("screencast-paused", this._onPausedEvent);
      socket.on("screencast-resumed", this._onResumedEvent);
      this._socket = socket;
    }
  }

  snapshot() { return { ...this._recordingState }; }
  subscribe(listener) { this.subscribers.add(listener); return () => this.subscribers.delete(listener); }

  set(next) {
    if (this._componentDisposed) return;
    this._recordingState = cleanState(next);
    for (const listener of [...this.subscribers]) listener(this.snapshot());
    this.followSound();
  }

  /** The sound bars: told apart from the state, which changes a few times and not a few times a second. */
  subscribeSound(listener) { this.soundListeners.add(listener); return () => this.soundListeners.delete(listener); }

  setSound(sound) {
    this.sound = cleanSound(sound);
    for (const listener of [...this.soundListeners]) listener(this.sound);
  }

  /** While recording, asks how loud it is; a recording without sound is asked once. */
  followSound() {
    const recording = this._recordingState.state === "recording" ? this._recordingState.recordingId : null;
    if (recording === this._soundFor) return;
    this._soundFor = recording;
    clearTimeout(this._soundTimer);
    if (this.sound.length) this.setSound([]);
    if (!recording) return;
    const ask = async () => {
      const status = await this.rpc("SystemRpc.getScreencastStatus").catch(error => {
        this.log.debug("Sound levels unavailable", { code: error?.code });
        return null;
      });
      if (this._soundFor !== recording || this._componentDisposed) return;
      this.setSound(status?.sound);
      if (this.sound.length || !status) this._soundTimer = setTimeout(ask, status ? SOUND_EVERY_MS : 2000);
      this._soundTimer?.unref?.();
    };
    this._soundTimer = setTimeout(ask, SOUND_EVERY_MS);
    this._soundTimer?.unref?.();
  }

  onStarted(data = {}) {
    this.finished = null;
    this.set({ state: "recording", recordingId: data.recordingId, filepath: data.filepath, startedAt: data.startedAt, bytes: null, error: null, elapsedMs: 0 });
  }

  onPaused(data = {}) {
    const current = this._recordingState;
    if (data.recordingId && current.recordingId && data.recordingId !== current.recordingId) return;
    this.set({ ...current, state: "paused", elapsedMs: Number.isFinite(data.elapsedMs) ? data.elapsedMs : recordedMs(current), since: null });
  }

  onResumed(data = {}) {
    const current = this._recordingState;
    if (data.recordingId && current.recordingId && data.recordingId !== current.recordingId) return;
    this.set({ ...current, state: "recording", elapsedMs: Number.isFinite(data.elapsedMs) ? data.elapsedMs : current.elapsedMs, since: Date.now() });
  }

  onStopped(data = {}) {
    const before = this._recordingState;
    const ok = data.ok !== false;
    this.set({ ...before, state: ok ? "finished" : "failed", recordingId: data.recordingId ?? before.recordingId, error: data.error || null, elapsedMs: recordedMs(before) });
    void this.showResult(ok, before);
  }

  /**
   * After a recording: the thumbnail with Open, Trim, GIF, WebM, Show in Files and Delete (it replaces the recording
   * frame in the same lane). Every panel has a session, so the card's request id is the recording's: a second panel
   * opening it only refreshes the same card.
   */
  async showResult(ok, before) {
    const filepath = this.finished?.filepath || before.filepath;
    const recordingId = before.recordingId;
    try {
      if (!ok || !filepath || /\.m4a$/i.test(filepath)) {
        await this.rpc("DesktopWindowRpc.dismissTransientSurface", { lane: "ambient", component: "capture_card", reason: ok ? "recording-finished" : "recording-failed" });
        return;
      }
      await this.rpc("DesktopWindowRpc.openTransientSurface", {
        requestId: `recording-result:${recordingId || filepath}`,
        component: "capture_card", lane: "ambient",
        behavior: { keyboard: "none", dismissOnEscape: false, dismissOnOutsideClick: false, dismissOnFocusLoss: false },
        props: { kind: "recording", path: filepath, durationMs: this.finished?.durationMs ?? recordedMs(before) }
      });
    } catch (error) {
      this.log.debug("Recording result card unavailable", { code: error?.code });
    }
  }

  async refresh() {
    const status = await this.rpc("SystemRpc.getScreencastStatus");
    if (this._componentDisposed) throw contractError("CONTRACT_CLOSED", "Recording session is closed");
    this.set(status);
    return this.snapshot();
  }

  destroy() {
    if (this._socket?.off) {
      this._socket.off("screencast-paused", this._onPausedEvent);
      this._socket.off("screencast-resumed", this._onResumedEvent);
    }
    clearTimeout(this._soundTimer);
    this._soundFor = undefined;
    super.destroy();
    this.subscribers.clear();
    this.soundListeners.clear();
  }
}
