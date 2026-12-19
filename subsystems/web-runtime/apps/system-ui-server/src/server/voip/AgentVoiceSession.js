import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "path";
import { VoiceEngineFactory } from "../core/voice/engines/VoiceEngineFactory.js";
import { resolveRealtimeVoiceAgentConfig } from "../ai/resolveRealtimeVoiceAgentConfig.js";
import { PcmResampler } from "./PcmResampler.js";
import { classifyAnswer, BeepDetector, parseAnswerLabel } from "./AnswerClassifier.js";
import { IvrLoopGuard } from "./IvrLoopGuard.js";

// The TX FIFO holds about 0.68 s at 48 kHz; written in bursts, a reply the other party talked over
// kept playing that long after the interrupt (design defect 6). The pacer keeps at most this much
// queued ahead of real time, and drops the rest at once on an interrupt.
const TX_LEAD_MS = 100;
const TX_FRAME_MS = 20;
const FORMAT_PROBE_MS = 1000;
// Who answered is judged from what is heard in the first seconds (design §4.1 step 5).
const ANSWER_LISTEN_MS = 3000;
// Sound without words yet (speech-to-text gives a greeting's words 3-5 s after it ends): keep
// listening for them, up to this long, before deciding who answered. On 2026-12-12 a voicemail
// greeting and a phone menu were both taken for a person because their words came after 3 s.
const ANSWER_MAX_MS = 9000;
const LOUD_PEAK = 2000; // about -24 dBFS: speech or a tone, not line noise
const VOICEMAIL_BEEP_WAIT_MS = 10000;
const HOLD_PROGRESS_MS = 60000;
const ANSWER_LABEL_MS = 1500; // the cheap model's label is only waited for this long

/**
 * Adapts baresip's per-call PCM FIFOs to the same VoiceEngine contract used by
 * AppBuilder's SocketVoiceSession. STT, the agent turn, TTS, and barge-in stay
 * inside the selected realtime VoiceEngine.
 *
 * One session lives while the Assistant has the call. It never reports the call as finished:
 * VoipService delivers the one summary when the call really ends (design defect 3), so a takeover
 * (detach) is silent.
 */
export default class AgentVoiceSession {
  constructor({ appServer, call, runtimeDir, agentService, control, agentId, log, disclosure = null, speechGuard = null, onSpeechBlocked = null, onEnd = null, onProgress = null, answerListenMs = ANSWER_LISTEN_MS, labelAnswer = null, labelTimeoutMs = ANSWER_LABEL_MS }) {
    this.appServer = appServer;
    this.call = call;
    this.runtimeDir = runtimeDir;
    this.agentService = agentService;
    this.control = control;
    this.agentId = agentId;
    this.log = log;
    this.disclosure = disclosure; // the opening line (CallDisclosure.js), said before the first turn
    this.sampleRate = 48000;
    this.channels = 1;
    this.rx = null;
    this.tx = null;
    this.engine = null;
    this.speaking = false;
    this.processing = false;
    this.closed = false;
    this.threadId = `voip-${call.callId}`;
    this._txQueue = [];
    this._txQueuedBytes = 0;
    this._txPlayedUntil = 0;
    this._txTimer = null;
    this._formatTimer = null;
    this._formatProbe = null;
    this._rxResampler = null;
    this._txResampler = null;
    this._hold = null; // call wait / handoff / consult: the other party's words are held, not answered
    this.speechGuard = speechGuard; // SpeechGuard: what may never be said on the line
    this.onSpeechBlocked = onSpeechBlocked;
    this.onEnd = onEnd; // (status, summary) the session ends the call with a known outcome
    this.onProgress = onProgress; // (text) the manager and the panel hear how it is going
    this.answerListenMs = answerListenMs;
    this.labelTimeoutMs = labelTimeoutMs;
    this.labelAnswer = labelAnswer; // (words) -> reply text from the cheap model, when the words are unsure
    this.answer = null; // {kind, why} once classified
    this._undisclosed = false; // a menu or hold answered: the disclosure waits for a person
    this._baseGate = null;
    this._beep = null;
    this._ivr = new IvrLoopGuard();
  }

