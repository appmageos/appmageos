import { Logger } from "@appmage/app-sdk";
import { SubtitleMenu } from "./SubtitleMenu.js";
import { MediaContextMenu } from "../shell/MediaContextMenu.js";
import { MediaVideoControlsAutoHide } from "../../MediaVideoControlsAutoHide.js";
import { MediaIncrementalList } from "../shell/MediaIncrementalList.js";
import { escapeMediaText as esc, mediaImageHtml, readAllMedia, readMediaRpc } from "../../MediaSearch.js";

export class VideoLibraryView {
  t(key, values) { return (typeof window !== "undefined" && window.translationManager?.t) ? window.translationManager.t(key, values) : key; }
  get subtitles() { return (this._subtitles ||= new SubtitleMenu({ playback: this.playback, chooseFile: () => this.workspace?.chooseSubtitles?.() })); }
  /** The videos are drawn a part at a time. */
  get list() { return (this._list ||= new MediaIncrementalList({ t: (key, values) => this.t(key, values) })); }
  get log() { return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger(this.constructor.name) : new Logger(this.constructor.name)); }
  constructor({ workspaceState, workspaceController, playbackController, queueController, appClient }) {
    this.state = workspaceState;
    this.workspace = workspaceController;
    this.playback = playbackController;
    this.queue = queueController;
    this.appClient = appClient;

    this.element = document.createElement("div");
    this.element.className = "media-view media-video-view";
    this.videos = [];
    this.isLoading = false;

    this._render();
    this._bindPlayer();
    this.ready = this._fetchVideos();
    this._subscribePlayback();
    this._subscribeTimeUpdates();
  }

  _formatTime(seconds) {
    if (!seconds || isNaN(seconds)) return "0:00";
    const s = Math.floor(seconds);
    const mins = Math.floor(s / 60);
    const secs = s % 60;
    return `${mins}:${secs.toString().padStart(2, "0")}`;
  }

  destroy() {
    this._destroyed = true;
    this._list?.detach();
    this._unsubscribePlayback?.(); this._unsubscribeTime?.();
    clearTimeout(this._clickTimer);
    this.controlsAutoHide?.destroy();
    this._subtitles?.destroy();
    if (this._onDocumentKey) globalThis.document?.removeEventListener?.("keydown", this._onDocumentKey);
  }

  /** `rest`: Try again after a later page failed; it goes on with that page. */
  async _fetchVideos(rest = null) {
    const request = this._request = (this._request || 0) + 1;
    this.loadError = null;
    this._rest = null;
    if (!rest) {
      this.isLoading = true;
      this.list.reset();
    }
    try {
      let first = !rest;
      await readAllMedia((name, input) => readMediaRpc(this, request, name, input), "MediaRpc.getVideos", { search: this.state.searchQuery || undefined }, (all, done) => {
        this.videos = all;
        if (first && !done) this._show(); // the rest follows while the person already sees the first part
        else if (!first) this._updateCounts();
        first = false;
      }, rest);
      this.list.failed = false;
    } catch (err) {
      if (err.code === "STALE_VIEW") return;
      this.loadError = err.message;
      this._rest = err.rest || null;
      if (this._rest) this.videos = this._rest.all;
      this.list.failed = true;
      this.log.warn("Fetch videos error:", err);
    } finally {
      if (this._destroyed || request !== this._request) return;
      // Everything arrived in one part, or the list was drawn already and must keep its scroll place.
      if (this.isLoading) this._show();
      else this._updateCounts();
    }
  }

  _show() {
    this.isLoading = false;
    this._render();
    this._bind();
  }

  _countText() { return this.t("{count} videos", { count: this.videos.length }); }

  _updateCounts() {
    const count = this.element?.querySelector?.(".media-meta-count");
    if (count) count.textContent = this._countText();
    this._list?.update(this.element);
  }

  _subscribePlayback() {
    this._unsubscribePlayback = this.playback.state.subscribeState(() => this._syncPlayer());
  }

  /** Shows the player for a video track (the catalog otherwise) and keeps its controls current. */
  _syncPlayer() {
    const state = this.playback.state;
    const isVideo = state.currentTrack?.kind === "video";
    const isPlaying = state.status === "playing" || state.status === "loading";
    const titleEl = this.element.querySelector(".media-video-title");
    const playIcon = this.element.querySelector(".media-btn-v-play i");
    const host = this.element.querySelector(".media-video-player-container");

    if (titleEl && state.currentTrack) { titleEl.textContent = state.currentTrack.title || ""; titleEl.dataset.i18nSkip = ""; }
    if (playIcon) playIcon.className = `bi ${isPlaying ? "bi-pause-fill" : "bi-play-fill"}`;
    this._syncVolume();
    this._subtitles?.update();

    const trackKey = state.currentTrack ? `${state.currentTrack.id ?? ""}|${state.currentTrack.sourceUri || ""}` : "";
    if (trackKey !== this._trackKey) { this._trackKey = trackKey; this._playerClosed = false; }
    if (isVideo && host && !this._playerClosed) {
      this._setPlayerShown(true);
      this.playback.attachVideoContainer(host);
    } else if (!isVideo) {
      this._playerClosed = false;
      this._setPlayerShown(false);
    }
    this.controlsAutoHide?.update();
  }

  /** The player or the catalog; tells the workspace (it hides the footer bar: one set of controls). */
  _setPlayerShown(shown) {
    this.element.querySelector(".media-video-player-wrapper")?.classList.toggle("active", shown);
    this.element.querySelector(".media-video-catalog")?.classList.toggle("hidden", shown);
    if (this.element.classList.contains("media-video-active") === shown) return;
    this.element.classList.toggle("media-video-active", shown);
    if (typeof CustomEvent === "function") this.element.dispatchEvent?.(new CustomEvent("media-video-shown-change", { bubbles: true, detail: { shown } }));
  }

  isPlayerShown() {
    return this.element.classList.contains("media-video-active");
  }

  _syncVolume() {
    const { volume, muted } = this.playback.state;
    const slider = this.element.querySelector(".media-video-volume-slider");
    if (slider && document.activeElement !== slider) slider.value = muted ? 0 : volume;
    const icon = this.element.querySelector(".media-btn-v-mute i");
    if (icon) icon.className = `bi ${muted || volume === 0 ? "bi-volume-mute-fill" : (volume < 0.5 ? "bi-volume-down-fill" : "bi-volume-up-fill")}`;
  }

  _subscribeTimeUpdates() {
    this._unsubscribeTime = this.playback.state.subscribeTime((pos, dur) => {
      const slider = this.element.querySelector(".media-video-seek-slider");
      if (slider && dur > 0) {
        slider.max = dur;
        slider.value = pos;
      }
      const time = this.element.querySelector(".media-video-time");
      if (time) time.textContent = dur > 0 ? `${this._formatTime(pos)} / ${this._formatTime(dur)}` : this._formatTime(pos);
    });
  }

  _playerHtml() {
    const track = this.playback.state.currentTrack;
    const isVideoPlaying = track?.kind === "video";
    const { muted, volume } = this.playback.state;
    return `
      <div class="media-video-player-wrapper ${isVideoPlaying ? "active" : ""}" role="region" aria-label="${esc(this.t("Video Library"))}">
        <div class="media-video-player-container"></div>
        <div class="media-video-overlay visible">
          <div class="media-video-overlay-top">
            <div class="media-video-title media-truncate" data-i18n-skip>${esc(track?.title || "")}</div>
            <div class="media-video-top-actions">
              <button type="button" class="media-btn-icon media-btn-video-close" title="${esc(this.t("Close Video View"))}" data-i18n-title="Close Video View" aria-label="${esc(this.t("Close Video View"))}">
                <i class="bi bi-x-lg"></i>
              </button>
            </div>
          </div>
          <div class="media-video-overlay-bottom">
            <div class="media-video-scrub">
              <input type="range" class="media-video-seek-slider" aria-label="${esc(this.t("Playback position"))}" min="0" max="${esc(this.playback.state.duration || 100)}" step="0.1" value="${esc(this.playback.state.position || 0)}">
            </div>
            <div class="media-video-controls-row">
              <button type="button" class="media-btn-icon media-btn-v-play" title="${esc(this.t("Play / Pause"))}" data-i18n-title="Play / Pause" aria-label="${esc(this.t("Play / Pause"))}">
                <i class="bi ${this.playback.state.status === "playing" ? "bi-pause-fill" : "bi-play-fill"}"></i>
              </button>
              <button type="button" class="media-btn-icon media-btn-v-rewind" title="${esc(this.t("Rewind 10s"))}" data-i18n-title="Rewind 10s" aria-label="${esc(this.t("Rewind 10s"))}">
                <i class="bi bi-arrow-counterclockwise"></i>
              </button>
              <button type="button" class="media-btn-icon media-btn-v-forward" title="${esc(this.t("Forward 10s"))}" data-i18n-title="Forward 10s" aria-label="${esc(this.t("Forward 10s"))}">
                <i class="bi bi-arrow-clockwise"></i>
              </button>
              <button type="button" class="media-btn-icon media-btn-v-mute" title="${esc(this.t("Mute / Unmute"))}" data-i18n-title="Mute / Unmute" aria-label="${esc(this.t("Mute / Unmute"))}">
                <i class="bi ${muted || volume === 0 ? "bi-volume-mute-fill" : "bi-volume-up-fill"}"></i>
              </button>
              <input type="range" class="media-video-volume-slider" aria-label="${esc(this.t("Volume"))}" min="0" max="1" step="0.01" value="${esc(muted ? 0 : volume ?? 1)}">
              <span class="media-video-time" aria-live="off">${this._formatTime(this.playback.state.position)}</span>
              <span class="media-video-controls-spacer"></span>
              ${/* html-ok: escaped fixed texts */ this.subtitles.html()}
              <button type="button" class="media-btn-icon media-btn-v-pip" title="${esc(this.t("Picture in Picture"))}" data-i18n-title="Picture in Picture" aria-label="${esc(this.t("Picture in Picture"))}">
                <i class="bi bi-pip"></i>
              </button>
              <button type="button" class="media-btn-icon media-btn-v-full" title="${esc(this.t("Fullscreen (F)"))}" data-i18n-title="Fullscreen (F)" aria-label="${esc(this.t("Fullscreen (F)"))}">
                <i class="bi bi-arrows-fullscreen"></i>
              </button>
            </div>
          </div>
        </div>
      </div>`;
  }

  _cards(videos) {
    return videos.map(v => `
      <div class="media-video-card" data-video="${esc(JSON.stringify(v))}">
        <div class="media-video-thumb">
          ${mediaImageHtml(v.artwork_uri, { alt: v.title, className: "media-video-cover" }) || `<i class="bi bi-play-circle-fill"></i>`}
          ${v.duration ? `<span class="media-video-badge-dur">${this._formatTime(v.duration)}</span>` : ""}
          <button type="button" class="media-play-overlay-btn" title="Play Video" data-i18n-title="Play Video">
            <i class="bi bi-play-fill"></i>
          </button>
          <button type="button" class="media-btn-icon media-btn-video-menu" title="Menu" data-i18n-title="Menu">
            <i class="bi bi-three-dots-vertical"></i>
          </button>
        </div>
        <div class="media-card-body">
          <div class="media-card-title media-truncate" title="${esc(v.title)}" data-i18n-skip>${esc(v.title)}</div>
          <div class="media-card-subtitle">${esc(v.file_size ? this.t("{size} MB", { size: Math.round(v.file_size / (1024 * 1024)) }) : this.t("Local Video"))}</div>
        </div>
      </div>
    `).join("");
  }

  _catalogHtml() {
    return `
        <div class="media-section-header">
          <h2 class="media-section-title"><i class="bi bi-film"></i> ${esc(this.t("Video Library"))}</h2>
          <span class="media-meta-count">${esc(this._countText())}</span>
        </div>

        ${this.isLoading ? `
          <div class="media-loading-state"><div class="media-spinner"></div><span data-i18n="Loading videos...">Loading videos...</span></div>
        ` : (this.videos.length === 0 && this.list.failed ? /* html-ok: escaped fixed texts */ this.list.footerHtml(0) : this.videos.length === 0 ? `
          <div class="media-empty-view">
            <i class="bi bi-film"></i>
            <h3 data-i18n="No videos found">No videos found</h3>
            <p data-i18n="Add video files to your ~/Videos directory or open a stream.">Add video files to your ~/Videos directory or open a stream.</p>
          </div>
        ` : `
          <div class="media-card-grid media-grid-videos">
            ${this._cards(this.videos.slice(0, this.list.shown))}
          </div>
          ${/* html-ok: numbers and escaped fixed texts */ this.list.footerHtml(this.videos.length)}
        `)}
    `;
  }

  /** First call builds the player and the catalog; later calls only redraw the catalog, so a
   *  playing (or fullscreen) player is never replaced by a library refresh. */
  _render() {
    const isVideoPlaying = this.playback.state.currentTrack?.kind === "video";
    const catalog = this.element.querySelector(".media-video-catalog");
    if (catalog) {
      catalog.innerHTML = this._catalogHtml();
      return;
    }
    this.element.innerHTML = `${this._playerHtml()}
      <div class="media-video-catalog ${isVideoPlaying ? "hidden" : ""}">${this._catalogHtml()}</div>
    `;
    if (isVideoPlaying) {
      this.element.classList.add?.("media-video-active");
      const host = this.element.querySelector(".media-video-player-container");
      if (host) this.playback.attachVideoContainer(host);
    }
  }

  _bind() {
    // Video card click and Context Menu
    this._bindCards(this.element);
    this.list.attach(this.element, {
      total: () => this.videos.length,
      retry: () => { this.ready = this._fetchVideos(this._rest?.all.length ? this._rest : null); },
      append: (from, to) => {
        const part = document.createElement("template");
        part.innerHTML = this._cards(this.videos.slice(from, to));
        this._bindCards(part.content);
        this.element.querySelector(".media-grid-videos")?.append(part.content);
      }
    });
  }

  _bindCards(root) {
    root.querySelectorAll(".media-video-card").forEach(card => {
      card.addEventListener("click", (e) => {
        if (e.target.closest(".media-btn-video-menu")) {
          const v = JSON.parse(card.getAttribute("data-video"));
          const btn = e.target.closest(".media-btn-video-menu");
          const rect = btn.getBoundingClientRect();
          MediaContextMenu.show({
            x: rect.left,
            y: rect.bottom + 4,
            item: {
              id: v.id,
              sourceUri: v.resource_path,
              resource_path: v.resource_path,
              title: v.title,
              kind: "video",
              duration: v.duration,
              artwork_uri: v.artwork_uri
            },
            playbackController: this.playback,
            queueController: this.queue,
            workspaceController: this.workspace,
            appClient: this.appClient
          });
          return;
        }

        try {
          const v = JSON.parse(card.getAttribute("data-video"));
          this.playback.playTrack({
            id: v.id,
            sourceUri: v.resource_path,
            title: v.title,
            kind: "video",
            duration: v.duration,
            artwork_uri: v.artwork_uri
          });
        } catch {}
      });

      card.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        try {
          const v = JSON.parse(card.getAttribute("data-video"));
          MediaContextMenu.show({
            x: e.clientX,
            y: e.clientY,
            item: {
              id: v.id,
              sourceUri: v.resource_path,
              resource_path: v.resource_path,
              title: v.title,
              kind: "video",
              duration: v.duration,
              artwork_uri: v.artwork_uri
            },
            playbackController: this.playback,
            queueController: this.queue,
            workspaceController: this.workspace,
            appClient: this.appClient
          });
        } catch {}
      });
    });
  }

  /** The player's controls: bound once, the player element is never re-rendered. */
  _bindPlayer() {
    const wrapper = this.element.querySelector(".media-video-player-wrapper");
    const overlay = this.element.querySelector(".media-video-overlay");
    if (!wrapper || !overlay) return;
    this.subtitles.attach(this.element);
    const status = () => this.playback.state.status;
    this.controlsAutoHide = new MediaVideoControlsAutoHide({
      player: wrapper, overlay,
      isPlaying: () => status() === "playing" || status() === "loading"
    });
    // Keyboard shortcuts (seek, volume) reveal the controls too, wherever focus is.
    this._onDocumentKey = () => { if (this.isPlayerShown()) this.controlsAutoHide.activity(); };
    globalThis.document?.addEventListener?.("keydown", this._onDocumentKey);
    const run = (id, input) => this.workspace?.commands?.execute?.(id, input)?.catch?.((error) => this.log.warn("Media command failed", { id, code: error?.code, error: error?.message }));
    const toggleFullscreen = () => run("workspace.fullscreen.set", !this.state.isVideoFullscreen);
    const on = (selector, handler) => this.element.querySelector(selector)?.addEventListener("click", (e) => { e.stopPropagation(); handler(e); });

    // A click on the picture plays/pauses; a double click toggles fullscreen without also
    // pausing (the single-click action waits to see whether a second click follows).
    wrapper.addEventListener("click", (e) => {
      if (e.target.closest(".media-video-overlay-bottom, .media-video-overlay-top")) return;
      clearTimeout(this._clickTimer);
      if (e.detail > 1) return;
      this._clickTimer = setTimeout(() => this.playback.togglePlayPause(), 250);
    });
    wrapper.addEventListener("dblclick", (e) => {
      if (e.target.closest(".media-video-overlay-bottom, .media-video-overlay-top")) return;
      clearTimeout(this._clickTimer);
      toggleFullscreen();
    });

    on(".media-btn-video-close", () => {
      if (this.state.isVideoFullscreen) run("workspace.fullscreen.set", false);
      this.playback.pause();
      this._playerClosed = true;
      this._setPlayerShown(false);
    });
    on(".media-btn-v-play", () => this.playback.togglePlayPause());
    on(".media-btn-v-rewind", () => this.playback.seekRelative(-10));
    on(".media-btn-v-forward", () => this.playback.seekRelative(10));
    on(".media-btn-v-mute", () => run("playback.muted.toggle"));
    // The OS mini window, through the same command as the playback bar's button.
    on(".media-btn-v-pip", () => run("playback.pip.toggle"));
    on(".media-btn-v-full", () => toggleFullscreen());

    this.element.querySelector(".media-video-seek-slider")?.addEventListener("input", (e) => this.playback.seek(parseFloat(e.target.value)));
    this.element.querySelector(".media-video-volume-slider")?.addEventListener("input", (e) => run("playback.volume.set", Math.max(0, Math.min(1, parseFloat(e.target.value) || 0))));
  }
}
