// AssistantVoiceSession -- one voice call of the Assistant: the shared ServerVoiceClient, the call's
// state (listening, thinking, speaking, muted, the spoken word) and its transcript, folded into a
// "voice_session" row the way the conversation shows it. Two users, one each per call:
// AssistantVoiceOverlay (the orb and panel, on the Voice conversation) and the Assistant window's
// voice conversation button (OsAgentApp, on the thread open in the window, its rows in that window's
// message list). The audio itself stays in the session server.
import { ServerVoiceClient } from "@appmage/app-sdk/voice";
import { WIFI_SETTINGS_LAUNCH } from "@appmage/app-sdk/component";

/**
 * Why realtime voice cannot start, as a translation key, or null when it can.
 * AssistantReadiness (agentConfig.readiness) comes first: offline, a network sign-in,
 * AppMage Cloud unreachable or no account each have their own sentence; the way to voice is the
 * AppMage Account, not a speech provider's name.
 * @param {object|null} agentConfig AiAgentRpc.getAgentSettings
 */
export function voiceUnavailableMessage(agentConfig) {
  const readiness = typeof agentConfig?.readiness?.reason === "string" ? agentConfig.readiness : null;
  // Readiness is the one answer: when it says voice works, an older copy of the
  // settings' voiceMode (read before the AppMage Account sign-in finished) never says otherwise.
  if (readiness?.voice === true) return null;
  // The server's voice sentence first (AssistantReadiness.voiceMessage): "Voice needs your
  // AppMage Account.", an own AI account without voice, offline...
  if (readiness && !readiness.voice && readiness.voiceMessage) return readiness.voiceMessage;
  if (readiness && !readiness.voice && readiness.message) return readiness.message;
  const voiceMode = agentConfig?.voiceMode;
  const available = Boolean(voiceMode ? voiceMode.available : (agentConfig?.sttRealtimeAvailable !== false));
  if (available && (!readiness || readiness.voice)) return null;
  const missing = voiceMode?.missing || [];
  const speech = missing.includes("stt-realtime") || missing.includes("tts-streaming");
  if (missing.includes("chat")) return "Choose how the Assistant gets its AI: sign in to your AppMage Account, add your own AI account, or use on-device AI.";
  // On-device chat works; voice comes from AppMage Cloud or one's own Deepgram (ai/voicePolicy.js;
  // on-device voice only when picked in Settings).
  if (speech && readiness?.reason === "local-only") return "On-device AI is answering chat. For voice, sign in to your AppMage Account or add your own Deepgram account.";
  return "Voice needs your AppMage Account or your own Deepgram account.";
}

/** How long voice waits for an AppMage Account sign-in under way before it shows where it is. */
export const CONNECTING_WAIT_MS = 20_000;

/**
 * While the AppMage Account is being connected (readiness.connecting), wait for the next
 * readiness instead of showing an error, at most `deadlineMs`: resolves to the newest readiness
 * (the one that ended the wait, or the last one at the deadline). No polling: `subscribe(cb)` is
 * the pushed "assistant-readiness-changed" and returns its unsubscribe.
 */
export function waitWhileConnecting(readiness, subscribe, { deadlineMs = CONNECTING_WAIT_MS } = {}) {
  if (!readiness?.connecting || typeof subscribe !== "function") return Promise.resolve(readiness);
  return new Promise((resolve) => {
    let latest = readiness;
    let off = null;
    const done = () => { clearTimeout(timer); try { off?.(); } catch { /* already gone */ } resolve(latest); };
    const timer = setTimeout(done, deadlineMs);
    off = subscribe((next) => {
      if (typeof next?.reason !== "string") return;
      latest = next;
      if (!next.connecting) done();
    });
  });
}

/**
 * Says why voice can't start from its pre-recorded clip (AiAgentRpc.saySystemSentence: no live
 * speech needed; nothing plays when there is no clip for the language). The clip's key is the
 * readiness's voiceMessageKey, else the sentence itself (its message key).
 */
export function sayVoiceNotice(rpc, readiness, message, log = null) {
  const key = readiness?.voiceMessageKey || message;
  if (!key || typeof rpc !== "function") return Promise.resolve(false);
  return Promise.resolve(rpc("AiAgentRpc.saySystemSentence", { key }))
    .then((result) => Boolean(result?.played))
    .catch((error) => { log?.warn?.("Voice notice not said", { error: error?.message }); return false; });
}

/** The action that goes with voiceUnavailableMessage(): the voice one when the server gave one. */
export function voiceUnavailableAction(readiness) {
  if (!readiness || readiness.voice) return null;
  if (readiness.voiceMessage) return readiness.voiceAction || null;
  return readiness.action || null;
}