  _mediaBase() { return path.join(this.runtimeDir, "media", this.call.baresipCallId); }

  async open(mode = "agent") {
    // Real pre-existing bug fixed here: settingsStore.read() is async and this call was missing
    // `await` -- `settings` was a Promise, so every field below (settings.name,
    // settings.sttRealtimeProvider, ...) silently read `undefined` off a Promise object rather
    // than the actual stored settings, on every VOIP agent call, always falling through to the
    // hardcoded defaults regardless of configuration.
    const settings = (await this.agentService.settingsStore?.read?.()) || {};
    const agentConfig = await resolveRealtimeVoiceAgentConfig(this.agentService, settings, settings.name || this.agentId);
    this.mode = mode;
    this.engine = await VoiceEngineFactory.create(this.appServer, {
      callId: this.call.callId,
      mode: "phoneCall",
      direction: this.call.direction || "inbound",
      agentConfig,
      systemContext: { threadId: this.threadId, agentId: this.agentId, callIntent: this.call.intent || null, callBrief: this.call.brief || null },
      extraContext: { accountId: this.call.accountId, peerUri: this.call.peerUri },
      emitTranscripts: true,
      // Barge-in on a phone line is decided by words, never by the voice detector alone: hold
      // music, IVR prompts and line noise cut the reply off at every sound (design defect 5).
      localBargeInGate: true,
    });
    this._wireEngine();
    if (this.speechGuard) this.engine.setSpeechFilter?.(() => this.speechGuard.stream((kinds) => this.onSpeechBlocked?.(kinds)));
    await this.engine.start();
    await this.control.invoke(`appmage_media_mode ${this.call.baresipCallId} ${mode}`);
    await this._probeFormat();
    this._formatTimer = setInterval(() => { this._probeFormat(); }, FORMAT_PROBE_MS);
    this._formatTimer.unref?.();
    const base = this._mediaBase();
    this.rx = fs.createReadStream(`${base}.rx.pcm`, { highWaterMark: 1920 });
    this.tx = fs.createWriteStream(`${base}.tx.pcm`, { highWaterMark: 1920 });
    this.rx.on("data", frame => this._receiveRemoteAudio(frame));
    this.rx.on("error", error => { if (!this.closed) this.log.warn(`Agent RX media error: ${error.message}`); });
    this.tx.on("error", error => { if (!this.closed) this.log.warn(`Agent TX media error: ${error.message}`); });
    this.engine.onMediaReady?.();
    if (mode === "assist") return; // suggestions only: it never speaks on the line
    this.started = this._begin().catch(error => this.log.warn(`Agent call opening failed: ${error.message}`));
  }

  /**
   * The disclosure first (design §7.1), said by code, so no prompt, brief or caller can skip it.
   * On a call it placed, the Assistant first listens to who answered (a person, a menu, a
   * voicemail greeting, hold audio); a person hears the disclosure and then the objective, a
   * menu or hold queue hears it once a person comes on.
   */
  async _begin() {
    if (this.call.direction !== "outgoing" || !this.call.brief) {
      await this._disclose();
      if (this.closed) return;
      if (this.call.direction === "outgoing" && this.call.intent) this.engine?.beginOutboundCall?.();
      return;
    }
    const answer = this.answer = await this._labelled(await this._listenForAnswer());
    this.log.info(`Agent call ${this.call.callId}: answered by ${answer.kind} (${answer.why})`);
    if (this.closed) return;
    if (answer.kind === "voicemail") return this._voicemail(answer);
    if (answer.kind === "ivr") {
      this._undisclosed = true;
      this._ivr.hear(answer.heard);
      this._setBaseGate((text) => this._awaitPerson(text));
      const hints = this.call.brief.ifIvr?.hints ? ` Hint: ${this.call.brief.ifIvr.hints}.` : "";
      this.instruct(`The line answered with a phone menu or recording: "${answer.heard}". Pick the option for your objective with call digits (or say it), or call wait to hear more.${hints} You introduce yourself once a person answers.`);
      return;
    }
    if (answer.kind === "hold") {
      this._undisclosed = true;
      this._waitOnHold(answer);
      return;
    }
    const meanwhile = await this._disclose();
    if (this.closed) return;
    this.engine?.beginOutboundCall?.();
    const heard = [answer.heard, meanwhile].filter(Boolean).join(" ");
    if (heard) this.instruct(`They answered: "${heard}".`);
  }

