import { warmPhonon } from "../../../ai/SpeechTransport.js";
import { openLocalSpeech } from "../../../ai/LocalSpeech.js";
// server/core/voice/engines/CustomRealtimeVoiceEngine.js
// 100% AppBuilder Framework CustomRealtimeVoiceEngine.
// Full duplex streaming STT (Deepgram Nova-2), pipelined streaming LLM -> streaming TTS (Deepgram Aura),
// with instant client-side and server-side barge-in interruption.

import { loadVoiceKeyterms } from "../VoiceKeyterms.js";
import { captureTyped, maskTyped } from "../../../ai/secrets/TypedSecrets.js";
import { VoiceEngine } from "./VoiceEngine.js";
import { isWakeOnly, withoutWakePhrase } from "../wakePhrase.js";

import { stepLabel } from "../stepLabels.js";
import { reachSentence, genericSentence, SENTENCES } from "../../../ai/providerFailure.js";
import { allowanceFailureText, allowanceRefusal } from "../../../ai/aiAllowance.js";
import { allowanceClipKey, VOICE_SENTENCES } from "../../../ai/systemSentences.js";
import { systemSentencePlayer } from "../SystemSentencePlayer.js";
import { serverText } from "../../../desktop/serverText.js";
const STT_MAX_RECONNECTS = 3;
const STT_BACKOFF_MS = 500;
const STT_STABLE_MS = 15000; // a connection open this long resets the attempt count
const STT_HOLD_BYTES = 16000 * 2 * 3; // ~3 s of 16 kHz s16 mono

// Helper Class for TTS Streaming Input Queue
class AsyncStreamQueue {
  constructor() {
    this.queue = [];
    this.resolvers = [];
    this.isClosed = false;
    this.error = null;
  }

  push(data) {
    if (this.isClosed) return;
    if (this.resolvers.length > 0) {
      const resolver = this.resolvers.shift();
      resolver.resolve({ value: data, done: false });
    } else {
      this.queue.push(data);
    }
  }

  close() {
    this.isClosed = true;
    while (this.resolvers.length > 0) {
      this.resolvers.shift().resolve({ value: undefined, done: true });
    }
  }

  fail(err) {
    this.error = err;
    this.isClosed = true;
    while (this.resolvers.length > 0) {
      this.resolvers.shift().reject(err);
    }
  }

  [Symbol.asyncIterator]() {
    return this;
  }

  next() {
    if (this.error) return Promise.reject(this.error);
    if (this.queue.length > 0) return Promise.resolve({ value: this.queue.shift(), done: false });
    if (this.isClosed) return Promise.resolve({ value: undefined, done: true });
    return new Promise((resolve, reject) => this.resolvers.push({ resolve, reject }));
  }
}

// After a barge-in with no words (a cough, a noise), speaking resumes after this.
const BARGE_IN_RESUME_MS = 2500;
// Speaking rate used to estimate how much of a reply was heard before a barge-in.
const SPOKEN_CHARS_PER_SECOND = 14;

/** The part of `text` heard after `playedMs` of playback, cut back to a word boundary. */
export function heardPrefix(text, playedMs) {
  const full = String(text || "");
  const chars = Math.max(0, Math.floor((Number(playedMs) || 0) / 1000 * SPOKEN_CHARS_PER_SECOND));
  if (chars >= full.length) return full;
  const cut = full.slice(0, chars);
  const space = cut.lastIndexOf(" ");
  return (space > 0 ? cut.slice(0, space) : "").trim();
}

/** An utterance that means "stop what you are doing", not a correction. */
// A final piece without Deepgram's end of speech: the person is still talking. The end comes as
// speech_final or UtteranceEnd (1 s of no words, by word timing); this is only the fallback when
// neither does. 2026-12-10 default s05: at 1 s it sent "Add lunch ... Remind me tomorrow at nine to
// send the deck." on its own, 1.1 s before the interim of "And tell me the weather for the weekend."
// arrived (interims come about once a second), and that clause became a turn of its own.
const PIECE_FLUSH_MS = 2500;
const UNFINISHED_HOLD_MS = 1600;
// 2026-12-10 (s04b): "Hey, AppMage." then a pause, then the request. Sent alone, the wake phrase
// started a turn routed by its own words and the request only steered it. It now waits this long
// for what follows and goes with it; said alone, it is still answered.
const WAKE_HOLD_MS = 4000;
const INTERIM_FLUSH_MS = 1500; // after the last in-progress words, when no final piece follows
const REPEAT_MS = 4000;
// After the STT says the words stopped (UtteranceEnd) it is asked for their final result; if that
// does not come back this soon, the words as last heard are sent.
const FINALIZE_WAIT_MS = 400;
const DANGLING = new Set(["a", "an", "the", "to", "and", "or", "but", "so", "of", "for", "with", "my", "your", "can", "could", "would", "will", "you", "is", "are", "about", "in", "on", "at", "from", "um", "uh", "like", "that", "this", "if", "then", "please", "me", "some", "something", "what", "which", "how", "when", "where", "who", "it's", "i'm", "let", "maybe", "also"]);
// 2026-12-10 test VM, showcase s04b: "Open my Downloads folder." (one line, no pause in it) became
// "Open" ("Open what?") and then "my downloads folder." A request said as only its first word
// ("Open", "Start") waits like an unfinished sentence, and words that go on soon after a fragment was sent
// take that fragment back: its reply is stopped and it is sent again with the rest.
const RESUME_MS = 2500;
/** Words that carry on the request just made: "And tell me the weather", "Also ...", "Then ...". */
const CONTINUES = /^(?:and|also|plus|then|or|but|oh and|as well as)\b/iu;
/** Words that start a request and need what follows ("Open" what, "Start" what): said alone, the rest is coming. */
const REQUEST_START = new Set(["open", "start", "launch", "run", "show", "set", "make", "change", "switch", "turn", "close", "find", "search", "look",
  "send", "call", "text", "email", "message", "add", "move", "create", "put", "take", "tell", "give", "read", "write", "remind", "book", "schedule",
  "delete", "remove", "copy", "save", "bring", "go", "get", "install", "share", "draw", "build", "zip", "rename", "arrange"]);
