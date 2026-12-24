import { spawn as nodeSpawn } from "node:child_process";
import { BaseService, childEnvironment } from "../../../../user-session-server/src/runtime-kit/index.js";
import { AI_CAPABILITIES } from "../ai/AICapabilities.js";

/**
 * Live captions. While Settings > Accessibility > Live captions is on, what is said
 * is shown as text on screen: the computer's own sound (the default output's monitor) or the
 * microphone. Audio goes through the same streaming speech-to-text the Assistant's voice uses
 * (the connected account, else the local engine); nothing is stored.
 *
 * Silence is not sent (to keep a cloud account's cost to the time someone actually talks), and
 * the desktop shows a "Captions are listening" badge for as long as audio is being captured.
 *
 * Events: "live-captions:state" {enabled, listening, source, error?} and
 * "live-captions:text" {text, isFinal, at}.
 */

const SAMPLE_RATE = 16000;
const SILENCE_RMS = 0.006;
const HANGOVER_MS = 600;
const RESTART_MS = [1000, 2000, 4000, 8000, 15000];
const LINES_KEPT = 6;

export function rmsOfS16(chunk) {
  const samples = Math.floor(chunk.length / 2);
  if (!samples) return 0;
  let sum = 0;
  for (let i = 0; i < samples; i += 1) {
    const v = chunk.readInt16LE(i * 2) / 32768;
    sum += v * v;
  }
  return Math.sqrt(sum / samples);
}

/** pw-cat arguments: the default output's monitor for "system", the default input otherwise. */
export function captureArgs(source) {
  const properties = [
    "application.name=appmage-live-captions",
    "node.name=appmage-live-captions",
    "media.role=Accessibility",
    ...(source === "system" ? ["stream.capture.sink=true"] : []),
  ].join(" ");
  return ["--record", "--raw", "--rate", String(SAMPLE_RATE), "--channels", "1", "--channel-map", "MONO",
    "--format", "s16", "--latency", "40ms", "--properties", properties, "-"];
}

/** Keeps the last few finished lines plus the one being spoken. */
export class CaptionLines {
  constructor(kept = LINES_KEPT) {
    this.kept = kept;
    this.done = [];
    this.partial = "";
  }

  add({ text, isFinal }) {
    const clean = String(text || "").trim();
    if (isFinal) {
      if (clean) this.done = [...this.done, clean].slice(-this.kept);
      this.partial = "";
    } else {
      this.partial = clean;
    }
    return this.snapshot();
  }

  snapshot() {
    return { lines: [...this.done], partial: this.partial };
  }

  clear() {
    this.done = [];
    this.partial = "";
  }
}

