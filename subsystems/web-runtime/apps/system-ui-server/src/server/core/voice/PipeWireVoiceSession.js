import { EventEmitter } from "events";
import { joinConversation, CONVERSATION_DELETED } from "./callConversation.js";
import { spawn as spawnProcess } from "child_process";
import { randomUUID } from "crypto";
import { access } from "fs/promises";
import { VoiceEngineFactory } from "./engines/VoiceEngineFactory.js";
import { SpokenWordsTracker } from "./SpokenWordsTracker.js";
import { PlaybackLevelSchedule, PLAYBACK_FRAME_MS } from "./PlaybackLevelSchedule.js";
import { systemSentencePlayer } from "./SystemSentencePlayer.js";
import { VOICE_SENTENCES } from "../../ai/systemSentences.js";
import { serverText } from "../../desktop/serverText.js";
import { SoundSwitches } from "../../helpers/sound-switches.js";

// From handing audio to the player to hearing it, about 150 ms. Lip sync, the edge glow and the caption follow
// the heard audio. (Earlier the voice also passed through the echo canceller's sink, one more 1024-frame
// quantum, ~21 ms; it now plays straight to the speakers.)
const OUTPUT_LATENCY_MS = 150;
// The reply plays through pacat (pipewire-pulse), not pw-cat. pw-cat (like pw-play) refills its stream from its
// main thread one buffer at a time, so a graph cycle that comes early finds nothing queued and plays a quantum of
// silence. While voice mode runs, the echo canceller links the speakers' monitor to the microphone, so playback
// is clocked by the microphone; on a test VM (a VM, no realtime) that clock runs cycles back to back, and every reply
// had holes of exactly one quantum (21.3 ms), as did a plain WAV played with pw-play. pipewire-pulse keeps this
// much audio in a buffer of its own and hands it over from its data thread, so no cycle comes up empty: 0 holes
// in the same test (2026-12-11). Stopping still kills the player, which drops that buffer at once.
export const PLAYER_BUFFER_MS = 200;
// The jitter buffer (_queueAudio): audio in hand before an empty player starts again, and the longest wait for it.
export const PREBUFFER_MS = 200;
export const MAX_HOLD_MS = 300;
// When PipeWire restarts (on a starved VM the kernel killed its realtime thread
// mid-reply, 2026-12-06), capture and playback wait for it to come back and reconnect, instead
// of ending the call. Retries back off over about 12 s; a capture that has delivered audio for
// HEALTHY_MS counts as recovered, so a later restart gets the full budget again.
const RECONNECT_DELAYS_MS = [300, 600, 1200, 2400, 3600, 4800];
const HEALTHY_MS = 5000;
import { Logger, childEnvironment, childInput } from "../../../../../user-session-server/src/runtime-kit/index.js";

const MIC_STATS_MS = 3000;

function normalizedRms(pcm) {
  if (!pcm?.length) return 0;
  let sum = 0;
  let samples = 0;
  for (let offset = 0; offset + 1 < pcm.length; offset += 2) {
    const value = pcm.readInt16LE(offset) / 32768;
    sum += value * value;
    samples++;
  }
  return samples ? Math.min(1, Math.sqrt(sum / samples)) : 0;
}

/**
 * Native local-voice transport. Audio never enters WebKit: pw-cat captures from the
 * centralized PipeWire WebRTC echo-cancelled source (appmage_echo_cancel_source) and
 * plays communication-role PCM while the shared VoiceEngine owns STT/agent/TTS.
 */