/** What a readiness action opens (DesktopAppRegistryRpc), or null for none (retry: just ask again). */
export function readinessActionTarget(action, readiness = null) {
  if (action === "account-sign-in") return { method: "DesktopAppRegistryRpc.launchApp", params: { id: "org.appmage.Settings", tab: "appmage-account" } };
  // The same page as the availability resolver's "Open Wi-Fi settings" (WIFI_SETTINGS_LAUNCH).
  if (action === "network-settings") return { method: "DesktopAppRegistryRpc.launchApp", params: { ...WIFI_SETTINGS_LAUNCH } };
  if (action === "network-sign-in") {
    return readiness?.captivePortalUrl
      ? { method: "DesktopAppRegistryRpc.openUrl", params: { url: readiness.captivePortalUrl } }
      : { method: "DesktopAppRegistryRpc.launchApp", params: { ...WIFI_SETTINGS_LAUNCH } };
  }
  return null;
}

/** The button's words for a readiness action (translation keys). */
export const READINESS_ACTION_LABELS = Object.freeze({
  "account-sign-in": "Sign in to your AppMage Account",
  "network-settings": "Open network settings",
  "network-sign-in": "Sign in to this network",
});

/** A fresh "voice_session" row (what the conversation and the card read). */
export function newVoiceSessionRow(makeId) {
  const now = Date.now();
  return { id: makeId(), role: "voice_session", isVoice: true, sessionActive: true, startTime: now, exchanges: [], timestamp: now };
}

/**
 * Folds one transcript event into the session row: an interim line is replaced by the next one of
 * the same speaker until it is final. Returns { changed, isFinal }.
 */
export function foldVoiceTranscript(session, data, makeId) {
  if (!session || !data) return { changed: false, isFinal: false };
  const exchanges = session.exchanges || (session.exchanges = []);
  let speaker = null;
  let text = "";
  let isFinal = false;
  if (data.speaker === "user" || data.userText) {
    speaker = "user";
    text = String(data.text || data.userText || "").trim();
    isFinal = Boolean(data.isFinal || (data.userText && !data.interim));
  } else if (data.speaker === "assistant" || data.speaker === "bot" || data.assistantText) {
    speaker = "assistant";
    text = String(data.text || data.assistantText || "").trim();
    isFinal = Boolean(data.isFinal || (data.assistantText && !data.interim));
  }
  if (!speaker || !text) return { changed: false, isFinal: false };
  const last = exchanges[exchanges.length - 1];
  if (last && last.role === speaker && last.isInterim) {
    last.content = text;
    if (isFinal) delete last.isInterim;
  } else {
    exchanges.push({ id: makeId(), role: speaker, content: text, timestamp: Date.now(), ...(!isFinal ? { isInterim: true } : {}) });
  }
  return { changed: true, isFinal };
}

/** Closes a session row: no longer live, its exchanges as one text. */
export function endVoiceSessionRow(session) {
  if (!session) return;
  session.sessionActive = false;
  session.endTime = Date.now();
  session.content = (session.exchanges || []).map((e) => `**${e.role === "user" ? "User" : "Assistant"}**: ${e.content}`).join("\n\n");
}

let idSeq = 0;
const makeId = () => `vs-${Date.now().toString(36)}-${(idSeq++).toString(36)}`;

export class AssistantVoiceSession {
  /**
   * @param {{ rpc: Function, socket: object, log?: object, onChange?: Function, onLevel?: Function, onError?: Function, onEnded?: Function, client?: object, rows?: Function }} options
   * `client` is for tests (a ServerVoiceClient stand-in). `rows` returns the message list the call's
   * "voice_session" row goes into (the window's conversation); by default the session keeps its own.
   */
  constructor({ rpc, socket, log = null, onChange = () => {}, onLevel = () => {}, onError = () => {}, onEnded = () => {}, client = null, rows = null } = {}) {
    this.rpc = rpc;
    this.socket = socket;
    this.log = log;
    this.onChange = onChange;
    this.onLevel = onLevel;
    this.onError = onError;
    this.onEnded = onEnded;
    this._client = client;
    this.enabled = false; // a call is on (connecting or live)
    this.status = "idle";
    this.muted = false; // this conversation's own Mute, or typing in the pill
    this.typing = false;
    this.microphoneOff = false; // the computer's switches, as the server tells them
    this.soundOff = false;
    this.modelStatus = null;
    this.step = null;
    this.spoken = null;
    this.rms = 0;
    this.ownRows = [];
    this.rows = rows || (() => this.ownRows);
    this.active = null; // the live voice_session row
  }

  /** The message list the call's rows live in. */
  get messages() { return this.rows() || this.ownRows; }

  get client() {
    if (!this._client) {
      this._client = new ServerVoiceClient({ rpc: this.rpc, socket: this.socket, log: this.log });
    }
    if (!this._bound) this._bind(this._client);
    return this._client;
  }

