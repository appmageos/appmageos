import { Logger } from "@appmage/app-sdk";
import { tr } from "./words.js";

const FORMATS = ["audio/ogg;codecs=opus", "audio/webm;codecs=opus", "audio/webm", "audio/mp4"];

/** Why the microphone can't be used, in words. */
export function microphoneProblem(error) {
  if (["NotFoundError", "OverconstrainedError"].includes(error?.name)) return "No microphone was found. Connect one and try again.";
  if (["NotAllowedError", "SecurityError"].includes(error?.name)) return "Chat is not allowed to use the microphone.";
  return "The microphone could not be started. Another app may be using it.";
}

async function base64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

/**
 * Records a voice message (docs/usage.md V1-V5). It belongs to the conversation it was begun in and, once stopped, is a
 * file of what is written there: saved with the draft and sent with it. One recording at a time.
 */
export class VoiceRecorder {
  static MAX_MS = 30 * 60_000;
  /** How often what was recorded is put on the disk: a crash costs at most this much. */
  static KEEP_MS = 5000;
  get log() { return this._log || (this._log = new Logger(this.constructor.name)); }

  /** @param {import("./ChatStateStore.js").ChatStateStore} store @param {() => void} changed the state is another one */
  constructor(store, changed = () => {}) {
    Object.assign(this, { store, changed, current: null });
  }

  /** "asking" for the microphone, "recording", "saving", or "unsaved": it could not be stored and is still here. */
  get status() { return this.current?.status || "idle"; }
  get conversationId() { return this.current?.conversationId || null; }
  get elapsedMs() { return this.current ? (this.current.endedAt || Date.now()) - (this.current.startedAt || Date.now()) : 0; }

  _set(note, patch) { Object.assign(note, patch); this.changed(); }

  async start(conversationId) {
    if (this.current) return { success: false, error: "A voice message is being recorded already." };
    const note = this.current = { conversationId, status: "asking", id: globalThis.crypto.randomUUID(), chunks: [], kept: 0 };
    this.changed();
    try {
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") throw new Error("Recording is not supported here");
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (this.current !== note) { stream.getTracks().forEach((t) => t.stop()); return { success: false, error: "Nothing was recorded. Check the microphone and try again." }; }
      note.stream = stream;
      const mimeType = FORMATS.find((type) => MediaRecorder.isTypeSupported(type));
      note.recorder = new MediaRecorder(stream, { ...(mimeType ? { mimeType } : {}), audioBitsPerSecond: 32_000 });
      note.recorder.addEventListener("dataavailable", (event) => { if (event.data?.size) note.chunks.push(event.data); });
      // Also when the microphone is unplugged: what was recorded until then is kept.
      note.recorder.addEventListener("stop", () => { if (this.current === note && note.status === "recording") void this.finish(); note.stopped?.(); });
      note.recorder.start(1000);
      note.limit = setTimeout(() => void this.finish(), VoiceRecorder.MAX_MS);
      this._set(note, { status: "recording", startedAt: Date.now() });
      note.keeper = setInterval(() => void this._keep(note), VoiceRecorder.KEEP_MS);
      return { success: true };
    } catch (error) {
      this.log.warn("The microphone was not started", { name: error?.name, error: error?.message });
      this._release(note);
      if (this.current === note) this.current = null;
      this.changed();
      return { success: false, error: microphoneProblem(error) };
    }
  }

  /** Stores what was recorded since the last time. What could not be stored goes with the next piece. */
  _keep(note) {
    const from = note.kept, to = note.chunks.length;
    if (note.keeping || to === from) return note.keeping;
    note.keeping = (async () => {
      try {
        const data = await base64(new Blob(note.chunks.slice(from, to)));
        const res = await this.store.finalRpc("ChatRpc.keepVoicePiece", { recordingId: note.id, conversationId: note.conversationId, from, durationMs: Date.now() - note.startedAt, data });
        if (res?.success) note.kept = to;
        else if (res?.fromStart) note.kept = 0; // what was kept is in the message box already: all of it goes again
      } catch (error) { this.log.warn("A piece of the recording was not kept", { error: error?.message }); }
    })().finally(() => { note.keeping = null; });
    return note.keeping;
  }

  /** The pieces are not needed any more: the message box has the recording, or it was thrown away. */
  async _forget(note) {
    await note.keeping;
    await this.store.finalRpc("ChatRpc.discardVoiceNote", { recordingId: note.id });
  }

  _release(note) {
    clearTimeout(note.limit); clearInterval(note.keeper);
    note.stream?.getTracks().forEach((track) => track.stop());
    note.stream = null;
  }

  /** Stops, and puts the recording into its conversation's message box. Called again it tries again to store it. */
  finish() {
    const note = this.current;
    if (!note) return Promise.resolve({ success: true });
    if (note.status === "asking") { this.discard(); return Promise.resolve({ success: true }); }
    note.finishing ||= this._finish(note).finally(() => { note.finishing = null; });
    return note.finishing;
  }

  async _finish(note) {
    this._set(note, { status: "saving", endedAt: note.endedAt || Date.now() });
    if (note.recorder.state !== "inactive") await new Promise((resolve) => { note.stopped = resolve; note.recorder.stop(); });
    this._release(note);
    let saved = null;
    try {
      await note.keeping;
      const data = await base64(new Blob(note.chunks, { type: note.recorder.mimeType }));
      saved = await this.store.finalRpc("ChatRpc.saveVoiceNote", { data, durationMs: note.endedAt - note.startedAt, recordingId: note.id });
    } catch (error) { this.log.warn("A voice message was not stored", { error: error?.message }); }
    if (this.current !== note) return { success: true }; // thrown away meanwhile
    if (saved?.success) {
      this.current = null;
      this.store.compose.addFiles(note.conversationId, [saved.file]);
      this.changed();
      void this.store.compose.of(note.conversationId).session.flush().then((stored) => stored && this._forget(note)).catch((error) => this.log.warn("The pieces of a recording were left", { error: error?.message }));
      return { success: true };
    }
    if (saved?.code === "EMPTY_RECORDING") { this.current = null; this.changed(); return { success: false, error: saved.error }; }
    this._set(note, { status: "unsaved", problem: tr(saved?.error || "The recording could not be saved. It is still here: try again.") });
    return { success: false, error: saved?.error || "The recording could not be saved. It is still here: try again." };
  }

  /** Throws the recording away. */
  discard() {
    const note = this._leave();
    if (note?.startedAt) void Promise.all([this._forget(note), this.store.compose.discardRecording(note.conversationId, note.id)]).catch((error) => this.log.warn("The pieces of a thrown away recording were left", { error: error?.message }));
  }

  _leave() {
    const note = this.current;
    this.current = null;
    if (!note) return null;
    if (note.recorder && note.recorder.state !== "inactive") note.recorder.stop();
    this._release(note);
    this.changed();
    return note;
  }

  /** For leaving: true once there is no recording that would be lost. */
  async flush() {
    await this.finish();
    return !this.current;
  }

  /** The view goes away. A recording still running then was not thrown away: its pieces stay and are offered again. */
  destroy() { this.changed = () => {}; this._leave(); }
}