  /** An unsure answer with words gets the cheap model's label, if it comes in time; unsure stays a person. */
  async _labelled(answer) {
    if (answer.confident || !answer.heard || !this.labelAnswer) return answer;
    let timer;
    const reply = await Promise.race([
      Promise.resolve(this.labelAnswer(answer.heard)).catch(() => null),
      new Promise((resolve) => { timer = setTimeout(() => resolve(null), this.labelTimeoutMs); timer.unref?.(); }),
    ]);
    clearTimeout(timer);
    const kind = parseAnswerLabel(reply);
    return kind ? { ...answer, kind, confident: true, why: `${answer.why}; the model says ${kind}` } : answer;
  }

  /**
   * The disclosure is said whole: what the other side says meanwhile (a late greeting, "hello?")
   * neither cuts it nor starts a reply over it; those words are held and returned, and the caller
   * passes them on once it has been said (found on the loopback simulator, 2026-12-12: the
   * receptionist's greeting, transcribed 4 s late, cut the disclosure and started a turn over it).
   */
  async _disclose() {
    this._undisclosed = false;
    if (!this.disclosure) return "";
    const heard = [];
    this._disclosing = true;
    this.engine?.setSpeechProtected?.(true);
    this.engine?.setTurnGate?.((text) => { heard.push(text); return false; });
    try {
      await this.engine?.sayFixed?.(this.disclosure);
      await this.txDrained();
    } finally {
      this._disclosing = false;
      this.engine?.setSpeechProtected?.(false);
      this.engine?.setTurnGate?.(this._baseGate);
    }
    return heard.join(" ");
  }

