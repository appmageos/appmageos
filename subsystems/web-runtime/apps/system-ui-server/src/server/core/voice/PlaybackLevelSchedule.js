// PlaybackLevelSchedule -- the playback level at the moment it is heard.
//
// TTS audio arrives faster than real time and is queued for the speaker, so the level of a
// chunk measured when it is queued runs ahead of the voice (the avatar's mouth moved early and
// stopped early). Each chunk is cut into short frames, each frame gets the time it will play
// (queue position plus the output latency), and the level is emitted when that time comes.

const FRAME_MS = 40;

export class PlaybackLevelSchedule {
  /** `rmsOf(buffer)` measures one frame; `bytesPerMs` is the PCM rate (24 kHz s16 mono = 48). */
  constructor({ rmsOf, bytesPerMs = 48 } = {}) {
    this.rmsOf = rmsOf;
    this.bytesPerMs = bytesPerMs;
    this.frames = []; // [{ at, rms }], in play order
    this.endAt = 0; // when the last queued frame finishes playing
  }

  /** Queue `pcm` that starts playing (audibly) at `startAt` ms. */
  push(pcm, startAt) {
    const frameBytes = Math.max(2, Math.round((FRAME_MS * this.bytesPerMs) / 2) * 2);
    for (let offset = 0, i = 0; offset < pcm.length; offset += frameBytes, i++) {
      this.frames.push({ at: startAt + i * FRAME_MS, rms: this.rmsOf(pcm.subarray(offset, offset + frameBytes)) });
      this.endAt = Math.max(this.endAt, startAt + (i + 1) * FRAME_MS);
    }
  }

  /** The level to show at `now`: the latest frame that has started; older ones are dropped.
   * `null` when no frame has started since the last call. */
  due(now) {
    let level = null;
    while (this.frames.length && this.frames[0].at <= now) level = this.frames.shift().rms;
    return level;
  }

  /** True while queued frames are still to play (plus one frame of tail). */
  pending(now) {
    return this.endAt > now;
  }

  clear() {
    this.frames = [];
    this.endAt = 0;
  }
}

export const PLAYBACK_FRAME_MS = FRAME_MS;
