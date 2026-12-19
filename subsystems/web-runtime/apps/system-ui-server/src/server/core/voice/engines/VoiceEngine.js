// server/core/voice/engines/VoiceEngine.js
// 100% AppBuilder Framework VoiceEngine base class.

import { EventEmitter } from "events";
import { Logger } from "../../../../../../user-session-server/src/runtime-kit/index.js";

export class VoiceEngine extends EventEmitter {
  constructor(appServer, context) {
    super();
    this.appServer = appServer;
    this.context = context; // { callId, agentConfig, systemContext, ... }
    this.log = Logger.getLogger("voice-engine", `VoiceEngine:${this.constructor.name}`);

    this.inputSampleRate = 16000;
    this.outputSampleRate = 16000;
    this.requestContext = context.requestContext || null;
  }

  async start() {
    throw new Error("start() must be implemented");
  }

  async stop() {
    throw new Error("stop() must be implemented");
  }

  writeAudioFrame(buffer) {
    throw new Error("writeAudioFrame() must be implemented");
  }

  onMediaReady() {
    // Optional
  }

  interrupt() {
    // Optional
  }

  async speak(text) {
    throw new Error("speak() must be implemented");
  }

  getTranscript() {
    return this.fullTranscript || [];
  }

  runInRequestContext(callback) {
    const manager = this.appServer?.getContextManager?.();
    return manager?.run && this.requestContext
      ? manager.run(this.requestContext, callback)
      : callback();
  }
}
