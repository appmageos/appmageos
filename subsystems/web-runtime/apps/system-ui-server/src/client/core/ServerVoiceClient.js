import { Logger } from "./Logger.js";

/**
 * Control/metadata client for AppMageOS-native voice. PipeWire audio remains in
 * the session server; the web surface receives only status, transcript, and RMS.
 */
export class ServerVoiceClient {
  constructor({ rpc, socket, log } = {}) {
    this.rpc = rpc;
    this.socket = socket;
    this.log = log || new Logger(this.constructor.name);
    this.listeners = new Map();
    this.active = false;
    this.desiredActive = false;
    this.startPromise = null;
    this.voiceSessionId = null;
    // Voice events go to every window. Each carries its session's id; act only on our own.
    // Before start() returns the id isn't known yet, so early events are accepted.
    this._isMine = data => !data?.voiceSessionId || !this.voiceSessionId || data.voiceSessionId === this.voiceSessionId;
    this._onAgentResponse = data => {
      if (!this._isMine(data)) return;
      if (data?.type === "voice_transcript") this.emit("transcript", data);
      else if (data?.type === "status") this.emit("status", data.status);
      else if (data?.type === "interrupt") this.emit("interrupt");
      else if (data?.type === "error") this.emit("error", data.message);
      // Where the spoken reply is (SpokenWordsTracker on the server).
      else if (data?.type === "speech_progress") this.emit("speechProgress", data);
      else if (data?.type === "step") this.emit("step", data.label || null);
      // The computer's own microphone and sound switches: { microphoneOff, soundOff }.
      else if (data?.type === "switches") this.emit("switches", data);
      // First-time-trigger UX: real local-ai-engine download/load-model progress for the
      // STT/TTS runner behind this voice session (see CustomRealtimeVoiceEngine's onStatus
      // wiring) -- {kind: "stt"|"tts", phase: "downloading"|"loading_model", percent}.
      else if (data?.type === "model_status") this.emit("modelStatus", data);
    };
    this._onVoiceLevel = data => { if (this._isMine(data)) this.emit("volume", Number(data?.rms) || 0, data); };
    // The server ended our session (failure, phone call, another owner, reconnect): say so,
    // so the UI stops showing "Listening..." and the next start really starts.
    this._onEnded = data => {
      // Strict match: starting a session stops the previous one, whose end event must not be
      // mistaken for ours while our id is still unknown.
      if (!this.voiceSessionId || data?.voiceSessionId !== this.voiceSessionId) return;
      this._ended(data?.reason || "ended");
    };
    // After a transport reconnect, ask whether our session survived (its end event may have
    // been sent while we were disconnected).
    this._onReconnect = () => {
      if (!this.active || !this.voiceSessionId) return;
      Promise.resolve(this.rpc("RealtimeAiRpc.getVoiceSessionStatus", {}))
        .then(status => { if (this.active && status?.voiceSessionId !== this.voiceSessionId) this._ended("lost-on-reconnect"); })
        .catch(() => {});
    };
  }

  on(event, handler) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event).add(handler);
  }

  emit(event, ...args) {
    for (const handler of this.listeners.get(event) || []) {
      try { handler(...args); } catch (error) { this.log.warn?.("Server voice event handler failed", error); }
    }
  }

  async start({ agentName, threadId, activationId = null, source = null } = {}) {
    if (this.active || this.startPromise) return this.startPromise;
    this.desiredActive = true;
    this.socket?.on?.("agentResponse", this._onAgentResponse);
    this.socket?.on?.("agent:voice-level", this._onVoiceLevel);
    this.socket?.on?.("voice_session_ended", this._onEnded);
    this.socket?.on?.("connect", this._onReconnect);
    this.startPromise = (async () => {
      try {
        const payload = {
          agentName: agentName || undefined,
          threadId: threadId || undefined,
          activationId: activationId || undefined,
          source: source || undefined,
          transport: "pipewire",
        };
        const result = await this.rpc("RealtimeAiRpc.startVoiceSession", payload);
        if (result?.success === false) {
          throw new Error(result.reason || "Voice session could not acquire the microphone.");
        }
        this.voiceSessionId = result?.voiceSessionId || null;
        if (!this.desiredActive) {
          await this.rpc("RealtimeAiRpc.stopVoiceSession", this._sessionParams()).catch(() => {});
          this.voiceSessionId = null;
          return;
        }
        this.active = true;
        this.emit("start");
      } catch (error) {
        this._detach();
        throw error;
      } finally {
        this.startPromise = null;
      }
    })();
    return this.startPromise;
  }

  async stop() {
    this.desiredActive = false;
    if (this.startPromise) await this.startPromise.catch(() => {});
    if (this.active) await this.rpc("RealtimeAiRpc.stopVoiceSession", this._sessionParams()).catch(() => {});
    this.active = false;
    this.voiceSessionId = null;
    this._detach();
    this.emit("volume", 0);
  }

  async setMuted(muted) {
    return this.rpc("RealtimeAiRpc.setVoiceMuted", { muted: Boolean(muted), ...this._sessionParams() });
  }

  async interrupt() {
    await this.rpc("RealtimeAiRpc.interruptVoiceSession", this._sessionParams());
    this.emit("volume", 0);
  }

  _sessionParams() {
    return this.voiceSessionId ? { voiceSessionId: this.voiceSessionId } : {};
  }

  _ended(reason) {
    if (!this.active && !this.startPromise) return;
    this.active = false;
    this.desiredActive = false;
    this.voiceSessionId = null;
    this._detach();
    this.emit("volume", 0);
    this.emit("stop", reason);
  }

  _detach() {
    this.socket?.off?.("connect", this._onReconnect);
    this.socket?.off?.("agentResponse", this._onAgentResponse);
    this.socket?.off?.("agent:voice-level", this._onVoiceLevel);
    this.socket?.off?.("voice_session_ended", this._onEnded);
  }
}