  _bind(client) {
    this._bound = true;
    client.on("start", () => {
      this.enabled = true;
      this.status = "listening";
      this.modelStatus = null;
      this.rms = 0;
      this.muted = false;
      this._ensureRow();
      this.onChange();
    });
    client.on("switches", ({ microphoneOff, soundOff }) => {
      const back = this.microphoneOff && !microphoneOff;
      this.microphoneOff = Boolean(microphoneOff);
      this.soundOff = Boolean(soundOff);
      // The computer's microphone switched on again brings the voice back; typing still pauses it.
      if (back && this.muted && !this.typing) void this._mute(false);
      this.onChange();
    });
    client.on("volume", (rms) => { this.rms = rms; this.onLevel(rms); });
    client.on("status", (status) => {
      this.status = status || "listening";
      if (status !== "thinking") this.step = null;
      this.onChange();
    });
    // What the Assistant is doing right now ("Searching the web").
    client.on("step", (label) => { this.step = label || null; this.onChange(); });
    // First-time voice: the STT/TTS model download progress, shown until audio starts.
    client.on("modelStatus", (data) => { this.modelStatus = { phase: data.phase, percent: data.percent, kind: data.kind }; this.onChange(); });
    // The spoken reply for the caption, about 8 times a second.
    client.on("speechProgress", (data) => {
      const prev = this.spoken;
      const same = prev && prev.utteranceId === data.utteranceId;
      this.spoken = { utteranceId: data.utteranceId, text: data.text ?? (same ? prev.text : ""), charIndex: data.charIndex, cut: Boolean(data.cut) };
      this.onChange();
    });
    client.on("transcript", (data) => {
      this.modelStatus = null;
      this._ensureRow();
      const { changed } = foldVoiceTranscript(this.active, data, makeId);
      if (changed) this.onChange();
    });
    client.on("interrupt", () => { this.status = "listening"; this.onChange(); });
    client.on("error", (msg) => {
      this.log?.warn?.("Voice session error", { error: msg });
      this._reset({ dropEmpty: true });
      this.onError(msg || "Voice session error");
      this.onChange();
    });
    client.on("stop", (reason) => {
      this._reset({ dropEmpty: false });
      this.onEnded(reason);
      this.onChange();
    });
  }

  _ensureRow() {
    if (this.active && this.messages.includes(this.active)) return this.active;
    this.active = newVoiceSessionRow(makeId);
    this.messages.push(this.active);
    return this.active;
  }

  _reset({ dropEmpty }) {
    const wasOn = this.enabled;
    this.enabled = false;
    this.typing = this.microphoneOff = this.soundOff = false;
    this.status = "idle";
    this.modelStatus = null;
    this.spoken = null;
    this.step = null;
    if (this.active) {
      const list = this.messages;
      if (dropEmpty && !(this.active.exchanges || []).length) { if (list.includes(this.active)) list.splice(list.indexOf(this.active), 1); }
      else endVoiceSessionRow(this.active);
      this.active = null;
    }
    return wasOn;
  }

  /** Starts the call on `threadId`. Throws when the server could not start it. */
  async start({ threadId, agentName, activationId, source } = {}) {
    if (this.enabled || ["connecting", "listening", "speaking"].includes(this.status)) return false;
    const client = this.client;
    this.enabled = true;
    this.status = "connecting";
    this._ensureRow();
    this.onChange();
    try {
      await client.start({ agentName, threadId, activationId, source });
      return true;
    } catch (error) {
      this._reset({ dropEmpty: true });
      this.onChange();
      throw error;
    }
  }

  async stop() {
    if (!this.enabled && !this._client?.active) return;
    this._reset({ dropEmpty: false });
    this.onChange();
    try { await this._client?.stop(); } catch (error) { this.log?.warn?.("Stopping voice failed", { error: error?.message }); }
  }

  /** Nothing said now is heard: muted here, or the computer's microphone is off. */
  get microphoneSilent() { return this.muted || this.microphoneOff; }

  /** The person's own button. On also switches on the computer's microphone, else the button would do nothing. */
  async setMuted(muted) {
    if (!muted && this.microphoneOff) {
      try { await this.rpc("SystemRpc.setSystemControl", { type: "micMute", value: false }); } catch (error) { this.log?.warn?.("Switching the microphone on failed", { error: error?.message }); }
    }
    await this._mute(muted);
  }

  /** Typing pauses this conversation's microphone; the computer's switch stays as the person set it. */
  async pauseForTyping(on) {
    this.typing = Boolean(on);
    if (this.muted !== this.typing) await this._mute(this.typing);
  }

  async _mute(muted) {
    const before = this.muted;
    this.muted = Boolean(muted);
    this.onChange();
    try { await this._client?.setMuted(this.muted); } catch (error) {
      // Never "muted" on screen while the microphone still listens.
      this.log?.warn?.("Muting voice failed", { error: error?.message });
      this.muted = before;
      this.onError(muted ? "The microphone couldn't be muted. It is still on." : "The microphone couldn't be turned on. Try again.");
      this.onChange();
    }
  }

  async interrupt() {
    try { await this._client?.interrupt(); } catch (error) {
      this.log?.warn?.("Interrupting voice failed", { error: error?.message });
      this.onError("That didn't work.");
      this.onChange();
      return;
    }
    this.status = "listening";
    this.onChange();
  }
}
