import { contractError } from "@appmage/app-sdk";
import { Logger } from "@appmage/app-sdk";
export class MediaPlaybackState {
  get log() { return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger(this.constructor.name) : new Logger(this.constructor.name)); }
  constructor() {
    this.currentTrack = null;
    this.status = "idle"; // 'idle', 'loading', 'playing', 'paused', 'stalled', 'error'
    this.position = 0;
    this.duration = 0;
    this.buffered = 0;
    this.volume = this._loadInitialVolume();
    this.muted = this._loadInitialMuted();
    this.playbackRate = 1.0;
    this.repeatMode = "off"; // 'off', 'all', 'one'
    this.shuffle = false;
    this.audioTracks = [];
    this.subtitleTracks = [];
    this.activeAudioTrack = null;
    this.activeSubtitleTrack = null;
    this.radioMeta = { station: "", streamTitle: "", bitrate: 0 };
    this.errorMessage = null;
    this.notice = null; // what did not play: { kind, title, item, next, stopped, count }

    this.stateListeners = new Set();
    this.timeListeners = new Set();
  }

  _loadInitialVolume() {
    try {
      const v = localStorage.getItem("appmage.media.volume");
      return v !== null ? Math.max(0, Math.min(1, parseFloat(v))) : 1.0;
    } catch {
      return 1.0;
    }
  }

  _loadInitialMuted() {
    try {
      return localStorage.getItem("appmage.media.muted") === "true";
    } catch {
      return false;
    }
  }

  setTrack(track) {
    this.currentTrack = track;
    this.position = 0;
    this.duration = track?.duration || 0;
    this.buffered = 0;
    this.errorMessage = null;
    this.subtitleTracks = [];
    this.activeSubtitleTrack = null;
    this.notifyState();
  }

  /** What became known about the track after it began: the position and the subtitles stay. */
  completeTrack(track, details) {
    Object.assign(track, details);
    if (this.currentTrack !== track) return;
    if (!this.duration) this.duration = track.duration || 0;
    this.notifyState();
  }

  setStatus(status, error = null) {
    if (this.status === status && this.errorMessage === error) return;
    this.status = status;
    this.errorMessage = error;
    this.notifyState();
  }

  setNotice(notice) {
    if (this.notice === notice) return;
    this.notice = notice;
    this.notifyState();
  }

  setPosition(pos) {
    this.position = pos;
    this.notifyTime();
  }

  setDuration(dur) {
    if (this.duration === dur) return;
    this.duration = dur;
    this.notifyState();
  }

  setBuffered(buf) {
    this.buffered = Math.max(0, Math.min(1, buf));
    this.notifyTime();
  }

  setVolume(vol) {
    const clamped = Math.max(0, Math.min(1, vol));
    this.volume = clamped;
    if (clamped > 0) this.muted = false;
    this.notifyState();
  }

  setVolumeFromSystem(vol, muted) {
    let changed = false;
    if (typeof vol === "number") {
      const clamped = Math.max(0, Math.min(1, vol));
      if (this.volume !== clamped) {
        this.volume = clamped;
        changed = true;
      }
    }
    if (typeof muted === "boolean" && this.muted !== muted) {
      this.muted = muted;
      changed = true;
    }
    if (changed) {
      this.notifyState();
    }
  }

  setMuted(muted) {
    this.muted = Boolean(muted);
    this.notifyState();
  }

  setPlaybackRate(rate) {
    this.playbackRate = rate;
    this.notifyState();
  }

  setRepeatMode(mode) {
    this.repeatMode = mode; // 'off', 'all', 'one'
    this.notifyState();
  }

  setShuffle(shuffle) {
    this.shuffle = Boolean(shuffle);
    this.notifyState();
  }

  setTracks({ audioTracks = [], subtitleTracks = [], activeAudio = null, activeSubtitle = null }) {
    this.audioTracks = audioTracks;
    this.subtitleTracks = subtitleTracks;
    this.activeAudioTrack = activeAudio;
    this.activeSubtitleTrack = activeSubtitle;
    this.notifyState();
  }

  setRadioMeta(meta) {
    this.radioMeta = { ...this.radioMeta, ...meta };
    this.notifyState();
  }

  subscribeState(fn) {
    this.stateListeners.add(fn);
    return () => this.stateListeners.delete(fn);
  }

  subscribeTime(fn) {
    this.timeListeners.add(fn);
    return () => this.timeListeners.delete(fn);
  }

  notifyState() {
    for (const fn of this.stateListeners) {
      try {
        fn(this);
      } catch (err) {
        this.log.error("State listener error:", err);
      }
    }
  }

  notifyTime() {
    for (const fn of this.timeListeners) {
      try {
        fn(this.position, this.duration, this.buffered);
      } catch (err) {
        this.log.error("Time listener error:", err);
      }
    }
  }
}

export function waitForPlayback(state, predicate, signal) {
  return new Promise((resolve, reject) => {
    let unsubscribe = () => {};
    const finish = error => { unsubscribe(); signal?.removeEventListener("abort", cancel); error ? reject(error) : resolve(); };
    const cancel = () => finish(contractError("CANCELLED", "Playback wait cancelled"));
    const check = () => {
      if (state.status === "error") finish(contractError("PLAYBACK_FAILED", state.errorMessage || "Playback failed"));
      else if (predicate()) finish();
    };
    unsubscribe = state.subscribeState(check);
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel(); else check();
  });
}
