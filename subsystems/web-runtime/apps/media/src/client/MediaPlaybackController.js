import { Logger } from "@appmage/app-sdk";
import { AudioMediaBackend } from "./AudioMediaBackend.js";
import { VideoMediaBackend } from "./VideoMediaBackend.js";
import { MediaSubtitleManager, MediaBufferingController } from "./MediaTrackManager.js";

export class MediaPlaybackController {
  get log() { return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger(this.constructor.name) : new Logger(this.constructor.name)); }
  constructor({ playbackState, queueController, sourceResolver, appClient }) {
    this.state = playbackState;
    this.queue = queueController;
    this.resolver = sourceResolver;
    this.appClient = appClient;

    this.activeBackend = null;
    this.lastTimeUpdate = 0;
    this.resumeSaveTimer = null;

    this._initBackends();
    this.subtitleManager = new MediaSubtitleManager(this.state, this.videoBackend);
    this.buffering = new MediaBufferingController(this.state);
  }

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
        if (this.state.status !== "loading") {
          this.state.setStatus("paused");
        }
        this._saveCurrentResumePoint();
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
      onError: (msg) => {
        this.state.setStatus("error", msg);
        this._stopResumePointSaving();
      },
      onTracksDiscovered: ({ subtitleTracks }) => {
        this.state.setTracks({
          subtitleTracks,
          activeSubtitle: this.state.activeSubtitleTrack
        });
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

  async playTrack(item, { resume = true } = {}) {
    try {
      this.state.setStatus("loading");
      const resolved = await this.resolver.resolve(item);

      if (resolved.isPlaylist && resolved.items?.length > 0) {
        return this.playQueue(resolved.items, 0);
      }

      // Check which backend to activate
      const isVideo = resolved.kind === "video";
      const nextBackend = isVideo ? this.videoBackend : this.audioBackend;
      const prevBackend = isVideo ? this.audioBackend : this.videoBackend;

      await prevBackend.pause();
      this.activeBackend = nextBackend;

      this.state.setTrack(resolved);

      // Load media
      await this.activeBackend.load(resolved.streamUrl, resolved, this.queue?.items, this.queue?.currentIndex);
      this.activeBackend.setVolume(this.state.volume);
      this.activeBackend.setMuted(this.state.muted);
      await this.activeBackend.setPlaybackRate(this.state.playbackRate);

      // Check resume point for video or long audio
      if (resume && !resolved.isLive && this.appClient?.rpc) {
        try {
          const pt = await this.appClient.rpc("MediaRpc.getResumePoint", { sourceUri: resolved.sourceUri });
          if (pt && pt.position > 10) {
            await this.activeBackend.seek(pt.position);
          }
        } catch {}
      }

      await this.activeBackend.play();

      // Record to play history
      if (this.appClient?.rpc) {
        this.appClient.rpc("MediaRpc.recordPlay", {
          mediaId: resolved.id,
          sourceUri: resolved.sourceUri,
          sourceKind: `${resolved.sourceType}_${resolved.kind}`,
          title: resolved.title,
          subtitle: resolved.artist || resolved.album || "",
          duration: resolved.duration
        }).catch(() => {});

        if (resolved.sourceType === "radio" && resolved.stationuuid) {
          this.appClient.rpc("MediaRpc.recordRadioClick", { stationuuid: resolved.stationuuid }).catch(() => {});
        }
      }
    } catch (err) {
      this.log.error("playTrack error:", err);
      this.state.setStatus("error", err.message);
    }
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

  async next() {
    const nextItem = this.queue.advance(this.state.repeatMode, this.state.shuffle);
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
    this._saveCurrentResumePoint(true);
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
      this._saveCurrentResumePoint();
    }, 10000);
  }

  _stopResumePointSaving() {
    if (this.resumeSaveTimer) {
      clearInterval(this.resumeSaveTimer);
      this.resumeSaveTimer = null;
    }
  }

  _saveCurrentResumePoint(completed = false) {
    const tr = this.state.currentTrack;
    if (!tr || tr.isLive || !this.appClient?.rpc) return;

    if (tr.kind === "video" || tr.duration > 300) {
      this.appClient.rpc("MediaRpc.saveResumePoint", {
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