export class PipeWireVoiceSession extends EventEmitter {
  constructor(appServer, socket, agentConfig, context) {
    super();
    this.appServer = appServer;
    this.socket = socket;
    this.agentConfig = agentConfig;
    this.context = context;
    this.log = Logger.getLogger("voice-session", "PipeWireVoiceSession");
    this.callId = `pipewire-voice-${Date.now()}`;
    // Every event this session sends carries this id, so each window acts only on its own
    // session (events go to every connected client).
    this.voiceSessionId = context?.voiceSessionId || randomUUID();
    this.endReason = null;
    this._captureRestarts = 0;
    this.engine = null;
    this.capture = null;
    this.playback = null;
    this.isStopped = false;
    this.sequence = 0;
    this.muted = false;
    this.lastCaptureLevelAt = 0;
    this.captureSuppressed = false;
    // 2026-12-04 diagnosis: speech detected but no words came back. Every few seconds the mic
    // path logs what reached STT, so a stuck or muffled mic shows in the journal.
    this._micStats = null;
    this.captureResumeTimer = null;
    this.playbackQueuedUntil = 0;
    this.spokenWords = new SpokenWordsTracker({ latencyMs: OUTPUT_LATENCY_MS });
    this.levelSchedule = new PlaybackLevelSchedule({ rmsOf: normalizedRms, bytesPerMs: 48 });
    this._levelTimer = null;
    this._wordsTimer = null;
    this._wordsSent = { utteranceId: -1, textLength: -1, charIndex: -1 };
    this.playbackRms = 0;
    this.playbackRmsPeak = 0;
    this.bargeInFrames = 0;
    this.voiceVolume = 0.85;
    // The computer's switches, not this conversation's own Mute (`muted`).
    this.switches = new SoundSwitches(appServer, (now) => {
      if (now.microphoneOff) {
        this.engine?.clearCaptureHistory?.();
        this._emitVoiceZero();
      }
      this._tellSwitches();
    });
    this._sysControlHandler = null;
    this.spawn = spawnProcess;
  }

  _purpose() {
    return this.context?.threadId === "avatar-live" ? "avatar" : "assistant";
  }

  /** pacat arguments for the reply: 24 kHz mono from stdin to the default sink, PLAYER_BUFFER_MS buffered in pipewire-pulse. */
  _playbackArgs() {
    const purpose = this._purpose();
    return [
      "--playback", "--raw", "--rate=24000", "--channels=1", "--channel-map=mono", "--format=s16le",
      `--latency-msec=${PLAYER_BUFFER_MS}`, `--volume=${Math.round(this.voiceVolume * 65536)}`,
      `--client-name=appmage-${purpose}-voice`, `--stream-name=appmage-${purpose}-voice-playback`,
      "--property=media.role=Voice", `--property=node.name=appmage-${purpose}-voice-playback`,
    ];
  }

  /** pw-cat arguments for the microphone: the echo-cancelled source, 16 kHz mono to stdout. */
  _captureArgs() {
    const purpose = this._purpose();
    // Real bug caught live (2026-09-13): 60-echo-cancel.conf names this node "echo-cancel-source"
    // (source.props.node.name). pw-cat --target with an unresolvable name doesn't hard-fail; it
    // silently falls back to the default capture source, which produced total silence (STT
    // connects fine, zero transcripts) whenever the default source was anything else.
    // Playback goes to the default sink like every other sound. The canceller's
    // reference is that sink's monitor (monitor.mode in 60-echo-cancel.conf), so its voice is
    // cancelled wherever it plays. There is no "echo-cancel-sink" to play into any more.
    return [
      "--record", "--raw", "--rate", "16000", "--channels", "1", "--channel-map", "MONO",
      "--format", "s16", "--latency", "20ms", "--media-role", "Communication", "--properties",
      `application.name=appmage-${purpose}-voice node.name=appmage-${purpose}-voice-capture media.role=Communication`,
      "--target", "echo-cancel-source", "-",
    ];
  }

