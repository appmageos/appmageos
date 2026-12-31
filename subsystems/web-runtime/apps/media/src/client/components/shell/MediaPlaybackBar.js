import { escapeMediaText as esc, mediaImageHtml, nameMark } from "../../MediaSearch.js";

export class MediaPlaybackBar {
  t(key, values) { return (typeof window !== "undefined" && window.translationManager?.t) ? window.translationManager.t(key, values) : key; }
  // "Unknown Artist" is also a stored/compared sentinel: translate it only here, at display time.
  _displayArtist(artist) { return artist === "Unknown Artist" ? this.t("Unknown Artist") : artist; }
  _visualizerTitle() {
    const mode = { oscilloscope: this.t("Oscilloscope"), spectrum: this.t("Spectrum"), off: this.t("Off") }[this.visualizerMode] || this.visualizerMode;
    return this.t("Audio visualizer ({mode}). Click to cycle: Oscilloscope, Spectrum, Off", { mode });
  }
  _navTitle(disabled, key) { return disabled ? this.t("Not Available for Live Radio") : this.t(key); }
  constructor({ playbackState, playbackController, workspaceController, workspaceState, commands, onCommandError }) {
    this.playbackState = playbackState;
    this.playback = playbackController;
    this.workspace = workspaceController;
    this.workspaceState = workspaceState;
    this.commands = commands;
    this.onCommandError = onCommandError;

    this.element = document.createElement("div");
    this.element.className = "media-playback-bar";
    this.isDraggingSeek = false;
    this.visualizerMode = this._loadVisualizerMode();
    this.animFrameId = null;
    this.lastFrameTime = 0;
    // Titles built from values (speed, visualizer mode) are not data-i18n keys; refresh them on a language change.
    this._onLanguageChanged = () => this.update();
    if (typeof window !== "undefined") window.addEventListener?.("languageChanged", this._onLanguageChanged);

    this._render();
    this._bind();
    this._subscribeTimeUpdates();
    this._syncVisualizer();
    this._onResize = () => this._syncVisualizer();
    if (typeof window !== "undefined") window.addEventListener?.("resize", this._onResize);
  }

  _loadVisualizerMode() {
    try {
      const mode = localStorage.getItem("appmage.media.visualizerMode");
      return mode && ["oscilloscope", "spectrum", "off"].includes(mode) ? mode : "oscilloscope";
    } catch {
      return "oscilloscope";
    }
  }

  _setVisualizerMode(mode) {
    this.visualizerMode = mode;
    try {
      localStorage.setItem("appmage.media.visualizerMode", mode);
    } catch {}
    this.update();
  }

  _formatTime(seconds) {
    if (!seconds || isNaN(seconds) || !isFinite(seconds)) return "0:00";
    const s = Math.floor(seconds);
    const mins = Math.floor(s / 60);
    const secs = s % 60;
    if (mins >= 60) {
      const hrs = Math.floor(mins / 60);
      const remMins = mins % 60;
      return `${hrs}:${remMins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}`;
    }
    return `${mins}:${secs.toString().padStart(2, "0")}`;
  }

