export class VideoMediaBackend {
  constructor(callbacks = {}) {
    this.callbacks = callbacks;
    this.video = document.createElement("video");
    this.video.className = "appmage-media-video-element";
    this.video.playsInline = true;
    this.video.preload = "auto";
    this.video.style.width = "100%";
    this.video.style.height = "100%";
    this.video.style.objectFit = "contain";
    this.video.style.backgroundColor = "#000000";
    this._bindEvents();
  }

  _bindEvents() {
    const v = this.video;

    v.addEventListener("loadstart", () => this.callbacks.onLoadStart?.());
    v.addEventListener("canplay", () => this.callbacks.onCanPlay?.(v.duration));
    v.addEventListener("playing", () => this.callbacks.onPlaying?.());
    v.addEventListener("pause", () => this.callbacks.onPause?.());
    v.addEventListener("waiting", () => this.callbacks.onWaiting?.());
    v.addEventListener("timeupdate", () => this.callbacks.onTimeUpdate?.(v.currentTime, v.duration));
    v.addEventListener("progress", () => {
      if (v.buffered.length > 0 && v.duration > 0) {
        const bufferedEnd = v.buffered.end(v.buffered.length - 1);
        this.callbacks.onProgress?.(bufferedEnd / v.duration);
      }
    });
    v.addEventListener("ended", () => this.callbacks.onEnded?.());
    v.addEventListener("loadedmetadata", () => {
      this.callbacks.onLoadedMetadata?.({
        width: v.videoWidth,
        height: v.videoHeight,
        duration: v.duration
      });
      this._extractTracks();
    });
    v.addEventListener("error", () => {
      const err = v.error;
      let msg = "Video playback error occurred";
      if (err) {
        if (err.code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED) msg = "Format or codec not supported";
        else if (err.code === MediaError.MEDIA_ERR_NETWORK) msg = "Network error while streaming video";
        else if (err.code === MediaError.MEDIA_ERR_DECODE) msg = "Video decoding error";
      }
      this.callbacks.onError?.(msg, err);
    });
  }

  _extractTracks() {
    const subtitleTracks = [];
    if (this.video.textTracks) {
      for (let i = 0; i < this.video.textTracks.length; i++) {
        const tt = this.video.textTracks[i];
        subtitleTracks.push({
          id: String(i),
          label: tt.label || tt.language || `Subtitle ${i + 1}`,
          language: tt.language,
          kind: tt.kind
        });
      }
    }
    this.callbacks.onTracksDiscovered?.({ subtitleTracks });
  }

  attach(container) {
    if (!container) return;
    if (this.video.parentElement !== container) {
      container.innerHTML = "";
      container.appendChild(this.video);
    }
  }

  detach() {
    if (this.video.parentElement) {
      this.video.parentElement.removeChild(this.video);
    }
  }

  load(src) {
    this.video.src = src;
    this.video.load();
  }

  async play() {
    try {
      await this.video.play();
    } catch (err) {
      if (err.name !== "AbortError") {
        this.callbacks.onError?.(err.message, err);
        throw err;
      }
    }
  }

  pause() {
    this.video.pause();
  }

  seek(time) {
    if (!isNaN(time) && isFinite(time)) {
      this.video.currentTime = Math.max(0, time);
    }
  }

  setVolume(vol) {
    this.video.volume = Math.max(0, Math.min(1, vol));
  }

  setMuted(muted) {
    this.video.muted = Boolean(muted);
  }

  setPlaybackRate(rate) {
    this.video.playbackRate = rate;
  }

  setSubtitleTrack(trackIndex) {
    if (!this.video.textTracks) return;
    for (let i = 0; i < this.video.textTracks.length; i++) {
      this.video.textTracks[i].mode = (i === trackIndex) ? "showing" : "disabled";
    }
  }

  get currentTime() {
    return this.video.currentTime || 0;
  }

  get duration() {
    return this.video.duration || 0;
  }

  get playbackRate() {
    return this.video?.playbackRate ?? 1;
  }

  get paused() {
    return this.video.paused;
  }

  destroy() {
    this.pause();
    this.detach();
    this.video.src = "";
    this.video.load();
  }
}
