/** A reply's words as they are read out: no thoughts, code blocks or Markdown signs. */
export const spokenText = (content) => String(content || "")
  .replace(/<think>[\s\S]*?<\/think>/gi, "")
  .replace(/```[\s\S]*?```/g, "")
  .replace(/`([^`]+)`/g, "$1")
  .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
  .replace(/[*_~#]/g, "")
  .trim();

/** Reads one reply aloud at a time. The same button stops it; another reply takes over. */
export class ReadAloud {
  /**
   * @param {{ rpc: (method: string, params: object) => Promise<any>, socket?: object, changed: () => void,
   *   failed: (problem: "speech"|"stop", error?: Error) => void }} options
   */
  constructor({ rpc, socket = null, changed, failed }) {
    Object.assign(this, { rpc, socket, changed, failed });
    this.now = null; // { messageId, sessionId }
    this._ended = ({ sessionId } = {}) => { if (sessionId && this.now?.sessionId === sessionId) this._set(null); };
    socket?.on?.("audio-playback-ended", this._ended);
  }

  reading(messageId) { return this.now?.messageId === messageId; }

  _set(now) { this.now = now; this.changed(); }

  async toggle(message) {
    if (this.reading(message.id)) { await this.stop(); return; }
    if (!(await this.stop())) return;
    const text = spokenText(message.content);
    if (!text) { this.failed("speech"); return; }
    const mine = { messageId: message.id, sessionId: null };
    this._set(mine);
    try {
      const speech = await this.rpc("AiAgentRpc.synthesizeAvatarSpeech", { text });
      if (this.now !== mine) return; // stopped meanwhile
      if (!speech?.audioBase64) throw new Error("No speech in the answer");
      const playing = await this.rpc("AudioEngineRpc.playVoice", { audioBase64: speech.audioBase64, mimeType: speech.mimeType || "audio/mp3" });
      if (!playing?.sessionId) throw new Error("The speech was not played");
      if (this.now === mine) mine.sessionId = playing.sessionId;
      else await this.rpc("AudioEngineRpc.stopPlay", { sessionId: playing.sessionId });
    } catch (error) {
      if (this.now === mine) this._set(null);
      this.failed("speech", error);
    }
  }

  /** True once nothing is read any more. */
  async stop() {
    const now = this.now;
    if (!now) return true;
    try {
      if (now.sessionId) await this.rpc("AudioEngineRpc.stopPlay", { sessionId: now.sessionId });
      if (this.now === now) this._set(null);
      return true;
    } catch (error) {
      this.failed("stop", error);
      return false;
    }
  }

  destroy() {
    this.socket?.off?.("audio-playback-ended", this._ended);
    if (this.now?.sessionId) void this.rpc("AudioEngineRpc.stopPlay", { sessionId: this.now.sessionId }).catch(() => {});
    this.now = null;
  }
}