  _render() {
    const track = this.playbackState.currentTrack;
    const isPlaying = this.playbackState.status === "playing" || this.playbackState.status === "loading";
    const isLive = track?.isLive;

    const playIcon = isPlaying ? "bi-pause-fill" : "bi-play-fill";
    const repeatIcon = this.playbackState.repeatMode === "one" ? "bi-repeat-1" : "bi-repeat";
    const repeatActive = this.playbackState.repeatMode !== "off" ? "active" : "";
    const shuffleActive = this.playbackState.shuffle ? "active" : "";

    let volIcon = "bi-volume-up-fill";
    if (this.playbackState.muted || this.playbackState.volume === 0) volIcon = "bi-volume-mute-fill";
    else if (this.playbackState.volume < 0.5) volIcon = "bi-volume-down-fill";

    const title = track?.title || this.t("No Media Playing");
    const artist = this._displayArtist(track?.artist || (track ? this.t("AppMageOS Media") : this.t("Select a song, video, or radio station")));
    const art = mediaImageHtml(track?.artworkUri, { className: "media-bar-art", alt: this.t("Cover") }) || `<div class="media-bar-art media-bar-art-placeholder"><i class="bi ${track?.kind === "video" ? "bi-film" : (track?.isLive ? "bi-broadcast" : "bi-music-note-beamed")}"></i></div>`;

    const { disablePrevious, disableNext } = this._navDisabled(isLive);

    this.element.innerHTML = `
      <div class="media-bar-info">
        <div class="media-bar-art-wrapper">${art}</div>
        <div class="media-bar-meta">
          <div class="media-bar-title media-truncate" title="${esc(title)}" ${track?.title ? "data-i18n-skip" : ""}>${esc(title)}</div>
          <div ${nameMark(track?.artist)} class="media-bar-artist media-truncate" title="${esc(artist)}">${esc(artist)}</div>
        </div>
        <div class="media-oscilloscope-container" title="${esc(this._visualizerTitle())}" style="cursor: pointer;">
          <canvas class="media-oscilloscope-canvas" width="110" height="34"></canvas>
        </div>
      </div>

      <div class="media-bar-center">
        <div class="media-bar-controls">
          <button type="button" class="media-btn-icon media-btn-shuffle ${shuffleActive}" title="Shuffle" data-i18n-title="Shuffle">
            <i class="bi bi-shuffle"></i>
          </button>
          <button type="button" class="media-btn-icon media-btn-prev ${disablePrevious ? 'disabled' : ''}" ${disablePrevious ? 'disabled style="opacity: 0.4; pointer-events: none;"' : ''} title="${this._navTitle(disablePrevious, "Previous (P)")}">
            <i class="bi bi-skip-start-fill"></i>
          </button>
          <button type="button" class="media-btn-icon media-btn-play-pause" title="Play / Pause (Space)" data-i18n-title="Play / Pause (Space)">
            <i class="bi ${playIcon}"></i>
          </button>
          <button type="button" class="media-btn-icon media-btn-next ${disableNext ? 'disabled' : ''}" ${disableNext ? 'disabled style="opacity: 0.4; pointer-events: none;"' : ''} title="${this._navTitle(disableNext, "Next (N)")}">
            <i class="bi bi-skip-end-fill"></i>
          </button>
          <button type="button" class="media-btn-icon media-btn-repeat ${repeatActive}" title="Repeat (Off / All / One)" data-i18n-title="Repeat (Off / All / One)">
            <i class="bi ${repeatIcon}"></i>
          </button>
        </div>

        <div class="media-bar-scrub">
          <span class="media-time-label media-time-current">0:00</span>
          <div class="media-seek-container">
            <div class="media-seek-track">
              <div class="media-seek-buffer" style="width: 0%"></div>
              <div class="media-seek-progress" style="width: 0%"></div>
            </div>
            <input type="range" class="media-seek-slider" aria-label="${this.t("Playback position")}" min="0" max="${esc(this.playbackState.duration || 100)}" step="0.1" value="0" ${isLive ? "disabled" : ""}>
          </div>
          <span class="media-time-label media-time-total">${isLive ? esc(this.t("LIVE")) : this._formatTime(this.playbackState.duration)}</span>
        </div>
      </div>

      <div class="media-bar-right">
        <button type="button" class="media-btn-icon media-btn-rate" title="${esc(this.t("Playback speed: {rate}x", { rate: this.playbackState.playbackRate }))}">
          <span class="media-rate-label">${esc(this.playbackState.playbackRate)}x</span>
        </button>
        <button type="button" class="media-btn-icon media-btn-queue ${this.workspaceState.activeTab === "queue" ? "active" : ""}" title="Play Queue" data-i18n-title="Play Queue">
          <i class="bi bi-music-note-list"></i>
        </button>
        <div class="media-volume-wrapper">
          <button type="button" class="media-btn-icon media-btn-volume" title="Mute / Unmute (M)" data-i18n-title="Mute / Unmute (M)">
            <i class="bi ${volIcon}"></i>
          </button>
          <input type="range" class="media-volume-slider" aria-label="${this.t("Volume")}" min="0" max="1" step="0.01" value="${esc(this.playbackState.muted ? 0 : this.playbackState.volume)}">
        </div>
        <div class="media-video-extra-buttons" style="display: ${track?.kind === "video" ? "flex" : "none"}; gap: 6px;">
          <button type="button" class="media-btn-icon media-btn-pip" title="Picture in Picture" data-i18n-title="Picture in Picture">
            <i class="bi bi-pip"></i>
          </button>
          <button type="button" class="media-btn-icon media-btn-fullscreen" title="Fullscreen (F)" data-i18n-title="Fullscreen (F)">
            <i class="bi bi-arrows-fullscreen"></i>
          </button>
        </div>
      </div>
    `;
  }

