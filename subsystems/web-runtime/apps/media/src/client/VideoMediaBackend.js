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
    this._subtitleFiles = new Map(); // id -> { element: <track>, url }
    this._insideTracks = new Map(); // id -> TextTrack
    this._shownSubtitles = null;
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
    v.textTracks?.addEventListener?.("addtrack", ({ track }) => { if (![...this._subtitleFiles.values()].some(({ element }) => element.track === track)) this._extractTracks(); });
    // A moment after a <track> is added WebKit makes its own choice among the tracks; the person's stands.
    v.textTracks?.addEventListener?.("change", () => {
      const shown = this._track(this._shownSubtitles);
      const wrong = [...v.textTracks].some((track) => ["subtitles", "captions"].includes(track.kind) && (track.mode === "showing") !== (track === shown));
      if (wrong) this.showSubtitles(this._shownSubtitles);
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

  /** The subtitles inside the film. WebKit may find them after it began: "addtrack" asks again. */
  _extractTracks() {
    const files = new Set([...this._subtitleFiles.values()].map(({ element }) => element.track));
    const inside = [...(this.video.textTracks || [])].filter((track) => !files.has(track) && ["subtitles", "captions"].includes(track.kind));
    this._insideTracks = new Map(inside.map((track, index) => [`in-${index}`, track]));
    this.callbacks.onTracksDiscovered?.({ subtitleTracks: [...this._insideTracks].map(([id, track]) => ({ id, label: track.label || "", language: track.language || "", kind: track.kind })) });
    this.showSubtitles(this._shownSubtitles);
  }

  hasSubtitleFile(id) { return this._subtitleFiles.has(id); }

  /** `vtt`: WebVTT text. A <track> can be taken away again when the next film comes; addTextTrack could not. */
  addSubtitleFile({ id, label, language }, vtt) {
    const element = document.createElement("track");
    element.kind = "subtitles";
    element.label = label || "";
    if (language) element.srclang = language;
    const url = URL.createObjectURL(new Blob([vtt], { type: "text/vtt" }));
    element.src = url;
    this._subtitleFiles.set(id, { element, url });
    this.video.appendChild(element);
  }

  clearSubtitles() {
    for (const { element, url } of this._subtitleFiles.values()) { element.remove(); URL.revokeObjectURL(url); }
    this._subtitleFiles.clear();
    this._insideTracks.clear();
    this._shownSubtitles = null;
  }

  _track(id) { return this._subtitleFiles.get(id)?.element.track || this._insideTracks.get(id) || null; }

  /** Shows one track (its id) or none (null). */
  showSubtitles(id) {
    this._shownSubtitles = id;
    const shown = this._track(id);
    for (const track of this.video.textTracks || []) if (["subtitles", "captions"].includes(track.kind)) track.mode = track === shown ? "showing" : "disabled";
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

  // The computer's own volume and mute hold for a video too (AudioMediaBackend sets them). A second volume here would
  // lower it twice, and a second mute would stay when the sound comes back by a volume key.
  setVolume() {}

  setMuted() {}

  setPlaybackRate(rate) {
    this.video.playbackRate = rate;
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
    this.clearSubtitles();
    this.pause();
    this.detach();
    this.video.src = "";
    this.video.load();
  }
}