  async start() {
    this._leave = await joinConversation(this.appServer, this);
    // Load Voice category volume and duck background media
    try {
      const audioEngine = await this.appServer.getService("AudioEngineService");
      if (audioEngine) {
        const cats = audioEngine.getCategoryVolumes?.() || {};
        this.voiceVolume = (cats.voice ?? 85) / 100;
        if (!this.isStopped) this._releaseDuck = audioEngine.beginVoiceDucking?.();
      }
    } catch {}

    // Whether the microphone was off before; known before it is opened below.
    const switchesRead = this.switches.follow().read();

    this._sysControlHandler = (data) => {
      if (!data) return;
      if (data.type === "categoryVolume" && data.category === "voice") {
        this.voiceVolume = Math.max(0, Math.min(1.5, Number(data.value) / 100));
        if (this.playback?.pid) {
          this.spawn("wpctl", ["set-volume", "-p", String(this.playback.pid), this.voiceVolume.toFixed(2)], {
            stdio: ["ignore", "ignore", "ignore"],
            env: childEnvironment({ XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() || 1000}` })
          }).on("error", () => {});
        }
      }
    };

    const eventBus = this.appServer.getEventManager?.()?.local || this.appServer.eventManager?.local || this.appServer.eventManager;
    if (eventBus && typeof eventBus.on === "function") {
      eventBus.on("system-controls-changed", this._sysControlHandler);
    }

    this.engine = await VoiceEngineFactory.create(this.appServer, {
      callId: this.callId,
      mode: "local",
      direction: "inbound",
      agentConfig: this.agentConfig,
      systemContext: this.context,
      requestContext: this.context.requestContext,
      extraContext: {},
      emitTranscripts: true,
      localBargeInGate: true,
      // Overlap capture with local startup. Only the selected local recognizer gets this history.
      beginLocalCapture: async signal => {
        await switchesRead;
        if (!signal.aborted && !this.isStopped && !this.capture) this._spawnCapture();
      },
    });
    const engine = this.engine;
    if (!this.isStopped) {
      this._wireEngine();
      await engine.start();
      if (!this.isStopped && !engine.localSpeech) await new Promise((resolve) => setTimeout(resolve, 300));
    }
    // The engine reports a failed speech-recognition connect as a fatal error, which has
    // already ended this session -- don't go on to open the microphone. Ended while connecting
    // (the screen was locked): the connection made meanwhile is closed too.
    if (this.isStopped) {
      this.engine = null;
      await engine.stop();
      throw new Error("Speech recognition could not connect");
    }

    await switchesRead;
    const alreadyCapturing = Boolean(this.capture?.pid);
    if (!this.capture) this._spawnCapture();
    this._spawnPlayback();
    await Promise.all([alreadyCapturing ? null : this._awaitSpawn(this.capture, "capture"), this._awaitSpawn(this.playback, "playback")]);
    this.engine.onMediaReady?.();
    this._emitStatus("listening");
    this._tellSwitches();
  }

  /** What the pages of this conversation show: whether the computer's microphone or sound is off. */
  _tellSwitches() {
    if (!this.isStopped) this._emitClient("agentResponse", { type: "switches", ...this.switches.now });
  }

  /** Mic-path summary every MIC_STATS_MS: frames sent to STT vs held back, levels, and state. */
  _noteMic(rms, suppressed) {
    const now = Date.now();
    const st = (this._micStats ||= { since: now, sent: 0, held: 0, sumRms: 0, maxRms: 0, n: 0, speechRms: 0 });
    st[suppressed ? "held" : "sent"] += 1;
    st.sumRms += rms; st.n += 1; st.maxRms = Math.max(st.maxRms, rms);
    if (rms > 0.02) st.speechRms += 1;
    if (now - st.since < MIC_STATS_MS) return;
    this.log.info("Voice mic", {
      sentToStt: st.sent, heldBack: st.held, avgRms: Number((st.sumRms / Math.max(1, st.n)).toFixed(4)),
      maxRms: Number(st.maxRms.toFixed(4)), loudFrames: st.speechRms, suppressed: Boolean(this.captureSuppressed),
      playbackActive: now < this.playbackQueuedUntil + 250, botSpeaking: Boolean(this.engine?.botSpeaking), resumePending: Boolean(this.captureResumeTimer),
    });
    this._micStats = null;
  }

  _spawnCapture() {
    this.capture = this.spawn("pw-cat", this._captureArgs(), { env: childEnvironment(), stdio: ["ignore", "pipe", "pipe"] });
    this._wireCapture(this.capture);
    this._wireProcess(this.capture, "capture");
  }

  _wireCapture(captureProcess) {
    const startedAt = Date.now();
    captureProcess.stdout.on("data", chunk => {
      // Delivered audio for a while: PipeWire is back, so a later restart gets the full retry budget.
      if (this._captureRestarts && Date.now() - startedAt > HEALTHY_MS) this._captureRestarts = 0;
      if (this.isStopped || this.muted || this.switches.microphoneOff) {
        this._emitVoiceZero();
        return;
      }
      const captureRms = normalizedRms(chunk);
      this._noteMic(captureRms, false);

      // When the bot is actively speaking, suppress echo bleed into STT.
      // Prevent speaker audio from falsely triggering barge-in, while allowing intentional human speech to interrupt.
      // Since 2026-12-04: full duplex. The mic always reaches STT, also while the Assistant
      // speaks: the echo canceller removes most of its voice, and the engine drops transcripts
      // that repeat what it just said and stops speaking for anything else (your words). Holding
      // the mic back (half duplex) lost everything said over or right after a reply, and on a
      // laptop the loudness gate to break in needed shouting.
      this.engine?.writeAudioFrame(chunk, captureRms);
      if (this.captureSuppressed) return; // its own echo is not shown as the user's level
      const now = Date.now();
      if (now - this.lastCaptureLevelAt >= 50) {
        this.lastCaptureLevelAt = now;
        this._emitVoiceLevel(captureRms, "capture");
      }
    });
  }

  /** Voice turns call RPCs through the connection that started the session; a later start from a
   * live connection replaces a closed one (otherwise every call fails "RPC context no longer available"). */
  adoptRequestContext(requestContext) {
    if (!requestContext) return;
    this.context = { ...this.context, requestContext };
    if (this.engine) this.engine.requestContext = requestContext;
  }

  _wireEngine() {
    this.engine.on("audio_chunk", chunk => {
      if (this.isStopped) return;
      this._queueAudio(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    // what the jitter buffer holds goes out when the reply's audio is complete (its tail is never held back)
    this.engine.on("speech_audio_done", () => this._releaseHeld());
    this.engine.on("bot_speech_end", () => this._releaseHeld());
    this._wireEngineEvents();
  }

  /**
   * TTS audio arrives just in time (the reply's text streams into the speech service as it is written), so the
   * player's queue can run dry between chunks. (The 21.3 ms holes heard in every take on 2026-12-11 were not this:
   * they came from pw-cat itself, see PLAYER_BUFFER_MS.) When the queue is empty (a reply starting, or after it ran dry) the audio is
   * held until PREBUFFER_MS of it is in hand (at most MAX_HOLD_MS), then played back to back: the cushion absorbs
   * the arrival jitter. While audio is still queued, a chunk is written at once.
   */
  _queueAudio(pcm) {
    if (!this.held && this.playbackQueuedUntil - Date.now() <= 0) {
      this.held = { chunks: [], ms: 0, timer: setTimeout(() => this._releaseHeld(), MAX_HOLD_MS) };
    }
    if (this.held) {
      this.held.chunks.push(pcm);
      this.held.ms += (pcm.length / 48000) * 1000;
      if (this.held.ms >= PREBUFFER_MS) this._releaseHeld();
      return;
    }
    this._writePlayback(pcm);
  }

  _releaseHeld() {
    const held = this.held;
    if (!held) return;
    this.held = null;
    clearTimeout(held.timer);
    for (const pcm of held.chunks) this._writePlayback(pcm);
  }

  _dropHeld() {
    if (this.held) clearTimeout(this.held.timer);
    this.held = null;
  }

  _writePlayback(pcm) {
    if (this.isStopped || !childInput(this.playback)?.writable) return;
    try {
      childInput(this.playback).write(pcm, error => {
        if (error && error.code !== "EPIPE" && !this.isStopped) {
          this.log.warn(`Voice playback write failed: ${error.message}`);
        }
      });
    } catch (error) {
      if (error.code !== "EPIPE" && !this.isStopped) this.log.warn(`PipeWire playback write failed: ${error.message}`);
      return;
    }
    this.playbackRms = normalizedRms(pcm);
    this.playbackRmsPeak = Math.max(this.playbackRms, this.playbackRmsPeak * 0.95);
    const durationMs = (pcm.length / 48000) * 1000;
    const startsAt = Math.max(Date.now(), this.playbackQueuedUntil);
    this.playbackQueuedUntil = startsAt + durationMs;
    // The level is shown when this audio is heard, not now (it is queued ahead).
    this.levelSchedule.push(pcm, startsAt + OUTPUT_LATENCY_MS);
    this._startLevelTicker();
    this.spokenWords.addAudio(durationMs);
    this._startWordsTicker();
    this._refreshStatus();
  }

  _wireEngineEvents() {
    // The card shows the Assistant working (and the step) from the user's last word.
    this.engine.on("turn_start", () => this._refreshStatus());
    this.engine.on("turn_end", () => this._refreshStatus());
    this.engine.on("step", ({ label } = {}) => this._emitClient("agentResponse", { type: "step", label: label || null, agentName: this.agentConfig.name }));
    this.engine.on("speech_begin", () => { this.spokenWords.begin(); this._emitWords(true); });
    this.engine.on("speech_text", ({ text } = {}) => { this.spokenWords.setText(text); this._emitWords(); });
    this.engine.on("speech_clause_end", ({ text } = {}) => this.spokenWords.clauseEnd(text));
    this.engine.on("speech_audio_done", () => { this.spokenWords.audioComplete(); this._emitWords(); });
    // Playback stops only when the engine stops its speech (barge-in, a new turn, stop). Stopping
    // it on every word heard (user_speech_start) cut replies off mid-sentence: its own words
    // coming back through the mic killed the player while the engine went on "speaking" into
    // nothing (2026-12-08, the VM).
    this.engine.on("speech_stopped", () => {
      this._emitClient("agentResponse", { type: "interrupt", agentName: this.agentConfig.name });
      this._flushPlayback();
      this._emitVoiceZero();
    });
    this.engine.on("transcript", data => {
      if (data.speaker === "user" && data.isFinal) void this._personSpoke();
      this._emitClient("agentResponse", {
        type: "voice_transcript",
        agentName: this.agentConfig.name,
        speaker: data.speaker,
        text: data.text,
        isFinal: data.isFinal,
      });
    });
    // First-time-trigger UX fix: real download/load-model progress for the STT/TTS runners
    // (CustomRealtimeVoiceEngine's own onStatus wiring), forwarded the same way every other
    // engine event above is -- see ServerVoiceClient.js's "model_status" case client-side.
    this.engine.on("model_status", data => this._emitClient("agentResponse", {
      type: "model_status",
      agentName: this.agentConfig.name,
      ...data,
    }));
    this.engine.on("bot_speech_start", () => {
      if (!this.playback) this._spawnPlayback();
      this.captureSuppressed = true;
      this.bargeInFrames = 0;
      if (this.captureResumeTimer) clearTimeout(this.captureResumeTimer);
      this._refreshStatus();
    });
    this.engine.on("bot_speech_end", () => {
      const drainDelay = Math.max(250, Math.ceil(this.playbackQueuedUntil - Date.now()) + 300);
      this.captureResumeTimer = setTimeout(() => {
        this.captureSuppressed = false;
        this.captureResumeTimer = null;
        this.playbackQueuedUntil = 0;
        this.playbackRms = 0;
        this.playbackRmsPeak = 0;
        this.bargeInFrames = 0;
        this._emitVoiceZero();
        this._refreshStatus();
      }, drainDelay);
    });
    this.engine.on("hangup", (data = {}) => {
      if (!data.afterPlayback) { this.stop(); return; }
      // Let the goodbye finish playing before the call closes.
      const remaining = Math.max(0, Math.ceil(this.playbackQueuedUntil - Date.now())) + 400;
      setTimeout(() => this.stop(data.reason || "assistant-ended").catch((err) => this.log.warn(`Voice session stop failed: ${err.message}`)), remaining);
    });
    // Engine errors are fatal (speech recognition lost for good): report and end the session,
    // so it stops holding the microphone and the wake word resumes.
    this.engine.on("error", error => {
      this._emitClient("agentResponse", { type: "error", message: error.message });
      // An allowance used up mid-call is said first (CustomRealtimeVoiceEngine._onVoiceAllowance):
      // the session closes once that sentence has finished playing.
      // A sentence said from its clip (SystemSentencePlayer) holds the session until it has played.
      const remaining = Math.max(error?.afterPlayback ? Math.max(0, Math.ceil(this.playbackQueuedUntil - Date.now())) + 400 : 0, Number(error?.holdMs) || 0);
      const stop = () => this.stop(error?.allowance ? "allowance-used-up" : "engine-error").catch(err => this.log.warn(`Voice session stop failed: ${err.message}`));
      if (remaining) setTimeout(stop, remaining); else stop();
    });
  }

  _wireProcess(child, label) {
    child.stderr.on("data", chunk => {
      const message = chunk.toString().trim();
      if (message) this.log.warn(`pw-cat ${label}: ${message}`);
    });
    child.on("exit", (code, signal) => {
      if (this.isStopped || child.__appmageExpectedExit) return;
      if (label === "capture" && child === this.capture) {
        // The microphone is gone (PipeWire restarted, a device switched): wait for the audio
        // server and reconnect, backing off; end the session only when it doesn't come back,
        // instead of staying "listening" to nothing.
        const delay = RECONNECT_DELAYS_MS[this._captureRestarts];
        if (delay !== undefined) {
          this._captureRestarts += 1;
          this.log.warn(`PipeWire capture exited (${code ?? signal}); reconnecting in ${delay} ms`);
          setTimeout(() => this._reconnect("capture"), delay);
          return;
        }
        this._microphoneLost(`Microphone capture stopped (${code ?? signal})`);
        return;
      }
      if (label === "playback" && child === this.playback) {
        // Playback died under us: the next words go to a new pw-cat once PipeWire answers.
        this.playback = null;
        this.log.warn(`PipeWire playback exited (${code ?? signal}); reconnecting`);
        setTimeout(() => this._reconnect("playback"), RECONNECT_DELAYS_MS[0]);
        return;
      }
      if (code !== 0) {
        const message = `PipeWire ${label} exited unexpectedly (${code ?? signal})`;
        this.log.warn(message);
        this._emitClient("agentResponse", { type: "error", message });
      }
    });
  }

  /**
   * The microphone is gone for good: the pill says so in one plain sentence (the detail goes to
   * the log only), said from its clip when the audio server can play it, and the session ends.
   */
  async _microphoneLost(detail) {
    this.log.warn(detail);
    const key = VOICE_SENTENCES.microphone;
    const t = await serverText(this.appServer).catch(() => (k) => k);
    this._emitClient("agentResponse", { type: "error", message: t(key), sentenceKey: key });
    await systemSentencePlayer(this.appServer).play(key).catch(() => null);
    this.stop("capture-failed").catch(err => this.log.warn(`Voice session stop failed: ${err.message}`));
  }

  /** Whether the PipeWire socket is there to connect to (it is gone while PipeWire restarts). */
  async _audioServerReady() {
    const runtime = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`;
    const socket = process.env.PIPEWIRE_REMOTE?.startsWith("/") ? process.env.PIPEWIRE_REMOTE : `${runtime}/${process.env.PIPEWIRE_REMOTE || "pipewire-0"}`;
    return access(socket).then(() => true, () => false);
  }

  /** Reopen capture or playback once the audio server answers; capture keeps its retry budget. */
  async _reconnect(label) {
    if (this.isStopped) return;
    if (!(await this._audioServerReady())) {
      if (label === "capture") {
        // Still restarting: count this as another failed try, so the session ends if it never returns.
        const delay = RECONNECT_DELAYS_MS[this._captureRestarts];
        if (delay === undefined) {
          this.log.warn("PipeWire did not come back; ending the voice session");
          this._microphoneLost("Microphone capture stopped (audio server gone)");
          return;
        }
        this._captureRestarts += 1;
        setTimeout(() => this._reconnect("capture"), delay);
      } else {
        setTimeout(() => this._reconnect(label), RECONNECT_DELAYS_MS[1]);
      }
      return;
    }
    if (this.isStopped) return;
    if (label === "capture") this._spawnCapture();
    else if (!this.playback) this._spawnPlayback();
  }

  _spawnPlayback() {
    if (this.isStopped) return;
    const playback = this.spawn("pacat", this._playbackArgs(), { env: childEnvironment(), stdio: ["pipe", "ignore", "pipe"] });
    childInput(playback, error => {
      if (error.code === "EPIPE" || playback.__appmageExpectedExit || this.isStopped) return;
      this.log.warn(`PipeWire playback stdin failed: ${error.message}`);
    });
    this.playback = playback;
    this._wireProcess(playback, "playback");
  }

  _flushPlayback() {
    this._dropHeld();
    // The caption stops exactly where the audio stops (only a real stop cuts it).
    if (this.playback && this.spokenWords?.playing()) {
      const cut = this.spokenWords.cutNow(this.engine?._turn?.spokenText?.length ?? null);
      this._emitClient("agentResponse", { type: "speech_progress", ...cut });
      this._stopWordsTicker();
    }
    this.levelSchedule.clear();
    this._stopLevelTicker();
    const playback = this.playback;
    this.playback = null;
    if (playback) playback.__appmageExpectedExit = true;
    childInput(playback)?.destroy();
    playback?.kill("SIGKILL");
    this._emitVoiceZero();
  }

  _awaitSpawn(child, label) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 150);
      child.once("spawn", () => { clearTimeout(timer); resolve(); });
      child.once("error", error => { clearTimeout(timer); reject(new Error(`Unable to start PipeWire ${label}: ${error.message}`)); });
    });
  }

  /** Speaking while audio is playing, thinking while a turn works, else listening.
   * Sent only when it changes; rechecked when queued audio is due to finish. */
  _refreshStatus() {
    if (this.isStopped) return;
    const now = Date.now();
    const playing = now < this.playbackQueuedUntil;
    const status = playing ? "speaking" : this.engine?._turnActive ? "thinking" : "listening";
    clearTimeout(this._statusTimer);
    if (playing) {
      this._statusTimer = setTimeout(() => this._refreshStatus(), Math.ceil(this.playbackQueuedUntil - now) + 50);
      this._statusTimer.unref?.();
    }
    if (status === this._lastStatus) return;
    this._lastStatus = status;
    this._emitStatus(status);
  }

  _emitStatus(status) {
    this._emitClient("agentResponse", { type: "status", status, agentName: this.agentConfig.name });
  }

  _emitVoiceZero() {
    this._emitVoiceLevel(0, "idle");
  }

  _startLevelTicker() {
    if (this._levelTimer || this.isStopped) return;
    this._levelTimer = setInterval(() => {
      const now = Date.now();
      const level = this.levelSchedule.due(now);
      if (level !== null) this._emitVoiceLevel(level, "playback");
      if (!this.levelSchedule.pending(now)) {
        this._stopLevelTicker();
        this._emitVoiceLevel(0, "playback");
      }
    }, PLAYBACK_FRAME_MS);
    this._levelTimer.unref?.();
  }

  _stopLevelTicker() {
    if (this._levelTimer) clearInterval(this._levelTimer);
    this._levelTimer = null;
  }

  /** About 8 updates a second while the reply plays; the text goes along only
   * when it grew. */
  _startWordsTicker() {
    if (this._wordsTimer || this.isStopped) return;
    this._wordsTimer = setInterval(() => {
      this._emitWords();
      if (!this.spokenWords.playing() && this.spokenWords.audioDone) this._stopWordsTicker();
    }, 125);
    this._wordsTimer.unref?.();
  }

  _stopWordsTicker() {
    if (this._wordsTimer) clearInterval(this._wordsTimer);
    this._wordsTimer = null;
  }

  _emitWords(force = false) {
    const snap = this.spokenWords.snapshot();
    const sent = this._wordsSent;
    const textChanged = snap.utteranceId !== sent.utteranceId || snap.text.length !== sent.textLength;
    if (!force && !textChanged && snap.charIndex === sent.charIndex) return;
    this._wordsSent = { utteranceId: snap.utteranceId, textLength: snap.text.length, charIndex: snap.charIndex };
    this._emitClient("agentResponse", {
      type: "speech_progress", utteranceId: snap.utteranceId, charIndex: snap.charIndex, playing: snap.playing,
      ...(textChanged || force ? { text: snap.text } : {}),
    });
  }

  _emitVoiceLevel(rms, source) {
    this._emitClient("agent:voice-level", {
      sessionId: this.callId,
      sequence: ++this.sequence,
      rms,
      source,
      timestamp: Date.now(),
    });
  }

  _emitClient(event, payload) {
    const tagged = payload && typeof payload === "object" ? { ...payload, voiceSessionId: this.voiceSessionId } : { voiceSessionId: this.voiceSessionId };
    // events: agentResponse, agent:voice-level, voice_session_ended
    this.appServer.io?.emit(event, tagged);
  }

  /**
   * A finished sentence of the person is activity like a key press: the screen doesn't go off and lock while they
   * talk, and does as usual once nobody speaks. The wake word's listening never comes here.
   */
  async _personSpoke() {
    try {
      const compositor = await this.appServer.getService("AppMageCompositorService");
      if (this.isStopped) return;
      await compositor?.call?.("appmage/wake-screens");
    } catch (error) {
      this.log.warn("The person's speech was not counted as activity", { error: error?.message });
    }
  }

  async stop(reason = "stopped", { finishTurn = false } = {}) {
    this._dropHeld();
    if (this.isStopped) return;
    this.isStopped = true;
    this._releaseDuck?.();
    this._leave?.();
    this._stopWordsTicker();
    this._stopLevelTicker();
    this.endReason = reason;
    this._emitVoiceZero();
    this.switches.stop();
    this.capture?.kill("SIGTERM");
    if (this.captureResumeTimer) {
      clearTimeout(this.captureResumeTimer);
      this.captureResumeTimer = null;
    }
    this._flushPlayback();
    let turnDone = null;
    if (this.engine) {
      if (finishTurn) turnDone = this.engine.turnDone || null;
      await this.engine.stop({ finishTurn }).catch(error => this.log.error(`Voice engine stop failed: ${error.message}`));
      this.engine.removeAllListeners();
      this.engine = null;
    }
    if (this._sysControlHandler) {
      const eventBus = this.appServer.getEventManager?.()?.local || this.appServer.eventManager?.local || this.appServer.eventManager;
      if (eventBus && typeof eventBus.off === "function") {
        eventBus.off("system-controls-changed", this._sysControlHandler);
      }
      this._sysControlHandler = null;
    }
    this._emitClient("voice_session_ended", { reason });
    this.emit("finished");
    // The call ended (hang-up, goodbye or stop); the Assistant remembers it for the
    // next call, in the background.
    if (this.context?.threadId === "avatar-live" && reason !== CONVERSATION_DELETED) {
      Promise.resolve(turnDone).then(() => this.appServer.getService("AIAgentService")).then((agent) => agent?.endVoiceCall?.("avatar-live"))
        .catch((error) => this.log.warn("PipeWireVoiceSession: remembering the call failed", { error: error?.message }));
    }
    if (this.socket.voiceSession === this) this.socket.voiceSession = null;
  }

  setMuted(muted) {
    this.muted = Boolean(muted);
    if (this.muted) this.engine?.clearCaptureHistory?.();
    return { muted: this.muted };
  }

  interrupt() {
    this.engine?.interrupt?.();
    this._flushPlayback();
    this.captureSuppressed = false;
    this.bargeInFrames = 0;
    if (this.captureResumeTimer) {
      clearTimeout(this.captureResumeTimer);
      this.captureResumeTimer = null;
    }
  }
}