  _bind() {
    const bindings = {
      ".media-btn-play-pause": "playback.toggle", ".media-btn-prev": "playback.previous",
      ".media-btn-next": "playback.next", ".media-btn-shuffle": "playback.shuffle.toggle",
      ".media-btn-repeat": "playback.repeat.cycle", ".media-btn-volume": "playback.muted.toggle"
    };
    for (const [selector, command] of Object.entries(bindings)) this.element.querySelector(selector)?.setAttribute("data-command", command);
    this._unbindCommands = this.commands.bind(this.element, { onError: this.onCommandError });
    this.element.addEventListener("click", (e) => {
      const vizBtn = e.target.closest(".media-btn-visualizer, .media-oscilloscope-container");
      if (vizBtn) {
        const modes = ["oscilloscope", "spectrum", "off"];
        const nextIdx = (modes.indexOf(this.visualizerMode) + 1) % modes.length;
        this.dispatch("workspace.visualizer.set", modes[nextIdx]);
      }

      const queueBtn = e.target.closest(".media-btn-queue");
      if (queueBtn) {
        if (this.workspaceState.activeTab === "queue") {
          this.dispatch("workspace.view.select", "home");
        } else {
          this.dispatch("workspace.view.select", "queue");
        }
      }

      const rateBtn = e.target.closest(".media-btn-rate");
      if (rateBtn) {
        const rates = [0.5, 0.75, 1.0, 1.25, 1.5, 2.0];
        const nextIdx = (rates.indexOf(this.playbackState.playbackRate) + 1) % rates.length;
        this.dispatch("playback.rate.set", rates[nextIdx]);
      }

      const pipBtn = e.target.closest(".media-btn-pip");
      if (pipBtn) this.dispatch("playback.pip.toggle");

      const fullBtn = e.target.closest(".media-btn-fullscreen");
      if (fullBtn) this.dispatch("workspace.fullscreen.set", !this.workspaceState.isVideoFullscreen);
    });

    const scrub = this.element.querySelector(".media-seek-slider");
    if (scrub) {
      scrub.addEventListener("input", (e) => {
        this.isDraggingSeek = true;
        const val = parseFloat(e.target.value);
        const curEl = this.element.querySelector(".media-time-current");
        const progEl = this.element.querySelector(".media-seek-progress");
        if (curEl) curEl.textContent = this._formatTime(val);
        if (progEl && this.playbackState.duration > 0) {
          progEl.style.width = `${(val / this.playbackState.duration) * 100}%`;
        }
      });

      scrub.addEventListener("change", (e) => {
        const val = parseFloat(e.target.value);
        this.dispatch("playback.seek", val);
        this.isDraggingSeek = false;
      });
    }

    const volSlider = this.element.querySelector(".media-volume-slider");
    if (volSlider) {
      volSlider.addEventListener("input", (e) => {
        this.dispatch("playback.volume.set", parseFloat(e.target.value));
      });
    }
  }

  dispatch(id, input) { this.commands.execute(id, input).catch(this.onCommandError); }

  /** It moves only while something plays and it can be seen; otherwise one still picture is drawn. */
  _visualizerMoves() {
    return this.visualizerMode !== "off" && this.playbackState.status === "playing"
      && Boolean(this.element.querySelector(".media-oscilloscope-canvas")?.offsetParent);
  }

  _syncVisualizer() {
    if (this._visualizerMoves()) {
      if (!this.animFrameId) this.animFrameId = requestAnimationFrame(now => this._visualizerFrame(now));
      return;
    }
    if (this.animFrameId) cancelAnimationFrame(this.animFrameId);
    this.animFrameId = null;
    this._drawVisualizer(0);
  }

  _visualizerFrame(now) {
    this.animFrameId = requestAnimationFrame(next => this._visualizerFrame(next));
    // About 30 pictures a second are enough.
    if (now - this.lastFrameTime < 30) return;
    this.lastFrameTime = now;
    this._drawVisualizer(now);
  }

