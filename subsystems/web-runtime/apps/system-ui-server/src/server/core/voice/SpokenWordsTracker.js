// SpokenWordsTracker -- where the spoken reply is right now.
//
// The TTS stream returns audio without word times. What is known exactly is how much audio
// has played: everything queued for the speaker, minus what is still ahead of it. The text
// position follows from a speaking rate (characters per second): learned from the replies
// this voice already finished, and replaced by the exact rate of the current utterance once
// all of its audio has arrived. The voice card highlights the word at that position.
//
// Exact anchors (Deepgram): each clause is sent with a Flush and Deepgram confirms it after
// the clause's last audio byte, so the end of every clause is known in audio time. Between
// two anchors the words are spaced evenly; the estimate only covers the clause still arriving.
//
// One utterance is the text spoken since the last cut: a barge-in ends it where playback
// stopped, and the reply that continues afterwards is a new utterance.

const DEFAULT_CHARS_PER_SECOND = 14;
const RATE_SMOOTHING = 0.3; // weight of the newest finished utterance in the learned rate

export class SpokenWordsTracker {
  /** `latencyMs`: from queueing audio to hearing it (the output buffer). */
  constructor({ now = () => Date.now(), latencyMs = 0 } = {}) {
    this.now = now;
    this.latencyMs = latencyMs;
    this.charsPerSecond = DEFAULT_CHARS_PER_SECOND;
    this.utteranceId = 0;
    this._reset();
  }

  _reset() {
    this.textOffset = 0; // characters of the turn's spoken text that belong to earlier utterances
    this.text = "";
    this.queuedMs = 0;
    this.queuedUntil = 0;
    this.audioDone = false;
    this.exactRate = null;
    this.cut = null;
    this.anchors = []; // [{ ms: audio queued when the clause ended, char: its end in text }]
  }

  /** A new reply starts (a new engine turn). */
  begin() {
    this.utteranceId += 1;
    this._reset();
  }

  /** The turn's whole spoken text so far (the engine's cumulative text). */
  setText(turnText) {
    this.text = String(turnText || "").slice(this.textOffset);
  }

  /** An audio chunk of `durationMs` was queued for the speaker. */
  addAudio(durationMs) {
    const now = this.now();
    this.queuedMs += durationMs;
    this.queuedUntil = Math.max(now, this.queuedUntil) + durationMs;
    this.audioDone = false;
    this.exactRate = null;
  }

  /** The audio for `clause` has all been queued (Deepgram's Flushed). */
  clauseEnd(clause) {
    const needle = String(clause || "").trim();
    if (!needle) return;
    const last = this.anchors.at(-1);
    const from = last ? last.char : 0;
    const at = this.text.indexOf(needle, from);
    if (at < 0) return;
    this.anchors.push({ ms: this.queuedMs, char: at + needle.length });
  }

  /** All audio for the text so far has arrived: the exact rate is known, and it teaches the
   * learned rate for the next reply. */
  audioComplete() {
    if (this.audioDone || this.queuedMs < 300 || this.text.trim().length < 8) { this.audioDone = true; return; }
    this.audioDone = true;
    this.exactRate = this.text.trim().length / (this.queuedMs / 1000);
    this.charsPerSecond = this.charsPerSecond * (1 - RATE_SMOOTHING) + this.exactRate * RATE_SMOOTHING;
  }

  playedMs() {
    return Math.max(0, this.queuedMs - Math.max(0, this.queuedUntil + this.latencyMs - this.now()));
  }

  playing() {
    return this.queuedUntil + this.latencyMs > this.now();
  }

  /** Index into `text` of the character being spoken now. */
  position() {
    if (this.cut !== null) return this.cut;
    const played = this.playedMs();
    // Nothing queued is still playing: the whole text has been heard, if its audio is in.
    if (!this.playing() && this.audioDone) return this.text.length;
    let ms0 = 0, c0 = 0;
    for (const anchor of this.anchors) {
      if (played <= anchor.ms) {
        const span = anchor.ms - ms0;
        return Math.min(this.text.length, Math.floor(c0 + (span > 0 ? ((played - ms0) / span) * (anchor.char - c0) : 0)));
      }
      ms0 = anchor.ms; c0 = anchor.char;
    }
    const rate = this.exactRate || this.charsPerSecond;
    return Math.min(this.text.length, Math.floor(c0 + ((played - ms0) / 1000) * rate));
  }

  /** The user cut in: playback stops here. Returns the cut position; text spoken after this
   * (the reply going on) becomes a new utterance. */
  cutNow(turnTextLength = null) {
    const at = this.position();
    this.cut = at;
    const snapshot = { utteranceId: this.utteranceId, text: this.text, charIndex: at, cut: true };
    // Whatever comes next starts after all text the engine had queued (unplayed text is dropped).
    const offset = this.textOffset + (turnTextLength !== null ? Math.max(0, turnTextLength - this.textOffset) : this.text.length);
    this.utteranceId += 1;
    this._reset();
    this.textOffset = offset;
    return snapshot;
  }

  snapshot() {
    return { utteranceId: this.utteranceId, text: this.text, charIndex: this.position(), playing: this.playing(), audioDone: this.audioDone };
  }
}