export default class LiveCaptionService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.spawn = config.spawn || nodeSpawn;
    this.enabled = false;
    this.source = "system";
    this.listening = false;
    this.error = null;
    this.capture = null;
    this.stt = null;
    this.lines = new CaptionLines();
    this._restarts = 0;
    this._restartTimer = null;
    this._lastVoiceAt = 0;
    this._generation = 0;
  }

  state() {
    return { enabled: this.enabled, listening: this.listening, source: this.source, ...(this.error ? { error: this.error } : {}), ...this.lines.snapshot() };
  }

  _emit(event, payload) {
    try {
      // events: live-captions:state, live-captions:text
      this.appServer?.io?.emit?.(event, payload);
    } catch (error) {
      this.log.warn("LiveCaptionService: event not sent", { event, error: error?.message });
    }
  }

  _emitState() {
    this._emit("live-captions:state", this.state());
  }

  /** Turn captions on or off, or switch what they listen to. Idempotent. */
  async configure({ enabled = false, source = "system" } = {}) {
    const wanted = source === "microphone" ? "microphone" : "system";
    const changed = wanted !== this.source;
    this.source = wanted;
    if (!enabled) {
      if (this.enabled) this.log.info("LiveCaptionService: captions off");
      this.enabled = false;
      this.error = null;
      await this._stop();
      this.lines.clear();
      this._emitState();
      return this.state();
    }
    if (this.enabled && !changed && this.capture) return this.state();
    this.enabled = true;
    this.error = null;
    await this._stop();
    this._restarts = 0;
    await this._start();
    return this.state();
  }

  async _openStt(generation) {
    const ai = await this.appServer.getService("AIInferenceService");
    const resolved = await ai.backendManager?.resolveBackend?.({ capability: AI_CAPABILITIES.STT_REALTIME }).catch(() => null);
    const provider = resolved?.providerId || "deepgram";
    const model = resolved?.model || "nova-3";
    return ai.manager.startLiveTranscription(model, {
      provider,
      configOverride: { sample_rate: SAMPLE_RATE, endpointing: "200" },
      callbacks: {
        onTranscript: (data) => {
          if (generation !== this._generation || !this.enabled) return;
          const snapshot = this.lines.add(data);
          this._emit("live-captions:text", { text: data.text || "", isFinal: Boolean(data.isFinal), at: Date.now(), ...snapshot });
        },
        onError: (error) => {
          if (generation !== this._generation) return;
          this.log.warn("LiveCaptionService: speech-to-text error", { error: error?.message || String(error) });
        },
        onConnectionStateChange: (state) => {
          if (generation === this._generation && state === "closed" && this.enabled) this._scheduleRestart("speech-to-text closed");
        },
      },
    });
  }

  async _start() {
    const generation = ++this._generation;
    try {
      this.stt = await this._openStt(generation);
    } catch (error) {
      this.error = `Speech-to-text is not available: ${error?.message || error}`;
      this.log.warn("LiveCaptionService: could not start speech-to-text", { error: error?.message });
      this._emitState();
      this._scheduleRestart("no speech-to-text");
      return;
    }
    if (generation !== this._generation) return;
    const capture = this.spawn("pw-cat", captureArgs(this.source), { env: childEnvironment(), stdio: ["ignore", "pipe", "pipe"] });
    this.capture = capture;
    this.listening = true;
    this._emitState();
    this.log.info("LiveCaptionService: listening", { source: this.source });
    capture.stdout.on("data", (chunk) => this._onAudio(chunk, generation));
    capture.stderr?.on?.("data", () => {});
    capture.on("error", (error) => {
      this.log.warn("LiveCaptionService: audio capture failed", { error: error?.message });
    });
    capture.on("exit", (code, signal) => {
      if (generation !== this._generation) return;
      this.capture = null;
      this.listening = false;
      this._emitState();
      if (this.enabled) this._scheduleRestart(`audio capture ended (${code ?? signal})`);
    });
  }

  _onAudio(chunk, generation) {
    if (generation !== this._generation || !this.stt) return;
    const now = Date.now();
    if (rmsOfS16(chunk) >= SILENCE_RMS) this._lastVoiceAt = now;
    // Only sound (and a short tail after it) goes out: silence costs nothing and says nothing.
    if (now - this._lastVoiceAt > HANGOVER_MS) return;
    try {
      this.stt.sendAudio(chunk);
    } catch (error) {
      this.log.debug?.("LiveCaptionService: audio not sent", { error: error?.message });
    }
  }

  _scheduleRestart(reason) {
    if (!this.enabled || this._restartTimer) return;
    const delay = RESTART_MS[Math.min(this._restarts, RESTART_MS.length - 1)];
    this._restarts += 1;
    this.log.info("LiveCaptionService: restarting", { reason, delayMs: delay });
    this._restartTimer = setTimeout(async () => {
      this._restartTimer = null;
      if (!this.enabled) return;
      await this._stop();
      await this._start();
    }, delay);
    this._restartTimer.unref?.();
  }

  async _stop() {
    this._generation += 1;
    if (this._restartTimer) {
      clearTimeout(this._restartTimer);
      this._restartTimer = null;
    }
    const capture = this.capture;
    this.capture = null;
    if (capture && capture.exitCode === null && !capture.killed) {
      try { capture.kill("SIGTERM"); } catch {}
    }
    const stt = this.stt;
    this.stt = null;
    try { stt?.close?.(); } catch {}
    if (this.listening) {
      this.listening = false;
    }
  }

  async destroy() {
    this.enabled = false;
    await this._stop();
    await super.destroy?.();
  }
}