  _drawVisualizer(now) {
    const bufferLength = 64;
    const dataArray = new Uint8Array(bufferLength);
    const canvas = this.element.querySelector(".media-oscilloscope-canvas");
    if (!canvas) return;

    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const width = canvas.width;
    const height = canvas.height;
    ctx.clearRect(0, 0, width, height);

    if (this.visualizerMode === "off") {
      ctx.strokeStyle = "rgba(255, 255, 255, 0.15)";
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(0, height / 2);
      ctx.lineTo(width, height / 2);
      ctx.stroke();
      ctx.setLineDash([]);
      return;
    }

    // The sound itself, where it can be measured. Otherwise a light only shows that something plays: never an invented wave.
    const analyser = this.playback.getAnalyser();
    const wave = this.visualizerMode === "oscilloscope";
    const isPlaying = this.playbackState.status === "playing";
    let measured = false;
    dataArray.fill(wave ? 128 : 0);
    if (analyser && isPlaying) {
      if (wave) analyser.getByteTimeDomainData(dataArray);
      else analyser.getByteFrequencyData(dataArray);
      measured = dataArray.some((value) => (wave ? Math.abs(value - 128) > 2 : value > 5));
    }
    if (isPlaying && !measured) { this._drawPlaying(ctx, width, height, now); return; }

    if (this.visualizerMode === "oscilloscope") {
      ctx.lineWidth = 1.75;
      const grad = ctx.createLinearGradient(0, 0, width, 0);
      grad.addColorStop(0, "#6366f1");
      grad.addColorStop(0.5, "#a855f7");
      grad.addColorStop(1, "#ec4899");
      ctx.strokeStyle = grad;

      ctx.beginPath();
      const sliceWidth = width / bufferLength;
      let x = 0;

      for (let i = 0; i < bufferLength; i++) {
        const v = dataArray[i] / 128.0;
        const y = (v * height) / 2;

        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);

        x += sliceWidth;
      }
      ctx.stroke();
    } else if (this.visualizerMode === "spectrum") {
      const barCount = 16;
      const barWidth = (width / barCount) - 1.5;
      let x = 0;

      for (let i = 0; i < barCount; i++) {
        const barHeight = Math.max(2, (dataArray[i * 2] / 255) * height);
        const grad = ctx.createLinearGradient(0, height, 0, height - barHeight);
        grad.addColorStop(0, "#6366f1");
        grad.addColorStop(1, "#06b6d4");

        ctx.fillStyle = grad;
        ctx.fillRect(x, height - barHeight, barWidth, barHeight);
        x += barWidth + 1.5;
      }
    }
  }

  /** A light that goes along a quiet line, the same for every sound, in the colour the theme gives the canvas. */
  _drawPlaying(ctx, width, height, now) {
    const at = ((now / 2400) % 1) * width;
    ctx.lineWidth = 1.75;
    ctx.strokeStyle = "currentColor";
    for (const [from, to, alpha] of [[0, width, 0.25], [Math.max(0, at - width / 8), Math.min(width, at + width / 8), 1]]) {
      ctx.globalAlpha = alpha;
      ctx.beginPath();
      ctx.moveTo(from, height / 2);
      ctx.lineTo(to, height / 2);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }

  /** A station has no title before or after it, but the queue may have one that waits. */
  _navDisabled(isLive) {
    const queue = this.playback?.queue;
    const { repeatMode, shuffle } = this.playbackState;
    return { disablePrevious: Boolean(isLive && !(queue?.items.length > 1)), disableNext: Boolean(isLive && !queue?.hasNext?.(repeatMode, shuffle)) };
  }

  _subscribeTimeUpdates() {
    this._unsubscribeTime = this.playbackState.subscribeTime((pos, dur, buf) => {
      if (this.isDraggingSeek) return;

      const curEl = this.element.querySelector(".media-time-current");
      const progEl = this.element.querySelector(".media-seek-progress");
      const bufEl = this.element.querySelector(".media-seek-buffer");
      const slider = this.element.querySelector(".media-seek-slider");

      if (curEl) curEl.textContent = this._formatTime(pos);
      if (dur > 0) {
        const pct = Math.min(100, (pos / dur) * 100);
        if (progEl) progEl.style.width = `${pct}%`;
        if (slider) {
          slider.max = dur;
          slider.value = pos;
        }
      }
      if (bufEl && buf !== undefined) {
        bufEl.style.width = `${buf * 100}%`;
      }
    });
  }

  update() {
    this._syncVisualizer();
    const track = this.playbackState.currentTrack;
    const isPlaying = this.playbackState.status === "playing" || this.playbackState.status === "loading";
    const isLive = track?.isLive;

    // Fast selective DOM update without destroying canvas or recreating listeners
    const titleEl = this.element.querySelector(".media-bar-title");
    const artistEl = this.element.querySelector(".media-bar-artist");
    const artWrapper = this.element.querySelector(".media-bar-art-wrapper");
    const playPauseIcon = this.element.querySelector(".media-btn-play-pause i");
    const repeatBtn = this.element.querySelector(".media-btn-repeat");
    const repeatIcon = this.element.querySelector(".media-btn-repeat i");
    const shuffleBtn = this.element.querySelector(".media-btn-shuffle");
    const rateLabel = this.element.querySelector(".media-rate-label");
    const totalTimeEl = this.element.querySelector(".media-time-total");
    const volIcon = this.element.querySelector(".media-btn-volume i");
    const volSlider = this.element.querySelector(".media-volume-slider");
    const extraVidBtns = this.element.querySelector(".media-video-extra-buttons");
    const vizBtn = this.element.querySelector(".media-btn-visualizer");
    const vizIcon = this.element.querySelector(".media-btn-visualizer i");

    if (titleEl) {
      const title = track?.title || this.t("No Media Playing");
      titleEl.textContent = title; titleEl.toggleAttribute("data-i18n-skip", Boolean(track?.title));
      titleEl.title = title;
    }

    if (artistEl) {
      const artist = this._displayArtist(track?.artist || (track ? this.t("AppMageOS Media") : this.t("Select a song, video, or radio station")));
      artistEl.textContent = artist; artistEl.toggleAttribute("data-i18n-skip", Boolean(nameMark(track?.artist)));
      artistEl.title = artist;
    }

    if (artWrapper) {
      const art = mediaImageHtml(track?.artworkUri, { className: "media-bar-art", alt: this.t("Cover") }) || `<div class="media-bar-art media-bar-art-placeholder"><i class="bi ${track?.kind === "video" ? "bi-film" : (track?.isLive ? "bi-broadcast" : "bi-music-note-beamed")}"></i></div>`;
      artWrapper.innerHTML = art;
    }

    if (playPauseIcon) {
      playPauseIcon.className = `bi ${isPlaying ? "bi-pause-fill" : "bi-play-fill"}`;
    }

    const prevBtn = this.element.querySelector(".media-btn-prev");
    const nextBtn = this.element.querySelector(".media-btn-next");
    const { disablePrevious, disableNext } = this._navDisabled(isLive);
    if (prevBtn) {
      prevBtn.disabled = disablePrevious;
      prevBtn.style.opacity = disablePrevious ? "0.4" : "1";
      prevBtn.style.pointerEvents = disablePrevious ? "none" : "auto";
      prevBtn.title = this._navTitle(disablePrevious, "Previous (P)");
    }
    if (nextBtn) {
      nextBtn.disabled = disableNext;
      nextBtn.style.opacity = disableNext ? "0.4" : "1";
      nextBtn.style.pointerEvents = disableNext ? "none" : "auto";
      nextBtn.title = this._navTitle(disableNext, "Next (N)");
    }

    if (repeatBtn && repeatIcon) {
      repeatBtn.className = `media-btn-icon media-btn-repeat ${this.playbackState.repeatMode !== "off" ? "active" : ""}`;
      repeatIcon.className = `bi ${this.playbackState.repeatMode === "one" ? "bi-repeat-1" : "bi-repeat"}`;
    }

    if (shuffleBtn) {
      shuffleBtn.className = `media-btn-icon media-btn-shuffle ${this.playbackState.shuffle ? "active" : ""}`;
    }

    if (rateLabel) {
      rateLabel.textContent = `${this.playbackState.playbackRate}x`;
      const rateBtn = rateLabel.closest(".media-btn-rate");
      if (rateBtn) rateBtn.title = this.t("Playback speed: {rate}x", { rate: this.playbackState.playbackRate });
    }
    const vizContainer = this.element.querySelector(".media-oscilloscope-container");
    if (vizContainer) vizContainer.title = this._visualizerTitle();

    if (totalTimeEl) {
      totalTimeEl.textContent = isLive ? this.t("LIVE") : this._formatTime(this.playbackState.duration);
    }

    if (volIcon) {
      let iconClass = "bi-volume-up-fill";
      if (this.playbackState.muted || this.playbackState.volume === 0) iconClass = "bi-volume-mute-fill";
      else if (this.playbackState.volume < 0.5) iconClass = "bi-volume-down-fill";
      volIcon.className = `bi ${iconClass}`;
    }

    if (volSlider) {
      volSlider.value = this.playbackState.muted ? 0 : this.playbackState.volume;
    }

    if (extraVidBtns) {
      extraVidBtns.style.display = track?.kind === "video" ? "flex" : "none";
    }
  }

  destroy() {
    if (typeof window !== "undefined") window.removeEventListener?.("languageChanged", this._onLanguageChanged);
    if (typeof window !== "undefined") window.removeEventListener?.("resize", this._onResize);
    this._unsubscribeTime?.();
    this._unbindCommands?.();
    if (this.animFrameId) {
      cancelAnimationFrame(this.animFrameId);
      this.animFrameId = null;
    }
  }
}