  /** Listens without speaking for up to answerListenMs: {kind, why, heard}. Unsure means a person. */
  _listenForAnswer() {
    return new Promise((resolve) => {
      const heard = [];
      let done = false;
      const finish = (result) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this._beep = null;
        this.engine?.setTurnGate?.(this._baseGate);
        const kind = result.kind === "silence" ? "human" : result.kind; // unsure: polite to a person
        resolve({ ...result, kind, confident: result.kind === "silence" ? false : result.confident, heard: heard.join(" ") });
      };
      const startedAt = Date.now();
      const maxMs = Math.max(this.answerListenMs, this.answerMaxMs ?? ANSWER_MAX_MS);
      const decide = () => {
        // Something is being said but its words have not come yet, or what came is unsure and
        // the line is still talking: wait for more (bounded).
        const sound = this._lastLoudAt && this._lastLoudAt >= startedAt;
        const stillTalking = this._lastLoudAt && Date.now() - this._lastLoudAt < 1500;
        const unsure = heard.length && !classifyAnswer({ words: heard.join(" ") }).confident;
        if (((!heard.length && sound) || (unsure && stillTalking)) && Date.now() - startedAt < maxMs) { timer = setTimeout(decide, 250); timer.unref?.(); return; }
        finish(classifyAnswer({ words: heard.join(" ") }));
      };
      let timer = setTimeout(decide, this.answerListenMs);
      timer.unref?.();
      this._beep = { detector: new BeepDetector({ sampleRate: this.engine?.inputSampleRate || 16000 }), onBeep: () => finish(classifyAnswer({ words: heard.join(" "), beep: true })) };
      this.engine?.setTurnGate?.((text) => {
        heard.push(text);
        const result = classifyAnswer({ words: heard.join(" ") });
        if (result.kind !== "human" || result.confident) queueMicrotask(() => finish(result));
        return false;
      });
    });
  }

  /** The brief's voicemail rule: one message after the tone, then hang up (design §4.1 step 12). */
  async _voicemail(answer) {
    const brief = this.call.brief;
    if (brief.ifVoicemail !== "leave-message") {
      this.onEnd?.("not-achieved", "Reached voicemail; no message left, as the brief says.");
      return;
    }
    if (!answer.why.includes("tone")) await this._waitForBeep(VOICEMAIL_BEEP_WAIT_MS);
    if (this.closed) return;
    const message = brief.voicemailMessage || `I'm calling about this: ${brief.objective}. They will call you back.`;
    await this.engine?.sayFixed?.(`${this.disclosure ? `${this.disclosure} ` : ""}${message}`);
    await this.txDrained();
    if (this.closed) return;
    this.onEnd?.("voicemail-left", `Left a voicemail: "${message}"`);
  }

  _waitForBeep(ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this._beep = null; resolve(false); }, ms);
      timer.unref?.();
      this._beep = { detector: new BeepDetector({ sampleRate: this.engine?.inputSampleRate || 16000 }), onBeep: () => { clearTimeout(timer); this._beep = null; resolve(true); } };
    });
  }

  /** Hold or a queue (design §4.1 step 8): silent, progress reported, until a person comes on. */
  _waitOnHold(answer) {
    const maxMin = this.call.brief?.ifHold?.maxWaitMin || 20;
    const started = Date.now();
    const progress = setInterval(() => this.onProgress?.(`On hold for ${Math.round((Date.now() - started) / 60000)} min`), HOLD_PROGRESS_MS);
    progress.unref?.();
    this.hold({ label: "hold", maxSec: maxMin * 60, person: true }).then(({ reason, heard }) => {
      clearInterval(progress);
      if (reason === "timeout") this.onEnd?.("not-achieved", `On hold for more than ${maxMin} min.`);
    });
    this.onProgress?.(`On hold (${answer.why})`);
  }

  /** While a menu answers: a person's voice gets the disclosure before the Assistant goes on. */
  _awaitPerson(text) {
    if (this._ivr.hear(text).loop) {
      this.onEnd?.("not-achieved", "The phone menu kept repeating (menu loop).");
      return false;
    }
    if (!this._undisclosed || classifyAnswer({ words: text }).kind !== "human") return true;
    this._setBaseGate(null);
    this._disclose().then(() => this.instruct(`A person answered: "${text}". You have introduced yourself; go on with the objective.`));
    return false;
  }

  _setBaseGate(fn) {
    this._baseGate = fn;
    if (!this._hold) this.engine?.setTurnGate?.(fn);
  }

  _wireEngine() {
    this.engine.on("audio_chunk", chunk => this._writeEngineAudio(chunk).catch(error => this.log.warn(`Agent TX media error: ${error.message}`)));
    // Whether the other party's words stop the Assistant is decided by the engine's barge-in
    // rules (enough words, not its own echo). user_speech_start only says someone is talking.
    this.engine.on("speech_stopped", () => { this.speaking = false; if (!this._disclosing) this.flushTx(); });
    this.engine.on("bot_speech_start", () => { this.speaking = true; this.processing = true; });
    this.engine.on("bot_speech_end", () => { this.speaking = false; this.processing = false; });
    this.engine.on("error", error => this.log.warn(`Agent realtime voice engine error: ${error.message}`));
    this.engine.on("hangup", () => this.control.invoke(`appmage_hangup ${this.call.baresipCallId}`).catch(() => {}));
    // Accumulated so the end-of-call summary and the stored transcript (VoipService) and any
    // mid-call phone_call(status) query have an actual transcript to show, not just a call
    // state. Final-only: interim partials would duplicate the same utterance.
    this.engine.on("transcript", (data) => {
      if (!data?.isFinal || !data.text) return;
      if (!this.call.transcript) this.call.transcript = [];
      // What was said, as filtered: the record never holds what SpeechGuard kept off the line.
      const text = data.speaker === "assistant" && this.speechGuard ? this.speechGuard.filter(data.text).text : data.text;
      this.call.transcript.push({ speaker: data.speaker, text, timestamp: new Date().toISOString() });
    });
  }

  /** Reads the call's media format (written by the C module when audio starts). Async, single-flight, off the frame path. */
  _probeFormat() {
    if (this._formatProbe || this.closed) return this._formatProbe;
    this._formatProbe = fsp.readFile(`${this._mediaBase()}.format`, "utf8").then((content) => {
      const [rate, ch] = content.trim().split(",");
      const parsedRate = Number(rate);
      if (parsedRate > 0 && parsedRate !== this.sampleRate) {
        this.sampleRate = parsedRate;
        this._rxResampler = null;
        this._txResampler = null;
        this.log.info(`Agent media format detected: ${this.sampleRate} Hz (${Number(ch) || 1} ch)`);
      }
    }).catch(() => {}).finally(() => { this._formatProbe = null; });
    return this._formatProbe;
  }

  _receiveRemoteAudio(frame) {
    if (this.closed || !this.engine) return;
    // What arrived from the line (getAgentMediaState): bytes and the loudest recent sample, so a
    // silent or missing RX path is visible without listening in.
    this.rxBytes = (this.rxBytes || 0) + frame.length;
    let peak = 0;
    for (let i = 0; i + 1 < frame.length; i += 2) peak = Math.max(peak, Math.abs(frame.readInt16LE(i)));
    this.rxPeak = Math.max(Math.round((this.rxPeak || 0) * 0.98), peak);
    if (peak >= LOUD_PEAK) this._lastLoudAt = Date.now();
    const toRate = this.engine.inputSampleRate || 16000;
    if (!this._rxResampler || this._rxResampler.toRate !== toRate) this._rxResampler = new PcmResampler(this.sampleRate, toRate);
    const pcm = this._rxResampler.process(frame);
    if (this._beep?.detector.push(pcm)) this._beep.onBeep();
    this.engine.writeAudioFrame(pcm);
  }

  async _writeEngineAudio(chunk) {
    if (this.closed || !this.tx) return;
    const pcm = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const fromRate = this.engine?.outputSampleRate || 16000;
    if (!this._txResampler || this._txResampler.fromRate !== fromRate) this._txResampler = new PcmResampler(fromRate, this.sampleRate);
    const output = this._txResampler.process(pcm);
    if (!output.length) return;
    this.speaking = true;
    this._txQueue.push(output);
    this._txQueuedBytes += output.length;
    this._pumpTx();
  }

  /** Writes queued audio to the TX FIFO at most TX_LEAD_MS ahead of real time. */
  _pumpTx() {
    if (this.closed || !this.tx) return;
    const bytesPerMs = (this.sampleRate * 2) / 1000;
    const frameBytes = Math.max(2, Math.round(bytesPerMs * TX_FRAME_MS) & ~1);
    let now = Date.now();
    if (this._txPlayedUntil < now) this._txPlayedUntil = now;
    while (this._txQueue.length && this._txPlayedUntil - now < TX_LEAD_MS) {
      let head = this._txQueue[0];
      const take = Math.min(frameBytes, head.length);
      const piece = head.subarray(0, take);
      if (take === head.length) this._txQueue.shift();
      else this._txQueue[0] = head.subarray(take);
      this._txQueuedBytes -= take;
      this.tx.write(piece);
      this._txPlayedUntil += take / bytesPerMs;
      now = Date.now();
    }
    if (this._txQueue.length && !this._txTimer) {
      this._txTimer = setInterval(() => this._pumpTx(), TX_FRAME_MS);
      this._txTimer.unref?.();
    }
    if (!this._txQueue.length && this._txTimer) {
      clearInterval(this._txTimer);
      this._txTimer = null;
      for (const resolve of this._txWaiters?.splice(0) || []) this._afterPlayback(resolve);
    }
  }

  _afterPlayback(resolve) {
    const left = this._txPlayedUntil - Date.now();
    // Nothing still playing: resolve now. A 0 ms timer only moved the disclosure's "a person
    // answered" a timer phase later, after whatever else was waiting (2026-12-16 sim tests).
    if (!(left > 0)) return resolve();
    const timer = setTimeout(resolve, left);
    timer.unref?.();
  }

  /** Resolves once everything queued so far has been played on the line. */
  txDrained() {
    if (this.closed) return Promise.resolve();
    return new Promise((resolve) => {
      if (!this._txQueue.length) return this._afterPlayback(resolve);
      (this._txWaiters ||= []).push(resolve);
    });
  }

  /** Drops the audio not yet heard (barge-in, takeover): queued here and in the C module's FIFO. */
  flushTx() {
    const dropped = this._txQueuedBytes;
    this._txQueue = [];
    this._txQueuedBytes = 0;
    this._txPlayedUntil = Date.now();
    if (this._txTimer) { clearInterval(this._txTimer); this._txTimer = null; }
    for (const resolve of this._txWaiters?.splice(0) || []) resolve();
    if (this.call.baresipCallId) this.control.invoke(`appmage_media_flush ${this.call.baresipCallId}`).catch(() => {});
    return dropped;
  }

  /** Tells the call agent something only it hears (a person's answer, a limit reached). */
  instruct(text) {
    if (this.closed || !this.engine) return false;
    this.engine.systemTurn?.(text);
    return true;
  }

  /**
   * Holds the other party's words without answering them (call wait, handoff, consult): the
   * Assistant stays silent until `release()`, a phrase, or the timeout. Returns a promise of
   * { reason, heard }.
   */
  hold({ phrase = null, untilSpeech = false, maxSec = 120, label = "wait", onTimeout = null, person = false } = {}) {
    this.release("replaced");
    return new Promise((resolve) => {
      const hold = { label, heard: [], resolve, onTimeout };
      hold.timer = setTimeout(() => this.release("timeout"), Math.max(1, Number(maxSec) || 120) * 1000);
      hold.timer.unref?.();
      this._hold = hold;
      const wanted = phrase ? String(phrase).toLowerCase().replace(/\s+/gu, " ").trim() : null;
      this.engine?.setTurnGate?.((text) => {
        if (this._hold !== hold) return true;
        hold.heard.push(text);
        const said = String(text).toLowerCase().replace(/\s+/gu, " ");
        if (this._baseGate && this._ivr.hear(text).loop) {
          queueMicrotask(() => { this.release("replaced"); this.onEnd?.("not-achieved", "The phone menu kept repeating (menu loop)."); });
          return false;
        }
        const aPerson = person && classifyAnswer({ words: text }).kind === "human";
        if ((wanted && said.includes(wanted)) || (!wanted && untilSpeech) || aPerson) {
          queueMicrotask(() => this.release(wanted ? "phrase" : "speech"));
        }
        return false;
      });
    });
  }

  /** Ends a hold; the call agent is told what was heard meanwhile (unless the call is over). */
  release(reason = "released", { instruction = null } = {}) {
    const hold = this._hold;
    if (!hold) return false;
    this._hold = null;
    clearTimeout(hold.timer);
    this.engine?.setTurnGate?.(this._baseGate);
    hold.resolve({ reason, heard: hold.heard.slice() });
    if (this.closed || reason === "replaced" || (hold.label === "hold" && reason === "timeout")) return true;
    const heard = hold.heard.length ? ` Heard meanwhile: "${hold.heard.join(" ")}".` : "";
    // A person came on after a menu or hold: the disclosure is said first, by code.
    if (this._undisclosed && hold.heard.some((t) => classifyAnswer({ words: t }).kind === "human")) {
      this._setBaseGate(null);
      this._disclose().then(() => this.instruct(`A person answered.${heard} You have introduced yourself; go on with the objective.`));
      return true;
    }
    if (instruction) this.instruct(`${instruction}${heard}`);
    else if (reason === "timeout" && hold.onTimeout) this.instruct(`${hold.onTimeout}${heard}`);
    else this.instruct(`Stopped waiting (${reason}).${heard} Continue the call.`);
    return true;
  }

  get holding() { return this._hold?.label || null; }

  async sendDtmf(digits) {
    for (const digit of digits) await this.control.invoke(`appmage_dtmf ${this.call.baresipCallId} ${digit}`);
  }

  async close({ restoreHuman = true } = {}) {
    if (this.closed) return;
    this.release("replaced");
    this.closed = true;
    if (this._formatTimer) clearInterval(this._formatTimer);
    this._formatTimer = null;
    this.flushTx();
    this.rx?.destroy();
    this.tx?.destroy();
    if (this.engine) {
      await this.engine.stop().catch(error => this.log.warn(`Agent voice engine stop failed: ${error.message}`));
      this.engine.removeAllListeners();
      this.engine = null;
    }
    if (restoreHuman) await this.control.invoke(`appmage_media_mode ${this.call.baresipCallId} human`).catch(() => {});
  }
}
