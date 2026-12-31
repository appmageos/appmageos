import { Logger } from "@appmage/app-sdk";
import { AudioMediaBackend } from "./AudioMediaBackend.js";
import { VideoMediaBackend } from "./VideoMediaBackend.js";
import { failureKind, failureTitle, isNetworkSource, sourceOf } from "./PlaybackFailure.js";
import { MediaSubtitleManager, MediaBufferingController } from "./MediaTrackManager.js";

/** After so many in a row the list stops: more likely the disk or the network is gone than every title broken. */
const FAILURES_IN_A_ROW = 3;

export class MediaPlaybackController {
  get log() { return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger(this.constructor.name) : new Logger(this.constructor.name)); }
  constructor({ playbackState, queueController, sourceResolver, appClient }) {
    this.state = playbackState;
    this.queue = queueController;
    this.queue.playsOutside = () => Boolean(this.state.currentTrack) && ["playing", "loading", "stalled", "paused"].includes(this.state.status);
    this.resolver = sourceResolver;
    this.appClient = appClient;

    this.activeBackend = null;
    this.lastTimeUpdate = 0;
    this.resumeSaveTimer = null;
    this._attempt = 0; // counts playTrack calls: what a replaced one still reports is not said
    this._starting = null; // { error } while an attempt starts: its backend may report the failure twice
    this._current = null; // { item, skip }
    this._failures = 0;

    this._initBackends();
    this.subtitleManager = new MediaSubtitleManager(this.state, this.videoBackend, this.appClient);
    this.buffering = new MediaBufferingController(this.state);
  }

  /** What was asked to play last, as the queue holds it. */
  get currentItem() { return this._current?.item ?? null; }

  getAnalyser() {
    return this.audioBackend?.getAnalyser?.();
  }

  _initBackends() {
    const callbacks = {
      onLoadStart: () => {
        this.state.setStatus("loading");
      },
      onCanPlay: (duration) => {
        if (duration) this.state.setDuration(duration);
      },
      onPlaying: () => {
        this.state.setStatus("playing");
        this._startResumePointSaving();
      },
      onPause: () => {
        if (this.state.status !== "loading" && this.state.status !== "error") {
          this.state.setStatus("paused");
        }
        this.saveResumePoint();
      },
      onWaiting: () => {
        if (this.state.status === "playing") {
          this.buffering.handleStall();
        }
      },
      onTimeUpdate: (currentTime, duration) => {
        if (this.state.status === "stalled") {
          this.buffering.handleRecovery();
        }
        if (currentTime > 2 && this.state.status === "playing") this._failures = 0;
        const now = Date.now();
        // Throttle UI notification to ~10Hz (100ms)
        if (now - this.lastTimeUpdate > 90) {
          this.lastTimeUpdate = now;
          this.state.setPosition(currentTime);
          if (duration && duration !== this.state.duration) {
            this.state.setDuration(duration);
          }
        }
      },
      onProgress: (ratio) => {
        this.state.setBuffered(ratio);
      },
      onEnded: () => {
        this.state.setStatus("ended");
        this._stopResumePointSaving();
        this._handleTrackEnded().catch(error => {
          this.state.setStatus("error", error.message);
          this.log.warn("Media end-of-track transition failed", { message: error.message });
        });
      },
      onError: (msg, cause) => {
        const error = Object.assign(new Error(msg), { mediaErrorCode: cause?.code });
        if (this._starting) this._starting.error ||= error;
        else if (this.state.status !== "error") this._failed(error, this._attempt);
      },
      onTracksDiscovered: ({ subtitleTracks }) => {
        this.subtitleManager.found(subtitleTracks);
      },
      onSystemVolumeChange: (vol, muted) => {
        this.state.setVolumeFromSystem(vol, muted);
        this.videoBackend?.setVolume(vol);
        this.videoBackend?.setMuted(muted);
      }
    };

    const forBackend = name => Object.fromEntries(Object.entries(callbacks).map(([event, handler]) => [event, (...args) => {
      if (event === "onSystemVolumeChange" || this.activeBackend === this[name]) handler(...args);
    }]));
    this.audioBackend = new AudioMediaBackend(forBackend("audioBackend"), this.appClient);
    this.videoBackend = new VideoMediaBackend(forBackend("videoBackend"));
    this.activeBackend = this.audioBackend;
  }

  /**
   * @param {{ resume?: boolean, skip?: boolean, automatic?: boolean }} [options] skip: when it can't be played and is
   * the queue's current title, go on with the next one; automatic: the queue goes on by itself after a failure
   */
  async playTrack(item, { resume = true, skip = true, automatic = false } = {}) {
    const attempt = ++this._attempt;
    const replaced = () => attempt !== this._attempt;
    const starting = this._starting = { error: null };
    this._current = { item, skip };
    let loaded = false;
    if (!automatic) { this._failures = 0; this.state.setNotice(null); }
    try {
      this.state.setStatus("loading");
      const resolved = await this.resolver.resolve(item);
      if (replaced()) return;

      if (resolved.isPlaylist) return this.playQueue(resolved.items, 0);

      // Check which backend to activate
      const isVideo = resolved.kind === "video";
      const nextBackend = isVideo ? this.videoBackend : this.audioBackend;
      const prevBackend = isVideo ? this.audioBackend : this.videoBackend;

      await prevBackend.pause();
      if (replaced()) return;
      this.activeBackend = nextBackend;
      loaded = true;

      this.state.setTrack(resolved);
      void this.subtitleManager.open(resolved);

      // Load media
      await this.activeBackend.load(resolved.streamUrl, resolved, this.queue?.items, this.queue?.currentIndex);
      if (replaced()) return;
      this.activeBackend.setVolume(this.state.volume);
      this.activeBackend.setMuted(this.state.muted);
      await this.activeBackend.setPlaybackRate(this.state.playbackRate);

      // Check resume point for video or long audio
      if (resume && !resolved.isLive && this.appClient?.rpc) {
        try {
          const pt = await this.appClient.rpc("MediaRpc.getResumePoint", { sourceUri: resolved.sourceUri });
          if (replaced()) return;
          if (pt && pt.position > 10) {
            await this.activeBackend.seek(pt.position);
          }
        } catch {}
      }

      await this.activeBackend.play();
      if (replaced()) return;
      if (starting.error) throw starting.error;
      this._starting = null;

      // Record to play history
      if (this.appClient?.rpc) {
        if (resolved.detailsLater) void this._addDetails(resolved).then(() => this._recordPlay(resolved));
        else this._recordPlay(resolved);

        if (resolved.sourceType === "radio" && resolved.stationuuid) {
          this.appClient.rpc("MediaRpc.recordRadioClick", { stationuuid: resolved.stationuuid }).catch(() => {});
        }
      }
    } catch (err) {
      if (replaced()) return;
      this._starting = null;
      // What played before goes on in its backend when the new one could not even be found.
      if (!loaded) await Promise.resolve(this.activeBackend?.pause()).catch(() => {});
      if (!replaced()) await this._failed(Object.assign(err, { mediaErrorCode: err.mediaErrorCode ?? starting.error?.mediaErrorCode }), attempt);
    }
  }

  /** A file the library doesn't know plays first; its title and cover come after. */
  async _addDetails(track) {
    delete track.detailsLater;
    try { this.state.completeTrack(track, await this.resolver.details(track)); }
    catch (error) { this.log.warn("The file's own title and cover could not be read", { message: error?.message }); }
  }

  _recordPlay(track) {
    this.appClient.rpc("MediaRpc.recordPlay", {
      mediaId: track.id,
      sourceUri: track.sourceUri,
      sourceKind: `${track.sourceType}_${track.kind}`,
      title: track.title,
      subtitle: track.artist || track.album || "",
      duration: track.duration
    }).catch(() => {});
  }

  /** An attempt failed: say it, and go on with the queue when the title was its current one. */
  async _failed(error, attempt) {
    const { item, skip } = this._current || {};
    this.log.warn("Media could not be played", { message: error.message });
    this._stopResumePointSaving();
    this.state.setStatus("error", error.message);
    if (!item) return;
    let kind = failureKind(error, item);
    if (kind !== "missing" && !isNetworkSource(item) && await this.resolver.isMissing?.(sourceOf(item))) kind = "missing";
    if (attempt !== this._attempt) return;
    this._failures += 1;
    const queue = this.queue, count = this._failures, stopped = count >= FAILURES_IN_A_ROW;
    // Another station is not what someone who chose a station wants, and WebKit's refusal to start needs a click.
    const next = skip && !stopped && error.name !== "NotAllowedError" && !item.isLive && item.sourceType !== "radio" && !item.stationuuid
      // What waits in the queue comes after a title that isn't in it.
      && this.state.repeatMode !== "one" && (queue?.waiting || (queue?.items.length > 1 && sourceOf(queue.getCurrent()) === sourceOf(item)))
      && queue.hasNext(this.state.repeatMode, this.state.shuffle);
    this.state.setNotice({ kind, title: failureTitle(item), item, count, next: Boolean(next), stopped: stopped && queue?.items.length > 1 });
    if (next) await this.playTrack(queue.advance(this.state.repeatMode, this.state.shuffle), { automatic: true });
  }

  /** "Try again" on the line that says what did not play. */
  async retryFailed() {
    const item = this.state.notice?.item;
    if (!item) return;
    const index = this.queue.items.findIndex(entry => sourceOf(entry) === sourceOf(item));
    if (index >= 0 && index !== this.queue.currentIndex) this.queue.select(index);
    await this.playTrack(item);
  }

  async playQueue(items, startIndex = 0) {
    if (!items || items.length === 0) return;
    this.queue.setQueue(items, startIndex);
    const current = this.queue.getCurrent();
    if (current) {
      await this.playTrack(current);
    }
  }

  async togglePlayPause() {
    if (!this.state.currentTrack && this.queue.waiting) this.queue.select(this.queue.currentIndex);
    const track = this.state.currentTrack || this.queue.getCurrent() || this.queue.items[0];
    if (!track) return;

    if (this.state.status === "playing") {
      return this.pause();
    } else {
      if (!this.activeBackend || this.state.status === "idle" || this.state.status === "error" || track.isLive || !this.activeBackend._loaded) {
        await this.playTrack(track);
      } else {
        await this.play();
      }
    }
  }

  async play() {
    if (!this.activeBackend) {
      if (this.state.currentTrack) {
        return this.playTrack(this.state.currentTrack);
      }
      return;
    }
    try {
      const res = await this.activeBackend.play();
      if (res && res.success === false && this.state.currentTrack) {
        await this.playTrack(this.state.currentTrack);
      }
    } catch (err) {
      if (this.state.currentTrack) {
        await this.playTrack(this.state.currentTrack);
      } else {
        this.state.setStatus("error", err.message);
      }
    }
  }

  pause() {
    if (this.activeBackend) {
      return this.activeBackend.pause();
    }
  }

  async stop() {
    await this.pause();
    if (!this.state.currentTrack?.isLive) await this.seek(0);
    this._stopResumePointSaving();
    // An already-paused/ended HTMLMediaElement emits no new pause event.
    // Both backend pause operations have completed before publishing state.
    this.state.setStatus("paused");
  }

  async seek(seconds) {
    if (this.activeBackend && !this.state.currentTrack?.isLive) {
      await this.activeBackend.seek(seconds);
      this.state.setPosition(this.activeBackend.currentTime);
    }
  }

  seekRelative(deltaSeconds) {
    if (this.activeBackend && !this.state.currentTrack?.isLive) {
      const target = Math.max(0, Math.min(this.state.duration, this.state.position + deltaSeconds));
      return this.seek(target);
    }
  }

  /** Repeat One repeats a title that ended; whoever asks for the next one gets the next one. */
  async next() {
    const nextItem = this.queue.advance(this.state.repeatMode === "one" ? "all" : this.state.repeatMode, this.state.shuffle);
    if (nextItem) {
      await this.playTrack(nextItem);
    } else {
      await this.stop();
    }
  }

  async previous() {
    // If playing for > 3 seconds, previous rewinds to start of current track first
    if (this.state.position > 3) {
      return this.seek(0);
    }

    const prevItem = this.queue.rewind(this.state.repeatMode, this.state.shuffle);
    if (prevItem) {
      await this.playTrack(prevItem);
    } else {
      return this.seek(0);
    }
  }

  setVolume(vol) {
    this.state.setVolume(vol);
    this.audioBackend?.setVolume(this.state.volume);
    this.videoBackend?.setVolume(this.state.volume);
  }

  toggleMute() {
    const nextMuted = !this.state.muted;
    this.state.setMuted(nextMuted);
    this.audioBackend?.setMuted(nextMuted);
    this.videoBackend?.setMuted(nextMuted);
  }

  async setPlaybackRate(rate) {
    await this.activeBackend?.setPlaybackRate(rate);
    this.state.setPlaybackRate(rate);
  }

  toggleRepeat() {
    const modes = ["off", "all", "one"];
    const next = modes[(modes.indexOf(this.state.repeatMode) + 1) % modes.length];
    this.state.setRepeatMode(next);
  }

  toggleShuffle() {
    this.state.setShuffle(!this.state.shuffle);
  }

  attachVideoContainer(container) {
    this.videoBackend.attach(container);
  }

  async _handleTrackEnded() {
    this.saveResumePoint(true);
    if (this.state.repeatMode === "one") {
      await this.seek(0);
      await this.play();
      return;
    }
    // Natural completion is not a user stop: keep the final position/status
    // when there is no next item instead of rewinding an exhausted queue.
    if (this.queue.hasNext(this.state.repeatMode, this.state.shuffle)) await this.next();
  }

  _startResumePointSaving() {
    this._stopResumePointSaving();
    this.resumeSaveTimer = setInterval(() => {
      this.saveResumePoint();
    }, 10000);
  }

  _stopResumePointSaving() {
    if (this.resumeSaveTimer) {
      clearInterval(this.resumeSaveTimer);
      this.resumeSaveTimer = null;
    }
  }

  /** Resolves when it is stored, or at once when there is nothing to remember. */
  async saveResumePoint(completed = false) {
    const tr = this.state.currentTrack;
    if (!tr || tr.isLive || !this.appClient?.rpc) return;

    if (tr.kind === "video" || tr.duration > 300) {
      return this.appClient.rpc("MediaRpc.saveResumePoint", {
        sourceUri: tr.sourceUri,
        title: tr.title,
        kind: tr.kind,
        position: completed ? tr.duration : this.state.position,
        duration: this.state.duration || tr.duration
      }).catch(() => {});
    }
  }

  destroy() {
    this._stopResumePointSaving();
    this.audioBackend?.destroy();
    this.videoBackend?.destroy();
  }
}
