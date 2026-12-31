// Voice mode from MageLink: the browser's microphone feeds this machine's own
// Assistant voice pipeline, and the reply audio goes back, on the device channel's encrypted
// records (over its WebRTC data channel when that is up).
//
//   device -> machine  {t:"audio", d:<base64 s16le mono 16 kHz>}
//   machine -> device  {t:"voice", kind:"audio", d:<base64 s16le mono 24 kHz>}
//                      {t:"voice", kind:"event", data:<agentResponse: voice_transcript, status,
//                                                       interrupt, model_status>}
//                      {t:"voice", kind:"ended"}
//
// It is the same SocketVoiceSession the Assistant window's "webaudio" transport uses; only its
// socket is this channel. One voice session per channel.
//
// It goes on while the computer's screen is locked: the microphone is the phone's own. What makes it such a
// conversation is this channel, which only the bridge opens, never a field of a request. It ends with the channel.
import { BaseClass } from "../../../../../user-session-server/src/runtime-kit/index.js";
import { SocketVoiceSession } from "../../core/voice/SocketVoiceSession.js";
import { resolveRealtimeVoiceAgentConfig } from "../resolveRealtimeVoiceAgentConfig.js";

/** Largest audio record accepted from a device (about 1 s of 16 kHz s16le, base64). */
export const MAX_AUDIO_RECORD = 48 * 1024;

/** A socket-shaped sink: what SocketVoiceSession emits becomes channel messages. */
export class ChannelVoiceSocket {
  constructor(send) { this.send = send; this.voiceSession = null; }
  emit(name, data) {
    if (name === "audio_out" && typeof data?.audio === "string" && data.audio) return this.send({ t: "voice", kind: "audio", d: data.audio });
    if (name === "agentResponse") return this.send({ t: "voice", kind: "event", data: data ?? null });
    if (name === "voice_session_ended") return this.send({ t: "voice", kind: "ended" });
  }
  on() {}
  off() {}
}

export class RemoteVoice extends BaseClass {
  /**
   * @param {object} options
   * @param {object} options.appServer
   * @param {(message: object) => void} options.send   sends one channel message
   * @param {Function} [options.sessionFactory]         (appServer, socket, agentConfig, context) => session; tests
   */
  constructor({ appServer, send, sessionFactory = null }) {
    super(appServer);
    this.appServer = appServer;
    this.socket = new ChannelVoiceSocket(send);
    this.sessionFactory = sessionFactory || ((...args) => new SocketVoiceSession(...args));
    this.session = null;
    this.muted = false;
    this.attempt = 0;
  }

  get active() { return Boolean(this.session && !this.session.isStopped); }

  async start({ threadId = null, requestContext = null } = {}) {
    if (this.active) return { success: true, already: true };
    const attempt = ++this.attempt;
    const service = await this.appServer.getService("AIAgentService");
    const settings = service?.settingsStore ? await service.settingsStore.read() : {};
    const agentConfig = await resolveRealtimeVoiceAgentConfig(service, settings);
    if (attempt !== this.attempt) throw Object.assign(new Error("The connection ended."), { code: "CHANNEL_CLOSED" });
    const session = this.sessionFactory(this.appServer, this.socket, agentConfig, {
      threadId: threadId || "magelink-voice",
      source: "magelink",
      remote: true, // the phone's microphone and loudspeaker: nothing is said aloud at the computer
      requestContext,
    });
    this.session = session;
    this.socket.voiceSession = session;
    this.muted = false;
    try {
      await session.start();
    } catch (error) {
      this.session = null;
      await session.stop?.().catch?.(() => {});
      throw error;
    }
    this.log.info("RemoteVoice: started", { threadId: threadId || null });
    return { success: true, input: { rate: 16000, format: "s16le", channels: 1 }, output: { rate: 24000, format: "s16le", channels: 1 } };
  }

  /** One microphone chunk from the device; ignored while muted or without a session. */
  audio(d) {
    if (!this.active || this.muted || typeof d !== "string" || !d || d.length > MAX_AUDIO_RECORD) return false;
    this.session.receiveAudio(d);
    return true;
  }

  setMuted(muted) {
    this.muted = Boolean(muted);
    return { muted: this.muted };
  }

  interrupt() {
    const engine = this.session?.engine;
    engine?.interrupt?.();
    this.socket.emit("agentResponse", { type: "interrupt", agentName: this.session?.agentConfig?.name || null });
    return { success: true };
  }

  async stop() {
    this.attempt++; // a start still under way ends too
    const session = this.session;
    this.session = null;
    if (!session) return { success: true, stopped: false };
    await session.stop();
    this.log.info("RemoteVoice: stopped");
    return { success: true, stopped: true };
  }
}
