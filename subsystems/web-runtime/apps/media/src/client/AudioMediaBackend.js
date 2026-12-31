import { Logger } from "@appmage/app-sdk";
export class AudioMediaBackend {
  get log() { return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger(this.constructor.name) : new Logger(this.constructor.name)); }
  constructor(callbacks = {}, appClient = null) {
    this.callbacks = callbacks;
    this.appClient = appClient;
    this.currentTrack = null;
    this._currentTime = 0;
    this._duration = 0;
    this._paused = true;
    this._volume = 1.0;
    this._muted = false;
    this._playbackRate = 1.0;
    this._loaded = false;

    this._initSocket();
  }

  _resolveStreamUrl(uri) {
    if (!uri) return "";
    return String(uri);
  }

  _initSocket() {
    if (this.appClient?.socket) {
      this._mediaListener = (data) => {
        if (!data) return;
        this._handleDaemonState({
          type: "state",
          status: data.status,
          track: data.track,
          position: data.position,
          duration: data.duration,
          volume: data.volume,
          playbackRate: data.playbackRate,
          error: data.error
        });
      };
      this.appClient.socket.on("media-state-changed", this._mediaListener);

      this._controlsListener = (data) => {
        if (!data) return;
        if (data.type === "volume" || (data.type === "categoryVolume" && data.category === "media")) {
          const val = typeof data.value === "number" ? data.value : (data.categoryVolumes?.media ?? data.volume);
          if (typeof val === "number") {
            this._volume = Math.max(0, Math.min(1, val / 100));
            this.callbacks.onSystemVolumeChange?.(this._volume, this._muted);
          }
        } else if (data.type === "mute") {
          this._muted = Boolean(data.value);
          this.callbacks.onSystemVolumeChange?.(this._volume, this._muted);
        }
      };
      this.appClient.socket.on("system-controls-changed", this._controlsListener);
    }

    // Query active state directly from AudioEngineRpc on boot
    this.appClient?.rpc?.("AudioEngineRpc.getPlaybackState")
      .then((data) => {
        if (data && data.track) {
          this._handleDaemonState({
            type: "state",
            status: data.status,
            track: data.track,
            position: data.position,
            duration: data.duration,
            volume: data.volume
          });
        }
      })
      .catch(() => {});

    // Query single source of truth for volume on boot
    this.appClient?.rpc?.("SystemRpc.getSystemControls")
      .then((controls) => {
        if (controls && typeof controls.volume === "number") {
          this._volume = Math.max(0, Math.min(1, controls.volume / 100));
          this._muted = Boolean(controls.isMuted);
          this.callbacks.onSystemVolumeChange?.(this._volume, this._muted);
        }
      })
      .catch(() => {});
  }


  _handleDaemonState(msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.type !== "state") return;

    const identity = track => track?.sourceUri || track?.stationuuid || track?.id || null;
    const trackIdentity = identity(msg.track);
    // The end of a track that was replaced meanwhile says nothing about the one that is loading.
    if (msg.status === "error" && msg.track && this._loadingTrack && trackIdentity !== identity(this._loadingTrack)) return;
    const trackChanged = trackIdentity !== this._lastTrackIdentity;
    this._lastTrackIdentity = trackIdentity;
    this.currentTrack = msg.track || this.currentTrack;
    this._currentTime = typeof msg.position === "number" ? msg.position : 0;
    this._duration = typeof msg.duration === "number" ? msg.duration : (this.currentTrack?.duration || 0);
    if (typeof msg.volume === "number") this._volume = msg.volume;
    if (typeof msg.muted === "boolean") this._muted = msg.muted;
    this._playbackRate = typeof msg.playbackRate === "number" ? msg.playbackRate : 1.0;
    this._paused = msg.status === "paused" || msg.status === "idle";

    this.callbacks.onTimeUpdate?.(this._currentTime, this._duration);

    const changed = this._lastStatus !== msg.status || trackChanged;
    this._lastStatus = msg.status;
    if (!changed) return;
    if (msg.status === "playing") {
      this.callbacks.onPlaying?.();
    } else if (msg.status === "paused") {
      this.callbacks.onPause?.();
    } else if (msg.status === "loading") {
      this.callbacks.onWaiting?.();
    } else if (msg.status === "ended") {
      this.callbacks.onEnded?.();
    } else if (msg.status === "error") {
      this.callbacks.onError?.(msg.error || "Playback error in media daemon");
    }
  }

  getAnalyser() {
    return null;
  }

  async load(src, track = null, queue = null, currentIndex = -1) {
    if (!this.appClient?.rpc) throw new Error("AudioEngine RPC unavailable");
    this.currentTrack = track || this.currentTrack;
    this._currentTime = 0;
    this._loaded = false;
    this._loadingTrack = this.currentTrack;

    // Directly call AudioEngineRpc
    if (this.appClient?.rpc) {
      try {
        const result = await this.appClient.rpc("AudioEngineRpc.playTrack", {
          track: this.currentTrack,
          streamUrl: this.currentTrack?.sourceType === "local" ? this.currentTrack.sourceUri : src
        });
        this._loaded = true;
        this._handleDaemonState({ type: "state", ...result });
      } catch (err) {
        this.log.warn("AudioEngineRpc.playTrack error:", err);
        throw err;
      }
    }

  }

  async play() {
    if (!this.appClient?.rpc) throw new Error("AudioEngine RPC unavailable");
    let result = { success: true };
    if (this.appClient?.rpc) {
      try {
        const res = await this.appClient.rpc("AudioEngineRpc.resumeTrack");
        if (!res?.success && this.currentTrack) {
          const streamUrl = this.currentTrack.streamUrl || this.currentTrack.sourceUri || this.currentTrack.uri || "";
          result = await this.appClient.rpc("AudioEngineRpc.playTrack", {
            track: this.currentTrack,
            streamUrl
          });
          this._loaded = true;
        } else if (res) {
          result = res;
        }
      } catch (err) {
        this.log.warn("AudioEngineRpc.resumeTrack error:", err);
        throw err;
      }
    }
    return result;
  }

  async pause() {
    if (this.appClient?.rpc) {
      try {
        const result = await this.appClient.rpc("AudioEngineRpc.pauseTrack");
        this._handleDaemonState({ type: "state", ...result });
        return result;
      } catch (err) {
        this.log.warn("AudioEngineRpc.pauseTrack error:", err);
        throw err;
      }
    }
  }

  async seek(time) {
    const result = await this.appClient.rpc("AudioEngineRpc.seekTrack", { position: time });
    this._handleDaemonState({ type: "state", ...result });
    return result;
  }

  setVolume(vol) {
    this._volume = Math.max(0, Math.min(1, vol));
    if (this.appClient?.rpc) {
      this.appClient.rpc("SystemRpc.setSystemControl", {
        type: "volume",
        value: Math.round(this._volume * 100)
      }).catch(() => {});
    }
  }

  setMuted(muted) {
    this._muted = Boolean(muted);
    if (this.appClient?.rpc) {
      this.appClient.rpc("SystemRpc.setSystemControl", {
        type: "mute",
        value: this._muted
      }).catch(() => {});
    }
  }

  async setPlaybackRate(rate) {
    if (rate === this._playbackRate) return;
    const result = await this.appClient.rpc("AudioEngineRpc.setPlaybackRate", { rate });
    this._handleDaemonState({ type: "state", ...result });
    return result;
  }

  get currentTime() {
    return this._currentTime;
  }

  get duration() {
    return this._duration;
  }

  /** The decoder-acknowledged rate, not the requested one. */
  get playbackRate() {
    return this._playbackRate;
  }

  get paused() {
    return this._paused;
  }

  destroy() {
    this.appClient?.socket?.off("media-state-changed", this._mediaListener);
    this.appClient?.socket?.off("system-controls-changed", this._controlsListener);
  }
}