/** Words of the request itself, without a leading wake phrase. */
function requestWords(text) {
  return withoutWakePhrase(String(text || "")).toLowerCase().replace(/[^\p{L}\p{N}'\s]/gu, " ").trim().split(/\s+/u).filter(Boolean);
}
/** "Open", "Start": one word that plainly is the start of a request, not all of it. */
export function isFragment(text) {
  if (isWakeOnly(text)) return false;
  const words = requestWords(text);
  return words.length === 1 && REQUEST_START.has(words[0]);
}
/** Joins consecutive pieces of one utterance. */
export function joinSpeech(before, piece) {
  return [String(before || "").trim(), String(piece || "").trim()].filter(Boolean).join(" ");
}
/** "Can you", "change my wallpaper to": the sentence plainly goes on. */
export function isUnfinished(text) {
  const t = String(text || "").trim();
  if (!t || /[.!?]["')\]]*$/u.test(t) && !/\b(can|could|would) you[.?]$/iu.test(t)) return false;
  const last = t.toLowerCase().replace(/[^a-z'’\s]/gu, " ").trim().split(/\s+/u).pop() || "";
  return DANGLING.has(last.replace(/’/gu, "'"));
}

const ECHO_TAIL_MS = 1200; // playback buffer + echo canceller latency after the last audio
const ECHO_TEXT_MS = 30_000;
const BACKCHANNELS = new Set(["mm", "mhm", "hmm", "mmhmm", "uh", "huh", "uhhuh", "yeah", "yep", "yes", "ok", "okay", "right", "sure", "ah", "oh", "i", "see", "got", "it", "cool", "nice"]);
// Words after a transcript has been heard: numbers as digits, so "six eighteen" matches the
// "6:18" it said (2026-12-06: its own "It is 6:18…" came back as "It is six. Eighteen." and was
// taken as the user's turn).
const NUMBER_WORDS = { zero: "0", oh: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9",
  ten: "10", eleven: "11", twelve: "12", thirteen: "13", fourteen: "14", fifteen: "15", sixteen: "16", seventeen: "17", eighteen: "18",
  nineteen: "19", twenty: "20", thirty: "30", forty: "40", fifty: "50", sixty: "60", seventy: "70", eighty: "80", ninety: "90" };
const wordsOf = (text) => String(text || "").toLowerCase().replace(/['’]/gu, "").split(/[^a-z0-9]+/u).filter(Boolean)
  .map((w) => NUMBER_WORDS[w] || w);

/** Two words that STT could have produced for the same spoken word ("switch"/"switched"). */
function sameWord(a, b) {
  if (a === b) return true;
  if (a.length < 4 || b.length < 4) return false;
  if (a.slice(0, 4) === b.slice(0, 4)) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i += 1; j += 1; continue; }
    edits += 1;
    if (edits > 1) return false;
    if (a.length > b.length) i += 1; else if (b.length > a.length) j += 1; else { i += 1; j += 1; }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

const CONTRACTION_HEADS = { ive: "i", im: "i", id: "i", ill: "i", youre: "you", youve: "you", youll: "you", its: "it", thats: "that", theres: "there", lets: "let", weve: "we", were: "we" };

/** Its words as a lookup: "25" also as "20" and "5" (said "twenty five"). */
function botWords(botText) {
  const out = new Set();
  for (const w of wordsOf(botText)) {
    out.add(w);
    if (/^[2-9][1-9]$/u.test(w)) { out.add(`${w[0]}0`); out.add(w[1]); }
    if (CONTRACTION_HEADS[w]) out.add(CONTRACTION_HEADS[w]); // "I've" is also heard as "I"
  }
  return out;
}
const heardIn = (word, bot) => bot.has(word) || [...bot].some((b) => sameWord(word, b));

/** A transcript made of the Assistant's own recent words is echo. Short ones must be
 * all its words; longer ones mostly (STT mishears some: "light mode" came back "light foam"). */
export function isEchoOf(heard, botText) {
  const words = wordsOf(heard);
  if (!words.length) return true;
  const bot = botWords(botText);
  if (!bot.size) return false;
  const matched = words.filter((w) => heardIn(w, bot)).length;
  if (words.length < 3) return matched === words.length;
  return matched / words.length >= (words.length >= 6 ? 0.6 : 0.7);
}

/**
 * The user's part of a transcript heard while its own voice was playing: each sentence that is
 * its own words comes out ("It's in dark mode right now. Would you like…? Yes." -> "Yes.").
 * Empty when it was all echo.
 */
export function stripEcho(heard, botText) {
  const sentences = String(heard || "").split(/(?<=[.?!])\s+/u).map((s) => s.trim()).filter(Boolean);
  return sentences.filter((s) => !isEchoOf(s, botText)).join(" ").trim();
}

/** "mm-hmm", "yeah", "okay", "I see": listening, not taking the turn (at most three words). */
export function isBackchannel(heard) {
  const words = wordsOf(heard);
  return words.length > 0 && words.length <= 3 && words.every((w) => BACKCHANNELS.has(w));
}

export function isStopUtterance(text) {
  const t = String(text || "").toLowerCase().replace(/[^\p{L}\p{N}' ]+/gu, " ").replace(/\s+/g, " ").trim();
  if (!t || t.split(" ").length > 6) return false;
  return /^(?:(?:ok(?:ay)?|no|hey|please|just|wait) )*(?:stop(?: it| that| talking| now)?|cancel(?: it| that| this)?|never ?mind|forget (?:it|that)|abort(?: it| that)?|that's enough|enough|shut up|quiet|be quiet|halt)(?: please| now| thanks| thank you)?$/u.test(t);
}

/** The text a voice turn's card shows: the turn's final reply (what the checks kept), else what streamed. */
export function finalReplyText(streamed, final) {
  const reply = String(final || "").trim();
  return reply || String(streamed || "");
}

export class CustomRealtimeVoiceEngine extends VoiceEngine {
  constructor(appServer, context) {
    super(appServer, context);

    this.inputSampleRate = 16000;
    this.outputSampleRate = 24000;
    this.ttsSampleRate = 24000;

    this.sttModel = "nova-2";
    this.ttsModel = "deepgram-aura-tts";
    this.ttsVoice = "aura-2-thalia-en";

    this.sttConnection = null;
    this.fullTranscript = [];
    this.voiceSessionId = `vs_${Date.now()}`;
    this.currentTurnController = null;
    this.activeTtsConnectionTracker = { connection: null };
    this.isStopped = false;
    this.botSpeaking = false;
    this.pendingUserText = "";
    this.speechFinalTimer = null;
  }

  async start() {
    const { agentConfig = {}, systemContext = {} } = this.context;
    const inference = await this.appServer.getService("AIInferenceService");
    this.aiInfManager = inference.manager;
    this.agentService = await this.appServer.getService("AIAgentService");

    if (agentConfig.localSpeechEnabled === true && this.context.mode === "local") {
      this._openingLocal = true;
      try {
        this.localSpeech = await openLocalSpeech(inference.localOrchestrator, this.appServer, this.agentService, {
          voice: agentConfig.localSpeechVoice, capture: this.context.beginLocalCapture,
        });
      } finally {
        this._openingLocal = false;
        if (!this.localSpeech) this.clearCaptureHistory();
      }
      if (this.isStopped) return;
    }
    const speech = this.localSpeech ?? agentConfig;
    this.sttProvider = speech.sttProvider || null;
    this.sttModel = speech.sttModel || "nova-2";
    this.ttsProvider = speech.ttsProvider || null;
    this.ttsModel = speech.ttsModel || "deepgram-aura-tts";
    this.ttsVoice = speech.ttsVoice || (this.ttsProvider === "deepgram" ? "aura-2-thalia-en" : undefined);
    this.ttsSampleRate = 24000;

    this.threadId = systemContext.threadId || "avatar-live";
    this.callIntent = systemContext.callIntent || null;
    this.callBrief = systemContext.callBrief || null;
    this.log.info(`[CustomEngine] Config: STT=${this.sttModel}, TTS=${this.ttsModel}, Voice=${this.ttsVoice}`);

    await this._connectSTT();
    if (this.localSpeech && this.sttConnection && !this.isStopped && !this._skipWarmup) {
      const controller = this._warmup = new AbortController();
      void warmPhonon(this.ttsVoice, controller.signal).finally(() => {
        if (this._warmup === controller) this._warmup = null;
      });
    }
  }

  _cancelWarmup() {
    this._skipWarmup = true;
    this._warmup?.abort();
    this._warmup = null;
  }

  /** Called by AgentVoiceSession once an outbound call's RTP media is actually flowing.
   * The engine otherwise only ever reacts to _handleTranscript (the other party
   * speaking) -- for a call the agent itself placed, nobody else is going to speak
   * first, so the objective would never get acted on without this. */
  beginOutboundCall() {
    if (this.isStopped || !this.callIntent) return;
    this._processTurn(`[SYSTEM: The call has just connected. Begin now, per your objective: "${this.callIntent}"]`);
  }

  /** A fixed line said as it is, no model turn (a phone call's disclosure). Resolves once said. */
  async sayFixed(text) {
    if (this.isStopped || !String(text || "").trim()) return;
    (this._pendingReplies ||= []).push(String(text).trim());
    await this._sayPendingReplies();
  }

  /** A turn started by the session, not by speech (a phone call's limit reached, the person's answer). */
  systemTurn(text) {
    if (this.isStopped || !String(text || "").trim()) return undefined;
    return this._processTurn(`[SYSTEM: ${String(text).trim()}]`);
  }

  /**
   * A phone call's speech output filter (voip/SpeechGuard.js): make() returns a fresh stream
   * filter per reply ({push(delta) -> text, end() -> text}); nothing reaches speech unfiltered.
   */
  setSpeechFilter(make) {
    this._speechFilter = typeof make === "function" ? make : null;
  }

  /** While on, nothing heard stops what is being said (a phone call's disclosure is said whole). */
  setSpeechProtected(on) {
    this._speechProtected = Boolean(on);
  }

  /** Lets the session hold what is heard instead of answering it (a phone call on hold): fn(text) -> false holds it. */
  setTurnGate(fn) {
    this._turnGate = typeof fn === "function" ? fn : null;
  }

  // A speech-to-text connection that drops mid-session used to leave the session "listening"
  // but deaf: the close was only logged. Now it reconnects (3 tries, backoff), holding the
  // audio meanwhile, and if that fails emits a fatal "error" so the session ends visibly.
  async _connectSTT() {
    let opened = await this._openSTT();
    if (!opened && this.localSpeech && !this.isStopped) {
      if (await this.localSpeech.restart("stt") && !this.isStopped) opened = await this._openSTT();
      if (!opened) this.localSpeech.failed();
    }
    if (!opened) {
      // Refused because the allowance is used up: ended with which window and when it's back.
      if (allowanceRefusal(this._sttError)) { this._onVoiceAllowance(this._sttError, "stt"); return; }
      this.isStopped = true;
      this.log.warn("Voice: speech recognition could not connect", { error: this._sttError?.message || null });
      await this._endWithSentence(VOICE_SENTENCES.serviceUnavailable);
    }
  }

  async _reconnectSTT() {
    if (this._sttReconnecting || this.isStopped || this._allowanceEnding) return;
    this._sttReconnecting = true;
    try {
      if (this.localSpeech) {
        if (await this.localSpeech.restart("stt") && !this.isStopped && await this._openSTT()) return;
        if (!this.isStopped) {
          this.localSpeech.failed();
          await this._endWithSentence(VOICE_SENTENCES.serviceUnavailable);
        }
        return;
      }
      if (!this._sttAttempts || Date.now() - (this._sttOpenedAt || 0) > STT_STABLE_MS) this._sttAttempts = 0;
      while (!this.isStopped && this._sttAttempts < STT_MAX_RECONNECTS) {
        const delay = STT_BACKOFF_MS * 2 ** this._sttAttempts;
        this._sttAttempts += 1;
        this.log.warn(`STT connection lost; reconnecting (attempt ${this._sttAttempts}/${STT_MAX_RECONNECTS}) in ${delay}ms`);
        await new Promise(resolve => setTimeout(resolve, delay));
        if (this.isStopped) return;
        if (await this._openSTT()) {
          const held = this._sttHeld || [];
          this._sttHeld = [];
          this._sttHeldBytes = 0;
          for (const frame of held) { this._noteSttAudio(frame); this.sttConnection?.sendAudio(frame); }
          this.log.info(`STT reconnected (${held.length} held frames replayed).`);
          return;
        }
      }
      if (!this.isStopped) {
        this.log.error("STT reconnect failed; ending the voice session.");
        await this._endWithSentence(VOICE_SENTENCES.serviceUnavailable);
      }
    } finally {
      this._sttReconnecting = false;
    }
  }

  async _openSTT() {
    const generation = (this._sttGeneration || 0) + 1;
    this._sttGeneration = generation;
    try {
      this.log.info(`Connecting STT using model: ${this.sttModel}`);
      const keyterms = await loadVoiceKeyterms(this.appServer).catch(() => []);
      const connection = await this.aiInfManager.startLiveTranscription(this.sttModel, {
        provider: this.sttProvider,
        ...(this.localSpeech ? { localSpeech: this.localSpeech, evictionPriority: 5 } : {}),
        keyterms,
        // First-time-trigger UX fix (same rationale as AIAgentService.converse's onModelStatus):
        // ensureRunner()'s real download/load-model progress was never surfaced for the STT
        // runner either, so a fresh machine's first-ever wake word sat in silence during the
        // (potentially multi-minute) Moonshine model download with zero indication anything was
        // happening. `this.emit(...)` here is the same VoiceEngine EventEmitter pattern
        // transcript/bot_speech_start/etc. already use -- PipeWireVoiceSession.js/
        // SocketVoiceSession.js forward it to the client the same way.
        onStatus: (status) => this.emit("model_status", { kind: "stt", ...status }),
        callbacks: {
          onTranscript: (data) => this.runInRequestContext(() => {
            // Full duplex. While its own voice may still be in the mic, a transcript
            // that repeats what it said is echo, and "mm-hmm" is listening, not interrupting.
            let heard = data.text?.trim() || "";
            // Deepgram sometimes re-sends words it already finalised (seen 2026-12-05: "Answer."
            // again 2 s after it was sent). They are not the user talking over the reply.
            if (heard && this._isRepeatOfSent(heard)) { this.log.info("Voice: repeat of what was already sent; ignored", { heard: maskTyped(heard) }); return; }
            // Its own voice comes back through the mic. Whether these words could be echo is
            // decided by WHEN they were spoken (their place in the audio, against when its voice
            // was playing), not by when STT returned them: a final result arrives seconds later,
            // after the echo window had closed, and its own reply became the user's next turn
            // (2026-12-06, the VM: replies cut off, the state going back to working).
            const spokenOver = this._spokenOverBotAudio(data.start, data.duration);
            // A phone call hears only the far end (the call's own audio never comes back on its
            // receive path), so nothing it hears is its own echo: on 2026-12-12 the receptionist's
            // "Tuesday, 10:30 it is" was dropped as echo of the Assistant's "Tuesday at 10:30".
            if (heard && this.context?.mode !== "phoneCall" && (spokenOver ?? this._inEchoWindow())) {
              const own = stripEcho(heard, this._recentBotText());
              if (!own) { this.log.info("Voice: its own words came back; ignored", { heard: maskTyped(heard) }); return; }
              if (own !== heard) {
                this.log.info("Voice: its own words removed from what was heard", { heard: maskTyped(heard), kept: maskTyped(own) });
                data = { ...data, text: own };
                heard = own;
              }
              if (this._inEchoWindow() && isBackchannel(heard)) { this.log.info("Voice: back-channel while speaking; not an interruption", { heard: maskTyped(heard) }); return; }
              // One or two words of a partial result while its voice plays are not enough to
              // tell the person from its own voice: "I just" (its "I've switched…" misheard)
              // stopped a reply mid-sentence, 2026-12-06. Wait for more words or the final
              // result; "stop" still stops at once.
              if (!data.isFinal && this._inEchoWindow() && wordsOf(heard).length < 3 && !isStopUtterance(heard)) {
                this.log.info("Voice: too few words while speaking to interrupt yet", { heard: maskTyped(heard) });
                return;
              }
            }
            // Decide before the words are handled: a final utterance starts a NEW turn, and
            // stopping speech after that muted the new reply before it began (2026-12-05: two
            // answers never spoken). Only the reply that was playing when the words came stops.
            const speakingTurn = heard && (this.botSpeaking || this._inEchoWindow()) ? this._turnToken : null;
            this._handleTranscript(data);
            if (speakingTurn !== null && !this._speechProtected && this._turnToken === speakingTurn && (this.botSpeaking || this._audioPlaying())) {
              this.log.info(`Barge-in: stopping speech on user transcript: "${maskTyped(heard)}"`);
              this.stopSpeaking();
            }
          }),
          // The words stopped (a gap after the last word, by word timing).
          onUtteranceEnd: (info) => this.runInRequestContext(() => this._onUtteranceEnd(info)),
          onSpeechStart: () => this.runInRequestContext(() => {
            if (this.localSpeech) this._cancelWarmup();
            // Its own voice also starts "speech": while that may be in the mic, only words
            // (onTranscript, echo-filtered) count as the user starting to talk.
            if (this._inEchoWindow()) return;
            this._recordCut();
            this.emit("user_speech_start");
            if (this.botSpeaking && !this._speechProtected && !this.context?.localBargeInGate) {
              this.log.info("Barge-in: stopping speech on user speech started (neural VAD)");
              this.stopSpeaking();
            }
          }),
          onError: (err) => this.log.error(`STT Error:`, err),
          onConnectionStateChange: (state, info) => {
            if (generation !== this._sttGeneration) return; // a replaced connection
            // AppMage Cloud's allowance ran out while listening: the session ends with why, it
            // does not reconnect into the same refusal.
            if (state === "closed" && info?.refusal && !this.isStopped) {
              this.sttConnection = null;
              this._onVoiceAllowance(info.refusal, "stt");
              return;
            }
            if (state === "open") {
              this._sttOpenedAt = Date.now();
              this._sttAudioSec = 0; // a new connection's audio starts at 0 s
              this._sttClock = [];
              return;
            }
            if (state === "closed" && !this.isStopped) {
              this.sttConnection = null;
              this._reconnectSTT();
            }
          },
        },
      });
      if (generation !== this._sttGeneration || this.isStopped) {
        try { connection?.close?.(); } catch {}
        return false;
      }
      this.sttConnection = connection;
      if (this._openingFrames) {
        const frames = this._openingFrames;
        this._openingFrames = null;
        for (const frame of frames) this.writeAudioFrame(frame);
      } else if (this.localSpeech && this._recentPcm?.length) {
        this._noteSttAudio(this._recentPcm);
        connection.sendAudio(this._recentPcm);
      }
      this.log.info(`STT Connected.`);
      return true;
    } catch (e) {
      this.log.error(`Failed to connect STT:`, e);
      this._sttError = e;
      return false;
    }
  }

  clearCaptureHistory() {
    this._openingFrames = null;
    this._recentPcm = null;
  }

  writeAudioFrame(buffer, captureRms = 0) {
    if (this.isStopped) return;
    if (captureRms > 0.01 && (this._openingLocal || this.localSpeech) && !this._skipWarmup) this._cancelWarmup();
    if (this._openingLocal || this._openingFrames) {
      // Keep the first words while both runners open, separate from reconnect history.
      if (!this._openingFrames) { this._openingFrames = []; this._openingBytes = 0; }
      if (this._openingBytes + buffer.length <= 2 * 32000) {
        this._openingFrames.push(Buffer.from(buffer));
        this._openingBytes += buffer.length;
      }
      return;
    }
    if (this.localSpeech) {
      // Time the continuation at capture, before recognition adds its delay.
      const last = this._lastSent;
      if (last && captureRms > 0.01 && Date.now() - last.at <= 1200) last.heardMore = true;
      // Retain just 300 ms of 16 kHz mono s16 for a replacement socket.
      const tail = buffer.subarray(-9600);
      const previous = this._recentPcm;
      this._recentPcm = previous && tail.length < 9600
        ? Buffer.concat([previous.subarray(tail.length - 9600), tail])
        : Buffer.from(tail);
      if (!this.sttConnection) return;
    }
    if (this.sttConnection) {
      this._noteSttAudio(buffer);
      this.sttConnection.sendAudio(buffer);
      return;
    }
    if (this._sttReconnecting) {
      // Hold up to STT_HOLD_BYTES of the newest audio while reconnecting.
      this._sttHeld ||= [];
      this._sttHeld.push(buffer);
      this._sttHeldBytes = (this._sttHeldBytes || 0) + (buffer?.length || 0);
      while (this._sttHeldBytes > STT_HOLD_BYTES && this._sttHeld.length > 1) {
        this._sttHeldBytes -= this._sttHeld.shift()?.length || 0;
      }
    }
  }

  /** Stops the turn and its speech (an explicit "stop", a new turn, the end of the call). */
  interrupt() {
    this.log.info(`Interrupting Bot speech.`);
    this.botSpeaking = false;
    this._botAudioUntil = Math.min(this._botAudioUntil || 0, Date.now()); // playback is flushed
    this._endBotAudioSpan();
    this.emit("speech_stopped");
    const turn = this._turn;
    if (turn) {
      clearTimeout(turn.resumeTimer);
      this._closeSpeech(turn);
    }
    if (this.currentTurnController) {
      this.currentTurnController.abort();
      this.currentTurnController = null;
    }
    if (this.activeTtsConnectionTracker?.connection) {
      try {
        const conn = this.activeTtsConnectionTracker.connection;
        conn.close();
        this.activeTtsConnectionTracker.connection = null;
      } catch {}
    }
  }

  _handleTranscript(data) {
    if (this.isStopped) return;
    const { text, isFinal } = data;
    // The end of what was said: the STT's silence endpoint, or the final result asked for when
    // the words stopped (UtteranceEnd -> Finalize).
    const speechFinal = Boolean(data.speechFinal || data.fromFinalize);
    if (data.fromFinalize) this._finalizeRequested = false;

    const said = text?.trim() || "";
    // Words heard but not final yet: what is sent if the final result never comes, and where in
    // the audio they start (an UtteranceEnd about words before them must not cut them off).
    if (said) {
      this._interimTail = isFinal ? "" : said;
      this._interimStart = !isFinal && typeof data.start === "number" ? data.start : null;
    }
    // A partial "please" can become "please stop". Wait for the local
    // final before taking a previous request back.
    if (said && (!this.localSpeech || isFinal)) this._resumeFragment(said);
    if (said) {
      this._recordCut();
      // The person is talking (status and caption only). Whether that stops its own speech is
      // decided in one place, the barge-in rules in onTranscript; sessions stop playback on
      // "speech_stopped" alone, never on this.
      this.emit("user_speech_start");
      // The caption shows the whole utterance so far: the finished pieces plus this one.
      this.emit("transcript", { speaker: "user", text: maskTyped(joinSpeech(this.pendingUserText, said)), isFinal: false });
      // Still talking: a waiting flush starts its wait again from these words. It is never only
      // cancelled: a piece Deepgram never finalises (a duplicate tail, seen 2026-12-05) left the
      // utterance unsent for 13 s.
      if (!isFinal && this.pendingUserText) {
        clearTimeout(this.speechFinalTimer);
        this.speechFinalTimer = setTimeout(() => this._flushUserTurn(), INTERIM_FLUSH_MS);
      }
    }
    if (!isFinal || !said) {
      // A final piece with no words after a pause still ends the utterance.
      if (isFinal && speechFinal && this.pendingUserText) this._scheduleFlush(this.pendingUserText);
      return;
    }
    // Since 2026-12-04: Deepgram's final results are consecutive PIECES of the utterance,
    // not a growing transcript: they are joined. Keeping only the latest lost the start of
    // long sentences, and flushing 300 ms after any piece cut people off mid-sentence.
    if (this.localSpeech && this.pendingUserText && isStopUtterance(said)) this.pendingUserText = "";
    this.pendingUserText = joinSpeech(this.pendingUserText, said);
    clearTimeout(this.speechFinalTimer);
    if (speechFinal) this._scheduleFlush(this.pendingUserText);
    else this.speechFinalTimer = setTimeout(() => this._flushUserTurn(), PIECE_FLUSH_MS);
  }

  /**
   * The STT heard no new words for a while (UtteranceEnd, by word timing, so a noisy mic does not
   * hold it open the way it holds the silence endpoint). Words not final yet are asked for now
   * (Finalize); their final result ends the utterance. Finished pieces alone are sent at once.
   */
  _onUtteranceEnd({ lastWordEnd = null } = {}) {
    if (this.isStopped) return;
    // 2026-12-10 test VM s04b: the UtteranceEnd after "Hey AppMage" came in just as "Open" of the next
    // words was heard; the new words were finalised after one word and sent as a turn. An
    // UtteranceEnd is about words that ended before the words being heard now started: those go on.
    if (this._interimTail && Number.isFinite(lastWordEnd) && Number.isFinite(this._interimStart) && this._interimStart >= lastWordEnd) {
      this.log.info("Voice: the words stopped before what is being said now; not ending it", { lastWordEnd, start: this._interimStart });
      return;
    }
    if (this._interimTail) {
      if (this._finalizeRequested) return;
      const asked = this.sttConnection?.finalize?.() === true;
      this._finalizeRequested = asked;
      clearTimeout(this.speechFinalTimer);
      this.speechFinalTimer = setTimeout(() => {
        this._finalizeRequested = false;
        if (!this._interimTail) return;
        this.pendingUserText = joinSpeech(this.pendingUserText, this._interimTail);
        this._interimTail = "";
        this._scheduleFlush(this.pendingUserText);
      }, asked ? FINALIZE_WAIT_MS : 0);
      return;
    }
    if (this.pendingUserText) this._scheduleFlush(this.pendingUserText);
  }

  /**
   * The person goes on talking soon after a fragment ("Open", "can you") was sent, or carries the
   * request on ("and tell me the weather") before its reply was heard: that turn is stopped before
   * its reply ("Open what?") and its words go again with these.
   */
  _resumeFragment(said) {
    const last = this._lastSent;
    if (!last || last.token === undefined || last.resumed || this.pendingUserText || Date.now() - last.at > RESUME_MS) return;
    if (isStopUtterance(said)) return;
    // A clause that carries on ("and tell me the weather") joins the turn just sent while its
    // reply has not been heard yet; once it has, it is a follow-up of its own.
    const unheard = this._turnToken === last.token && this._turnActive && !(this._turn?.spokenChars > 0);
    if (this.localSpeech) {
      // Even an apparently harmless tool can have effects. Never replay a
      // turn after dispatch, playback or completion.
      const turn = this._turn;
      if (!this._turnActive || !turn || turn.token !== last.token || turn.signal.aborted ||
          turn.toolStarted || turn.audioStartedAt) return;
      if (!last.heardMore && Date.now() - last.at > 1200) return;
    } else if (!last.fragment && !(unheard && CONTINUES.test(String(said).trim()))) return;
    last.resumed = true;
    this.log.info("Voice: the person went on after a fragment; its turn is taken back", { fragment: maskTyped(last.text), heard: maskTyped(said) });
    if (this._turnToken === last.token && this._turnActive) this.interrupt();
    this.pendingUserText = this.localSpeech ? last.text.replace(/[.]$/u, "") : last.text;
  }

  /** Words that only repeat the end of the utterance just sent (within REPEAT_MS). */
  _isRepeatOfSent(heard) {
    const last = this._lastSent;
    if (!last || this.pendingUserText || Date.now() - last.at > REPEAT_MS) return false;
    const norm = (t) => String(t).toLowerCase().replace(/[^a-z0-9\s]/gu, " ").replace(/\s+/gu, " ").trim();
    const h = norm(heard), sent = norm(last.text);
    return Boolean(h) && sent.endsWith(h);
  }

  /** The user paused. A sentence that plainly goes on ("can you", "and the") waits a little
   * longer for the rest; anything else is sent now. */
  _needsContinuation(text) {
    if (isUnfinished(text) || isFragment(text)) return true;
    if (!this.localSpeech) return false;
    // Local punctuation can follow a dangling preposition at a pause.
    const words = requestWords(text);
    return REQUEST_START.has(words[0]) && /^(a|an|the|to|of|for|with|my|your|at|from)$/u.test(words.at(-1));
  }

  _scheduleFlush(text) {
    clearTimeout(this.speechFinalTimer);
    if (isWakeOnly(text)) this.speechFinalTimer = setTimeout(() => this._flushUserTurn(), this.wakeHoldMs ?? WAKE_HOLD_MS);
    else if (this._needsContinuation(text)) this.speechFinalTimer = setTimeout(() => this._flushUserTurn(), UNFINISHED_HOLD_MS);
    else this._flushUserTurn();
  }

  _flushUserTurn() {
    clearTimeout(this.speechFinalTimer);
    this.speechFinalTimer = null;
    // A password said on the call is kept under a reference before it is logged,
    // shown as the caption, kept in the call transcript or sent to the Assistant.
    const text = captureTyped(this.threadId, this.pendingUserText.trim()).text;
    this.pendingUserText = "";
    this._interimTail = "";
    if (!text || this.isStopped) return;

    // A fragment sent (after the hold) can still be taken back if the person goes on (_resumeFragment).
    this.log.info(`👤 USER TRANSCRIPT: "${text}"`);
    this._lastSent = { text, at: Date.now(), fragment: this._needsContinuation(text) };
    this.fullTranscript.push({ speaker: "user", text, timestamp: new Date() });
    this.emit("transcript", { speaker: "user", text, isFinal: true });
    if (this._turnGate && this._turnGate(text) === false) {
      this.log.info("Voice: the utterance is held by the session, not answered");
      return;
    }
    // While a turn is working, what the user says redirects it instead of killing
    // it. Only an explicit "stop" / "cancel that" / "never mind" ends the turn.
    const turn = this._turn;
    if (turn && this._turnActive && !turn.signal.aborted) {
      clearTimeout(turn.resumeTimer);
      if (isStopUtterance(text)) {
        this.log.info("Voice: the user stopped the turn");
        this.interrupt();
        return;
      }
      const cutNow = this._lastCut && Date.now() - this._lastCut.at < 60_000 ? this._lastCut : null;
      if (this.agentService?.steerVoice?.(this.threadId, text, cutNow ? { heard: cutNow.heard } : null, this.requestContext?.turnOrigin || null)) {
        this._lastCut = null; // the steer carries what was heard
        this.log.info("Voice: the utterance joins the running turn as a steer");
        turn.muted = false;
        this._openSpeech(turn); // the answer to the steer is spoken
        return;
      }
      this.log.info("Voice: no running step to steer; starting a new turn", { threadId: this.threadId, runState: this.agentService?.toolLoop?.runState?.(this.threadId) || null });
    }
    const cut = this._lastCut && Date.now() - this._lastCut.at < 60_000 ? this._lastCut : null;
    this._lastCut = null;
    this._processTurn(text, cut ? { voiceCut: { heard: cut.heard } } : {});
    this._lastSent.token = this._turnToken;
  }

  /** Barge-in: stops the speech only. The turn keeps working; what the user then
   * says steers it. If they say nothing (a cough, a noise), speaking resumes. */
  stopSpeaking() {
    this._recordCut();
    const turn = this._turn;
    this.botSpeaking = false;
    this._botAudioUntil = Math.min(this._botAudioUntil || 0, Date.now());
    this._endBotAudioSpan();
    this.emit("speech_stopped");
    if (!turn || turn.signal.aborted) return;
    this._closeSpeech(turn);
    turn.muted = true;
    clearTimeout(turn.resumeTimer);
    turn.resumeTimer = setTimeout(() => {
      if (this._turn !== turn || !turn.muted || turn.signal.aborted || turn.converseDone || this.pendingUserText) return;
      turn.muted = false;
      this._openSpeech(turn);
    }, BARGE_IN_RESUME_MS);
    turn.resumeTimer.unref?.();
  }

  /** The user started talking. If the last reply is still playing (audio is
   * produced faster than it plays, so its turn may be over), note what they heard; a new
   * turn then tells the model the rest was never heard. */
  _recordCut() {
    const spoken = this._lastSpoken;
    if (!spoken?.audioStartedAt || !spoken.spokenText || spoken.cutRecorded) return;
    const playedMs = Date.now() - spoken.audioStartedAt;
    const totalMs = (spoken.spokenText.trim().length / SPOKEN_CHARS_PER_SECOND) * 1000;
    if (playedMs >= totalMs) return; // it had finished playing
    spoken.cutRecorded = true;
    this._lastCut = { heard: heardPrefix(spoken.spokenText, playedMs), at: Date.now() };
  }

  /** The conversation was cleared during the call: the next turn doesn't bring back what was said before. */
  forgetConversation() {
    this._lastSpoken = null;
    this._lastCut = null;
    this.fullTranscript = [];
  }

  _closeSpeech(turn) {
    const segment = turn.segment;
    turn.segment = null;
    if (!segment) return;
    segment.closed = true;
    segment.queue.close();
    try { segment.tracker.connection?.close?.(); } catch {}
    segment.tracker.connection = null;
    if (turn.speaking) {
      turn.speaking = false;
      this.emit("bot_speech_end");
    }
  }

  /** One speech stream: text pushed to its queue is synthesized and played. A turn opens a
   * new one after a barge-in, so the rest of the answer is still spoken. */
  _openSpeech(turn) {
    this._closeSpeech(turn);
    const queue = new AsyncStreamQueue();
    const tracker = { connection: null };
    this.activeTtsConnectionTracker = tracker;
    const segment = { queue, tracker, closed: false };
    turn.segment = segment;
    const { signal } = turn;
    segment.done = (async () => {
      let audioStream = null;
      try {
        audioStream = await Promise.race([
          Promise.resolve(this.aiInfManager.streamSpeech(this.ttsModel, queue, {
            provider: this.ttsProvider,
            ...(this.localSpeech ? { localSpeech: this.localSpeech, evictionPriority: 5 } : {}),
            signal,
            voice: this.ttsVoice,
            sample_rate: this.ttsSampleRate,
            connectionTracker: tracker,
            onStatus: (status) => this.emit("model_status", { kind: "tts", ...status }),
            // The audio of this clause has all been handed over (exact anchor).
            onClauseEnd: (text) => { if (!signal.aborted && !segment.closed) this.emit("speech_clause_end", { text }); },
          })),
          new Promise((_, reject) => {
            if (signal.aborted) return reject(new DOMException("Aborted", "AbortError"));
            signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
          }),
        ]);
      } catch (e) {
        if (allowanceRefusal(e)) { this._onVoiceAllowance(e, "tts"); return; }
        if (!signal.aborted && !segment.closed) {
          this.log.error("TTS stream setup error", e);
          if (this.localSpeech) {
            this.localSpeech.failed();
            await this._endWithSentence(VOICE_SENTENCES.serviceUnavailable);
          }
        }
      }
      if (!audioStream) return;
      try {
        for await (const pcmChunk of audioStream) {
          if (signal.aborted || segment.closed) break;
          if (pcmChunk && pcmChunk.byteLength > 0) {
            if (!turn.audioStartedAt) turn.audioStartedAt = Date.now();
            if (!turn.speaking) {
              turn.speaking = true;
              this.botSpeaking = true;
              if (!turn.loggedAudio) {
                turn.loggedAudio = true;
                this.log.info(`[latency] First audio chunk (audible) at ${Date.now() - turn.startedAt}ms`);
              }
              this.emit("bot_speech_start");
            }
            this._noteBotAudio(pcmChunk.byteLength);
            this.emit("audio_chunk", pcmChunk);
          }
        }
      } catch (e) {
        if (allowanceRefusal(e)) this._onVoiceAllowance(e, "tts");
        else if (e.name !== "AbortError" && !segment.closed) {
          this.log.error("Audio Stream Error", e);
          if (this.localSpeech && !signal.aborted && !this.isStopped) {
            this.localSpeech.failed();
            await this._endWithSentence(VOICE_SENTENCES.serviceUnavailable);
          }
        }
      }
      // All audio for the text pushed so far has arrived (not when cut short).
      if (!signal.aborted && !segment.closed) this.emit("speech_audio_done");
      if (turn.segment === segment && turn.speaking) {
        turn.speaking = false;
        this.botSpeaking = false;
        this.emit("bot_speech_end");
      }
    })();
    return segment;
  }

  /** When its own audio stops being heard (queued audio plays out after it is made). */
  _noteBotAudio(bytes) {
    const now = Date.now();
    const ms = bytes / ((this.ttsSampleRate || 24000) * 2 / 1000);
    const from = Math.max(now, this._botAudioUntil || 0);
    this._botAudioUntil = from + ms;
    // When its voice was playing, kept for a while: echo is recognised by when it was spoken.
    const spans = (this._botAudioSpans ||= []);
    const last = spans[spans.length - 1];
    if (last && from <= last[1] + 50) last[1] = this._botAudioUntil; else spans.push([from, this._botAudioUntil]);
    while (spans.length && spans[0][1] < now - ECHO_TEXT_MS) spans.shift();
  }

  /** Playback was flushed: its voice stopped now. */
  _endBotAudioSpan() {
    const last = (this._botAudioSpans || [])[this._botAudioSpans?.length - 1];
    if (last) last[1] = Math.min(last[1], Date.now());
  }

  /** The wall-clock time of a moment in the audio sent to STT (seconds since the connection). */
  _noteSttAudio(buffer) {
    const sec = this._sttAudioSec || 0;
    const clock = (this._sttClock ||= []);
    clock.push([sec, Date.now()]);
    if (clock.length > 4000) clock.splice(0, 1000);
    this._sttAudioSec = sec + (buffer?.length || 0) / ((this.inputSampleRate || 16000) * 2);
  }

  _wallAt(sec) {
    const clock = this._sttClock || [];
    if (!clock.length) return null;
    let lo = 0, hi = clock.length - 1;
    if (sec < clock[0][0]) return clock[0][1] - (clock[0][0] - sec) * 1000;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (clock[mid][0] <= sec) lo = mid; else hi = mid - 1; }
    return clock[lo][1] + (sec - clock[lo][0]) * 1000;
  }

  /**
   * Whether words at [start, start + duration] in the STT audio were spoken while its own voice
   * was playing (plus the echo tail). null when the STT gives no timing (the old window is used).
   */
  _spokenOverBotAudio(start, duration) {
    if (typeof start !== "number") return null;
    const from = this._wallAt(start), to = this._wallAt(start + (Number(duration) || 0));
    if (from === null || to === null) return null;
    return (this._botAudioSpans || []).some(([a, b]) => from <= b + ECHO_TAIL_MS && to >= a);
  }

  /** Its audio is still playing (made faster than it plays, so after the stream ended too). */
  _audioPlaying() {
    return Date.now() < (this._botAudioUntil || 0);
  }

  /** While its own voice may still reach the mic: speaking, or within ECHO_TAIL_MS of the end. */
  _inEchoWindow() {
    return Boolean(this.botSpeaking) || Date.now() < (this._botAudioUntil || 0) + ECHO_TAIL_MS;
  }

  /** What it said in the last ECHO_TEXT_MS, to recognise its own words coming back. */
  _recentBotText() {
    const since = Date.now() - ECHO_TEXT_MS;
    this._botTextLog = (this._botTextLog || []).filter((e) => e.at >= since);
    // The log holds streamed pieces ("I", "'m doing well", ", thank you!"): they are joined as
    // they were spoken. Joining them with spaces split words ("I 'm"), so its own "I'm doing
    // well." no longer matched and came back as the user's turn (2026-12-08, the VM).
    return this._botTextLog.map((e) => e.text).join("");
  }

  /**
   * AppMage Cloud's allowance ran out for listening (part "stt") or speech ("tts"): the session
   * ends cleanly with why and when it's back (aiAllowance.js), once. The sentence is shown in the
   * pill and saved in the conversation; it is spoken only when speech itself still works (listening
   * was refused). Readiness then says voice is unavailable until the window opens, so the wake word
   * shows the note instead of chiming.
   */
  _onVoiceAllowance(error, part) {
    return this._endForAllowance(error, part).catch((err) => this.log.error("Voice: ending for the allowance failed", { error: err?.message }));
  }

  async _endForAllowance(error, part) {
    if (part === "tts") this._ttsRefused = true;
    if (this._allowanceEnding) return;
    this._allowanceEnding = true;
    const refusal = allowanceRefusal(error);
    this.log.warn("Voice: AppMage Cloud allowance used up; ending the voice session", { part, window: refusal?.window || null, resetsAt: refusal?.resetsAt || null });
    this.agentService?.backendManager?.noteVoiceAllowance?.(refusal);
    const text = (await allowanceFailureText(this.appServer, error).catch(() => null)) || SENTENCES.generic;
    // Saved in the conversation like a failed turn (shown there, and spoken nowhere else).
    Promise.resolve(this.agentService?.recordVoiceFailure?.(this.threadId, error, { voiceSessionId: this.voiceSessionId }))
      .catch((err) => this.log.warn("Voice: allowance notice not saved", { error: err?.message }));
    // Said from its clip (the time is on the screen); else spoken live when only listening was
    // refused and speech still works; else shown only.
    const clip = await this._playSentence(allowanceClipKey(refusal || error));
    const speak = !clip.played && part === "stt" && !this._ttsRefused && !this.isStopped;
    if (clip.played) {
      try { this.sttConnection?.close?.(); } catch {}
      this.sttConnection = null;
      if (this.botSpeaking || this._turn) this.interrupt();
      this.fullTranscript.push({ speaker: "assistant", text, timestamp: new Date() });
      this.emit("transcript", { speaker: "assistant", text, isFinal: true });
    } else if (speak) {
      try { this.sttConnection?.close?.(); } catch {}
      this.sttConnection = null;
      if (this._turnActive) this.interrupt();
      this._pendingReplies = [text];
      await this._sayPendingReplies();
    } else {
      if (this.botSpeaking || this._turn) this.interrupt();
      this.fullTranscript.push({ speaker: "assistant", text, timestamp: new Date() });
      this.emit("transcript", { speaker: "assistant", text, isFinal: true });
    }
    // The pill and the window show the sentence (agentResponse "error"); the session ends, after
    // the sentence has been heard when it was spoken. A session that doesn't follow errors hangs up.
    const ended = Object.assign(new Error(text), { code: error?.code || "ALLOWANCE_USED", allowance: true, afterPlayback: speak, holdMs: clip.played ? clip.durationMs : 0, sentenceKey: allowanceClipKey(refusal || error) });
    if (this.listenerCount("error") > 0) this.emit("error", ended);
    else this.emit("hangup", { afterPlayback: speak, reason: "allowance-used-up" });
  }

  /** The words for a turn that failed outright (providerFailure: offline, unreachable, generic). */
  async _failureSentence(error) {
    return (await this._failure(error)).text;
  }

  /** The words for a failed turn and the clip that says them (ai/systemSentences.js). */
  async _failure(error) {
    try {
      // AppMage Cloud's allowance used up: which window and when it's back (aiAllowance.js).
      const allowance = await allowanceFailureText(this.appServer, error).catch(() => null);
      if (allowance) return { text: allowance, key: allowanceClipKey(error) };
      const readiness = await this.agentService?.backendManager?.getReadiness?.({ fresh: true }).catch(() => null);
      const sentence = reachSentence(error, readiness) || genericSentence(error);
      const t = await serverText(this.appServer);
      // A detail can't be pre-recorded: its clip is the plain "try again" sentence.
      return { text: t(sentence.key, sentence.params || {}), key: sentence.key === SENTENCES.genericWithDetail ? SENTENCES.generic : sentence.key };
    } catch {
      return { text: SENTENCES.generic, key: SENTENCES.generic };
    }
  }

  /** The shared player of the pre-recorded system sentences (SystemSentencePlayer). */
  get sentencePlayer() {
    return this._sentencePlayer || (this._sentencePlayer = systemSentencePlayer(this.appServer));
  }

  set sentencePlayer(player) {
    this._sentencePlayer = player;
  }

  /** Says a system sentence from its clip: { played, durationMs } (played false: no clip). */
  async _playSentence(key) {
    // Never aloud at the computer for a conversation held from a phone, or for one that is over.
    if (!key || this.isStopped || this.context?.systemContext?.remote === true) return { played: false, durationMs: 0 };
    return Promise.resolve(this.sentencePlayer?.play?.(key)).then((r) => r || { played: false, durationMs: 0 }).catch(() => ({ played: false, durationMs: 0 }));
  }

  /**
   * The session can't go on (listening never connected or was lost for good): ends it with one
   * plain sentence, said from its clip (no live speech needed), shown in the pill.
   */
  async _endWithSentence(key) {
    const t = await serverText(this.appServer).catch(() => (k) => k);
    const text = t(key);
    const { played, durationMs } = await this._playSentence(key);
    this.emit("error", Object.assign(new Error(text), { sentenceKey: key, holdMs: played ? durationMs : 0 }));
  }

  _speak(turn, text) {
    if (!text || turn.muted || this.isStopped) return;
    if (this._speechFilter) {
      turn.filter ||= this._speechFilter();
      this._speakNow(turn, turn.filter.push(text));
      return;
    }
    this._speakNow(turn, text);
  }

  /** What a filtered reply still holds (its last, unfinished sentence), said before its speech closes. */
  _flushSpeech(turn) {
    if (!turn.filter) return;
    const rest = turn.filter.end();
    if (rest && !turn.muted) this._speakNow(turn, rest);
  }

  _speakNow(turn, text) {
    if (!text || this.isStopped) return;
    if (this.localSpeech) this._cancelWarmup();
    (this._botTextLog ||= []).push({ text, at: Date.now() });
    if (!turn.segment) this._openSpeech(turn);
    turn.segment.queue.push(text);
    turn.spokenChars += text.length;
    turn.spokenText = (turn.spokenText || "") + text;
    this.emit("speech_text", { text: turn.spokenText });
  }

  /**
   * Sub-agent events for this voice thread. Spoken as their own turn as soon as the
   * conversation is idle (never over the user or an answer in progress). `take` returns the
   * framed events not yet delivered; `ack` confirms them once that turn has finished.
   */
  deliverBackgroundEvents(take, ack) {
    this._pendingBackground = { take, ack };
    if (!this._turnActive && !this.pendingUserText && !this.isStopped) this._runBackground();
  }

  async _runBackground() {
    const job = this._pendingBackground;
    this._pendingBackground = null;
    if (!job || this.isStopped) return;
    try {
      const text = await job.take();
      if (text) await this._processTurn(text, { untrustedSource: "subagent" });
    } catch (error) {
      this.log.warn("Voice: delivering sub-agent events failed", { error: error?.message });
    } finally {
      await Promise.resolve(job.ack?.()).catch(() => {});
    }
  }

  /**
   * s05 (2026-12-09): a reply that finished after the call moved on -- a turn resumed once its
   * approval was answered on screen -- is said when the conversation is idle, so the call hears
   * how it ended. Without this the card stayed on "Let me check your calendar..." and nothing
   * was said after the approval. No model call: the reply is spoken as it was written.
   */
  deliverReply(text) {
    const said = String(text || "").trim();
    if (!said || this.isStopped) return;
    (this._pendingReplies ||= []).push(said);
    if (!this._turnActive && !this.pendingUserText) this._sayPendingReplies();
  }

  async _sayPendingReplies() {
    const said = (this._pendingReplies || []).splice(0).join(" ");
    if (!said || this.isStopped) return;
    const turnToken = (this._turnToken = (this._turnToken || 0) + 1);
    this._turnActive = true;
    this.currentTurnController = new AbortController();
    const turn = { token: turnToken, signal: this.currentTurnController.signal, startedAt: Date.now(), segment: null, speaking: false, muted: false, spokenChars: 0, heardChars: null, resumeTimer: null };
    this._turn = turn;
    this._lastSpoken = turn;
    this.emit("speech_begin");
    try {
      this._speak(turn, said);
      this.emit("transcript", { speaker: "assistant", text: said, isFinal: true });
      turn.converseDone = true;
      this._flushSpeech(turn);
      turn.segment?.queue.close();
      for (let segment = turn.segment; segment; segment = turn.segment !== segment ? turn.segment : null) {
        await segment.done;
      }
      if (!turn.signal.aborted) this.fullTranscript.push({ speaker: "assistant", text: said, timestamp: new Date() });
    } catch (e) {
      if (e?.name !== "AbortError") this.log.warn("Voice: saying a finished reply failed", { error: e?.message });
    } finally {
      if (turn.speaking) {
        turn.speaking = false;
        this.botSpeaking = false;
        this.emit("bot_speech_end");
      }
      if (this._turnToken === turnToken) {
        this._turnActive = false;
        if (this._turn === turn) this._turn = null;
        if (this._pendingBackground && !this.pendingUserText) setTimeout(() => this._runBackground(), 0);
      }
    }
  }

  _processTurn(inputText, extra = {}) {
    if (this.isStopped) return Promise.resolve();
    return (this.turnDone = this._runTurn(inputText, extra));
  }

  async _runTurn(inputText, extra) {
    this.interrupt();
    const turnToken = (this._turnToken = (this._turnToken || 0) + 1);
    this._turnActive = true;
    this.currentTurnController = new AbortController();
    const signal = this.currentTurnController.signal;
    // Latency instrumentation: nothing between the user's final transcript and the
    // first audible word is otherwise visible in the logs, so a slow turn just looks
    // like silence. Log elapsed-ms at each milestone to see where the time goes.
    const turn = { token: turnToken, signal, startedAt: Date.now(), segment: null, speaking: false, muted: false, spokenChars: 0, heardChars: null, resumeTimer: null };
    this._turn = turn;
    this._lastSpoken = turn;
    this.emit("speech_begin"); // A new reply for the spoken-words caption
    this.emit("turn_start"); // The card shows the Assistant working from here
    const elapsed = () => `${Date.now() - turn.startedAt}ms`;
    let loggedFirstToken = false;
    let fullResponseText = "";
    let wasAborted = false;

    try {
      this._openSpeech(turn);
      try {
        const outcome = await this.agentService.converse(this.threadId, inputText, {
          controller: this.currentTurnController,
          voiceMode: true,
          voiceSessionId: this.voiceSessionId,
          // A call from a device: its turns end when that device's access does.
          ...(this.requestContext?.turnOrigin ? { origin: this.requestContext.turnOrigin } : {}),
          ...(extra.untrustedSource ? { untrustedSource: extra.untrustedSource } : {}),
          ...(extra.voiceCut ? { voiceCut: extra.voiceCut } : {}),
          callIntent: this.callIntent,
          callBrief: this.callBrief,
          onTextDelta: (delta) => {
            if (signal.aborted) return;
            if (!loggedFirstToken) {
              loggedFirstToken = true;
              this.log.info(`[latency] First LLM token at ${elapsed()}`);
            }
            fullResponseText += delta;
            this.emit("transcript", { speaker: "assistant", text: fullResponseText, isFinal: false });
            this._speak(turn, delta);
          },
          // Each step is shown on the card in plain words; before the first slow step,
          // when the model said nothing yet, a short line is spoken so the wait is never silent.
          onToolActivity: (entry) => {
            if (signal.aborted || entry?.phase !== "started") return;
            turn.toolStarted = true;
            const step = stepLabel(entry);
            this.emit("step", { label: step?.label || null });
            if (step?.preamble && !turn.spokenChars && !turn.preambled && !turn.muted) {
              turn.preambled = true;
              this._speak(turn, `${step.preamble} `);
            }
          },
        });

        if (outcome?.type === "pendingApproval" && this.context?.mode === "phoneCall") {
          // On a phone call the other party is listening: an approval request is never spoken to
          // them (design defect 2). The person sees it on their screen.
          this.log.info("Voice: an approval is waiting on the person's screen; not said on the call");
        } else if (outcome?.type === "pendingApproval") {
          // Approvals are never given by voice; the request is on screen. Spoken like a
          // call: one short sentence. What exactly is asked (the tool, its arguments) is on the
          // card, never read aloud ("Call validated AppMageOS RPC: ..." was).
          const approvalPrompt = "That needs your OK: it's on your screen.";
          fullResponseText += (fullResponseText ? " " : "") + approvalPrompt;
          this.emit("transcript", { speaker: "assistant", text: fullResponseText, isFinal: true });
          turn.muted = false;
          this._speak(turn, approvalPrompt);
        } else if (outcome?.type === "message" && fullResponseText.trim() && typeof outcome.message?.content === "string" && outcome.message.content.trim() && !signal.aborted) {
          // 2026-12-10 default s05: the reply card held two wordings of one reply. A reply the
          // checks sent back streams again after the first ("I've added it ... I've added lunch
          // with Priya ..."); the card shows the turn's one final reply, not every streamed try.
          fullResponseText = finalReplyText(fullResponseText, outcome.message.content);
        } else if (outcome?.type === "message" && !fullResponseText.trim() && typeof outcome.message?.content === "string" && outcome.message.content.trim() && !signal.aborted) {
          // A reply that was never streamed (the step limit, an error) is still said, not left
          // as silence after a long wait (2026-12-05).
          const said = outcome.message.content.trim();
          fullResponseText = said;
          turn.muted = false;
          this._speak(turn, said);
        }
      } catch (e) {
        if (e.name !== "AbortError") this.log.error("Turn converse error", e);
        wasAborted = signal.aborted;
        // A turn that failed outright is said in one plain sentence, never only logged
        // (silence after "Hey AppMage" when offline). Nothing already said is repeated.
        if (!wasAborted && e?.name !== "AbortError" && !fullResponseText.trim()) {
          const { text: said, key } = await this._failure(e);
          fullResponseText = said; // captioned with the turn's reply below
          // Said from its pre-recorded clip when there is one (offline there is no live speech);
          // else spoken as before.
          const { played } = await this._playSentence(key);
          if (!played) {
            turn.muted = false;
            this._speak(turn, said);
          }
        }
      } finally {
        turn.converseDone = true;
        clearTimeout(turn.resumeTimer);
        this._flushSpeech(turn);
        turn.segment?.queue.close();
      }
      // Wait for whatever is still being spoken (segments opened after a barge-in included).
      for (let segment = turn.segment; segment; segment = turn.segment !== segment ? turn.segment : null) {
        await segment.done;
      }

      if (!wasAborted && fullResponseText) {
        this.fullTranscript.push({ speaker: "assistant", text: fullResponseText, timestamp: new Date() });
        this.emit("transcript", { speaker: "assistant", text: fullResponseText, isFinal: true });
      }
    } catch (e) {
      if (e.name !== "AbortError") this.log.error("Turn processing error", e);
    } finally {
      clearTimeout(turn.resumeTimer);
      if (turn.speaking) {
        turn.speaking = false;
        this.botSpeaking = false;
        this.emit("bot_speech_end");
      }
      // The Assistant said goodbye and asked to end the call (end_voice). The session
      // closes once that goodbye has finished playing.
      const ending = this.agentService?.takeVoiceEndRequest?.(this.threadId);
      if (ending && !this.isStopped) {
        this.log.info("Voice call ended by the Assistant", { reason: ending.reason || null });
        this.emit("hangup", { afterPlayback: true, reason: "assistant-ended" });
      }
      if (this._turnToken === turnToken) {
        this._turnActive = false;
        this.emit("step", { label: null });
        this.emit("turn_end");
        if (this._turn === turn) this._turn = null;
        if (this._pendingBackground && !this.pendingUserText) setTimeout(() => this._runBackground(), 0);
        else if (this._pendingReplies?.length && !this.pendingUserText) setTimeout(() => this._sayPendingReplies(), 0);
      }
    }
  }

  /** finishTurn: the running turn goes on silently (its speech stops, its work and its result don't). */
  async stop({ finishTurn = false } = {}) {
    this._cancelWarmup();
    this.clearCaptureHistory();
    this.isStopped = true;
    clearTimeout(this.speechFinalTimer);
    if (finishTurn && this._turnActive && this._turn) {
      const turn = this._turn;
      turn.muted = true;
      clearTimeout(turn.resumeTimer);
      this._closeSpeech(turn);
      this.botSpeaking = false;
      this.emit("speech_stopped");
    } else this.interrupt();

    if (this.sttConnection) {
      try {
        this.sttConnection.close();
      } catch {}
      this.sttConnection = null;
    }
  }
}
