// server/core/voice/SocketVoiceSession.js
// 100% AppBuilder Framework SocketVoiceSession.
// Manages real-time full duplex audio_in/audio_out streaming and lifecycle over Socket.IO.

import { EventEmitter } from "events";
import { VoiceEngineFactory } from "./engines/VoiceEngineFactory.js";
import { joinConversation } from "./callConversation.js";
import { Logger } from "../../../../../user-session-server/src/runtime-kit/index.js";

export class SocketVoiceSession extends EventEmitter {
  constructor(appServer, socket, agentConfig, context) {
    super();
    this.appServer = appServer;
    this.socket = socket;
    this.agentConfig = agentConfig;
    this.context = context; // { userId, threadId, ... }
    this.log = Logger.getLogger("voice-session", "SocketVoiceSession");
    this.engine = null;
    this.callId = `voice-session-${Date.now()}`;
    this.isStopped = false;
    this.startTime = Date.now();
  }

  async start() {
    this._leave = await joinConversation(this.appServer, this);
    this.log.info(`Starting SocketVoiceSession ${this.callId} for agent ${this.agentConfig.name || "Assistant"}`);

    const engineContext = {
      callId: this.callId,
      mode: "local",
      direction: "inbound",
      agentConfig: this.agentConfig,
      systemContext: this.context,
      requestContext: this.context.requestContext,
    };

    this.engine = await VoiceEngineFactory.create(this.appServer, engineContext);
    if (this.isStopped) { this.engine = null; throw new Error("The call was ended while it started"); }

    this.engine.on("audio_chunk", (chunk) => {
      if (this.isStopped) return;
      let base64 = "";
      if (Buffer.isBuffer(chunk)) {
        base64 = chunk.toString("base64");
      } else if (chunk instanceof ArrayBuffer) {
        base64 = Buffer.from(chunk).toString("base64");
      } else if (chunk?.buffer instanceof ArrayBuffer) {
        base64 = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString("base64");
      } else if (typeof chunk === "string") {
        base64 = chunk;
      }
      this.socket.emit("audio_out", { audio: base64 });
    });

    // Barge-in: the client stops its playback when the engine stops speaking (not on every word
    // heard: its own echo did that and cut replies off).
    this.engine.on("speech_stopped", () => {
      if (this.isStopped) return;
      this.socket.emit("agentResponse", { type: "interrupt", agentName: this.agentConfig.name });
    });

    // Real-time live transcript for typing animation
    this.engine.on("transcript", (data) => {
      if (this.isStopped) return;
      this.socket.emit("agentResponse", {
        type: "voice_transcript",
        agentName: this.agentConfig.name,
        speaker: data.speaker,
        text: data.text,
        isFinal: data.isFinal,
      });
    });

    // First-time-trigger UX fix: same real download/load-model progress forwarding as
    // PipeWireVoiceSession.js -- see ServerVoiceClient.js's "model_status" case.
    this.engine.on("model_status", (data) => {
      if (this.isStopped) return;
      this.socket.emit("agentResponse", { type: "model_status", agentName: this.agentConfig.name, ...data });
    });

    this.engine.on("bot_speech_start", () => {
      this.socket.emit("agentResponse", { type: "status", status: "speaking", agentName: this.agentConfig.name });
    });

    this.engine.on("bot_speech_end", () => {
      this.socket.emit("agentResponse", { type: "status", status: "idle", agentName: this.agentConfig.name });
    });

    this.engine.on("error", () => this.stop());
    this.engine.on("hangup", () => this.stop());

    const engine = this.engine;
    if (!this.isStopped) await engine.start();
    if (this.isStopped) { // ended while connecting: the connection made meanwhile is closed too
      this.engine = null;
      await engine.stop();
      throw new Error("The voice session ended while it was starting");
    }
    engine.onMediaReady?.();
    if (!this.context.remote && !this.isStopped) {
      const audio = await Promise.resolve(this.appServer.getService("AudioEngineService")).catch(() => null);
      if (!this.isStopped) this._releaseDuck = audio?.beginVoiceDucking?.();
    }
  }

  receiveAudio(audioBuffer) {
    if (this.isStopped || !this.engine) return;
    let chunk = audioBuffer;
    if (typeof chunk === "string") {
      chunk = Buffer.from(chunk, "base64");
    } else if (chunk?.audio && typeof chunk.audio === "string") {
      chunk = Buffer.from(chunk.audio, "base64");
    } else if (chunk instanceof ArrayBuffer) {
      chunk = Buffer.from(chunk);
    } else if (chunk?.buffer instanceof ArrayBuffer) {
      chunk = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    } else if (chunk && typeof chunk === "object") {
      if (Array.isArray(chunk.data)) {
        chunk = Buffer.from(chunk.data);
      } else {
        const values = Object.values(chunk);
        chunk = Buffer.from(values);
      }
    }
    if (chunk && chunk.length > 0) {
      this.engine.writeAudioFrame(chunk);
    }
  }

  async stop() {
    if (this.isStopped) return;
    this.isStopped = true;
    this._releaseDuck?.();
    this._leave?.();
    this.log.info(`Stopping SocketVoiceSession ${this.callId}`);

    if (this.engine) {
      try {
        await this.engine.stop();
      } catch (e) {
        this.log.error(`Error stopping engine for session ${this.callId}:`, e);
      }
      this.engine.removeAllListeners();
      this.engine = null;
    }

    this.socket.emit("voice_session_ended");
    this.emit("finished");
    this.removeAllListeners();

    if (this.socket.voiceSession === this) {
      this.socket.voiceSession = null;
    }
  }
}
