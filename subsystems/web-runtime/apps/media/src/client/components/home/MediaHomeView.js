import { Logger } from "@appmage/app-sdk";
import { escapeMediaText as esc, listProblemHtml, mediaImageHtml, nameMark, readAllMedia, songsOf } from "../../MediaSearch.js";
const tr = (key, values) => globalThis.translationManager?.t(key, values) ?? key;
// "Unknown Artist" is also the library's stored sentinel; translate only for display, never the stored value.
const displayArtist = artist => (!artist || artist === "Unknown Artist") ? tr("Unknown Artist") : artist;
const displayAlbum = album => (!album || album === "Unknown Album") ? tr("Unknown Album") : album;
export class MediaHomeView {
  get log() { return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger(this.constructor.name) : new Logger(this.constructor.name)); }
  constructor({ workspaceState, workspaceController, playbackController, appClient }) {
    this.state = workspaceState;
    this.controller = workspaceController;
    this.playback = playbackController;
    this.appClient = appClient;

    this.element = document.createElement("div");
    this.element.className = "media-view media-home-view";
    this.data = null;
    this.isLoading = false;

    this._render();
    this._bind();
  }

  async loadData() {
    this.isLoading = true;
    this.loadError = null;
    this._render();

    try {
      if (this.appClient?.rpc) {
        const locale = navigator.language || "en-US";
        const homeState = await this.appClient.rpc("MediaRpc.getHomeState", { locale });
        this.data = homeState || {};
      }
    } catch (err) {
      this.loadError = err.message;
      this.log.warn("Failed to load home state:", err);
    } finally {
      this.isLoading = false;
      this._render();
      this._bind();
    }
  }

  _renderRadioArt(st) {
    const name = st.name || "Live Radio";
    let hash = 0;
    for (let i = 0; i < name.length; i++) {
      hash = (hash << 5) - hash + name.charCodeAt(i);
      hash |= 0;
    }
    const hue1 = Math.abs(hash % 360);
    const hue2 = (hue1 + 50) % 360;
    const bgGradient = `linear-gradient(135deg, hsl(${hue1}, 65%, 22%), hsl(${hue2}, 70%, 14%))`;
    const initial = name.replace(/[^a-zA-Z0-9]/g, "").slice(0, 2).toUpperCase() || "FM";
    const sub = st.countrycode || st.codec || tr("LIVE");
    const hasFavicon = Boolean(st.favicon && typeof st.favicon === "string" && st.favicon.trim().length > 0);

    return `
      <div class="media-radio-cover" style="background: ${bgGradient};">
        ${hasFavicon ? mediaImageHtml(st.favicon, { className: "media-radio-img", fallback: true }) : ""}
        <div class="media-radio-fallback-badge os-img-fallback">
          <div class="media-radio-fallback-icon"><i class="bi bi-broadcast"></i></div>
          <div class="media-radio-fallback-text">${esc(initial)}</div>
          <div class="media-radio-fallback-sub">${esc(sub)}</div>
        </div>
      </div>
    `;
  }

  _render() {
    if (this.isLoading && !this.data) {
      this.element.innerHTML = `
        <div class="media-loading-state">
          <div class="media-spinner"></div>
          <span data-i18n="Discovering music, videos, and live radio...">Discovering music, videos, and live radio...</span>
        </div>
      `;
      return;
    }

    const { continueWatching = [], radioFavorites = [], radioPopular = [], radioLocal = [], recentAlbums = [], recentSongs = [] } = this.data || {};

    const hasFavorites = Array.isArray(radioFavorites) && radioFavorites.length > 0;
    const hasLocal = Array.isArray(radioLocal) && radioLocal.length > 0;
    const displayRadio = hasFavorites
      ? radioFavorites
      : (hasLocal ? radioLocal : (radioPopular || []));

    const radioSectionTitle = hasFavorites
      ? `<i class="bi bi-heart-fill" style="color: #ec4899;"></i> ${esc(tr("Favorite Radio Stations"))}`
      : (hasLocal
          ? `<i class="bi bi-geo-alt-fill" style="color: var(--os-accent);"></i> ${esc(tr("Regional Live Radio"))}`
          : `<i class="bi bi-broadcast" style="color: var(--os-accent);"></i> ${esc(tr("Popular Live Radio"))}`);

    const cur = this.playback?.state?.currentTrack;
    const isPlaying = this.playback?.state?.status === "playing" || this.playback?.state?.status === "loading";

    const continueWatchingHtml = continueWatching.length > 0 ? `
      <section class="media-section">
        <div class="media-section-header">
          <h2 class="media-section-title"><i class="bi bi-play-circle-fill" style="color: #ec4899;"></i> ${esc(tr("Continue Watching"))}</h2>
        </div>
        <div class="media-card-grid media-grid-videos">
          ${continueWatching.map(v => `
            <div class="media-video-card" data-uri="${esc(v.sourceUri)}" data-title="${esc(v.title)}">
              <div class="media-video-thumb">
                <i class="bi bi-film"></i>
                <div class="media-video-progress-bar" style="width: ${Number(v.progressPercent) || 0}%"></div>
                <button type="button" class="media-play-overlay-btn" title="Resume Playback" data-i18n-title="Resume Playback">
                  <i class="bi bi-play-fill"></i>
                </button>
              </div>
              <div class="media-card-body">
                <div class="media-card-title media-truncate" data-i18n-skip>${esc(v.title)}</div>
                <div class="media-card-subtitle">${esc(tr("{percent}% watched", { percent: Number(v.progressPercent) || 0 }))}</div>
              </div>
            </div>
          `).join("")}
        </div>
      </section>
    ` : "";

    const radioHtml = displayRadio.length > 0 ? `
      <section class="media-section">
        <div class="media-section-header">
          <h2 class="media-section-title">${radioSectionTitle}</h2>
          <button type="button" class="media-btn-link media-link-radio" data-i18n="Explore all radio &rarr;">Explore all radio &rarr;</button>
        </div>
        <div class="media-card-grid media-grid-radio">
          ${displayRadio.slice(0, 6).map(st => {
            const isCurrent = this._isStationCurrent(cur, st);
            return `
            <div class="media-radio-card ${isCurrent ? "media-card-active" : ""}" data-station="${esc(JSON.stringify(st))}">
              <div class="media-radio-art">
                ${this._renderRadioArt(st)}
                <button type="button" class="media-play-overlay-btn" title="Tune In" data-i18n-title="Tune In">
                  <i class="bi ${isCurrent && isPlaying ? "bi-pause-fill" : "bi-play-fill"}"></i>
                </button>
              </div>
              <div class="media-card-body">
                <div class="media-card-title media-truncate" data-i18n-skip>${esc(st.name)}</div>
                <div class="media-card-subtitle media-truncate">${esc(st.country || tr("Live Stream"))} • ${esc(st.codec || "MP3")}</div>
              </div>
            </div>
            `;
          }).join("")}
        </div>
      </section>
    ` : "";

    const albumsHtml = recentAlbums.length > 0 ? `
      <section class="media-section">
        <div class="media-section-header">
          <h2 class="media-section-title"><i class="bi bi-disc-fill" style="color: #06b6d4;"></i> ${esc(tr("Recent Albums"))}</h2>
          <button type="button" class="media-btn-link media-link-music" data-i18n="View Music Library &rarr;">View Music Library &rarr;</button>
        </div>
        <div class="media-card-grid media-grid-albums">
          ${recentAlbums.slice(0, 6).map(alb => `
            <div class="media-album-card" data-album="${esc(alb.album)}" data-artist="${esc(alb.artist)}">
              <div class="media-album-art">
                ${mediaImageHtml(alb.artwork_uri, { alt: alb.album }) || `<i class="bi bi-vinyl"></i>`}
                <button type="button" class="media-play-overlay-btn" title="Play Album" data-i18n-title="Play Album">
                  <i class="bi bi-play-fill"></i>
                </button>
              </div>
              <div class="media-card-body">
                <div class="media-card-title media-truncate" ${nameMark(alb.album)}>${esc(displayAlbum(alb.album))}</div>
                <div class="media-card-subtitle media-truncate" ${nameMark(alb.artist)}>${esc(!alb.artist || alb.artist === "Unknown Artist" ? tr("Various Artists") : alb.artist)}</div>
              </div>
            </div>
          `).join("")}
        </div>
      </section>
    ` : "";

    const quickListenHtml = recentSongs.length > 0 ? `
      <section class="media-section">
        <div class="media-section-header">
          <h2 class="media-section-title"><i class="bi bi-music-note-list" style="color: var(--os-accent);"></i> ${esc(tr("Quick Listen"))}</h2>
        </div>
        <div class="media-quick-songs">
          ${recentSongs.slice(0, 5).map(s => `
            <div class="media-song-row" data-path="${esc(s.resource_path)}">
              <div class="media-song-thumb"><i class="bi bi-music-note"></i></div>
              <div class="media-song-info">
                <div class="media-song-title media-truncate" data-i18n-skip>${esc(s.title)}</div>
                <div class="media-song-artist media-truncate"><span ${nameMark(s.artist)}>${esc(displayArtist(s.artist))}</span> • <span ${nameMark(s.album)}>${esc(!s.album || s.album === "Unknown Album" ? tr("Single") : s.album)}</span></div>
              </div>
              <div class="media-song-duration">${this._formatDuration(s.duration)}</div>
            </div>
          `).join("")}
        </div>
      </section>
    ` : "";

    const GENRES = [
      { name: "Electronic", icon: "disc", tag: "electronic" },
      { name: "Rock", icon: "soundwave", tag: "rock" },
      { name: "Pop", icon: "stars", tag: "pop" },
      { name: "Jazz", icon: "music-note", tag: "jazz" },
      { name: "Classical", icon: "activity", tag: "classical" },
      { name: "Ambient / Chill", icon: "cloud-sun", tag: "chillout" },
      { name: "Hip Hop", icon: "boombox", tag: "hiphop" },
      { name: "News & Talk", icon: "mic", tag: "news" }
    ];

    const genresHtml = `
      <section class="media-section">
        <div class="media-section-header">
          <h2 class="media-section-title"><i class="bi bi-grid-3x3-gap-fill" style="color: var(--os-success);"></i> ${esc(tr("Explore by Genre & Mood"))}</h2>
        </div>
        <div class="media-tags-cloud">
          ${GENRES.map(g => `
            <button type="button" class="media-tag-pill media-genre-pill" data-tag="${g.tag}">
              <i class="bi bi-${g.icon}"></i>
              <span>${esc(tr(g.name))}</span>
            </button>
          `).join("")}
        </div>
      </section>
    `;

    this.element.innerHTML = `
      <div class="media-home-scroll">
        <div class="media-hero-banner">
          <i class="bi bi-music-note-beamed media-hero-icon"></i>
          <div class="media-hero-content">
            <h1 class="media-hero-title" data-i18n="AppMageOS Media">AppMageOS Media</h1>
            <p class="media-hero-desc">${esc(tr("High-fidelity local music and video playback, network streaming, and instant access to thousands of live worldwide radio stations."))}</p>
            <div class="media-hero-actions">
              <button type="button" class="media-btn media-btn-primary media-btn-scan">
                <i class="bi bi-arrow-repeat"></i> ${esc(tr("Scan Music & Videos"))}
              </button>
              <button type="button" class="media-btn media-btn-ghost media-link-radio">
                <i class="bi bi-broadcast"></i> ${esc(tr("Explore Radio Directory"))}
              </button>
              <button type="button" class="media-btn media-btn-ghost media-btn-open-url">
                <i class="bi bi-link-45deg"></i> ${esc(tr("Open URL Stream"))}
              </button>
            </div>
          </div>
        </div>

        ${this.loadError ? /* html-ok: fixed texts, escaped there */ listProblemHtml() : ""}
        ${continueWatchingHtml}
        ${radioHtml}
        ${genresHtml}
        ${albumsHtml}
        ${quickListenHtml}
      </div>
    `;
  }

  _bind() {
    this.element.querySelectorAll(".media-radio-card").forEach(card => {
      card.addEventListener("click", (e) => {
        try {
          const raw = card.getAttribute("data-station");
          if (raw) {
            const station = JSON.parse(raw);
            const cur = this.playback.state.currentTrack;
            if (this._isStationCurrent(cur, station)) {
              this.playback.togglePlayPause();
            } else {
              this.playback.playTrack(station);
            }
          }
        } catch (err) {
          this.log.error("Failed to parse radio card:", err);
        }
      });
    });

    this.element.querySelectorAll(".media-video-card").forEach(card => {
      card.addEventListener("click", () => {
        const uri = card.getAttribute("data-uri");
        if (uri) this.playback.playTrack(uri);
      });
    });

    this.element.querySelectorAll(".media-album-card").forEach(card => {
      card.addEventListener("click", (e) => {
        const album = card.getAttribute("data-album");
        const artist = card.getAttribute("data-artist");
        if (e.target.closest(".media-play-overlay-btn")) { void this._playAlbum(album, artist); return; }
        this.controller.viewAlbum(album, artist);
      });
    });

    this.element.querySelectorAll(".media-song-row").forEach(row => {
      row.addEventListener("click", () => {
        const path = row.getAttribute("data-path");
        if (path) this.playback.playTrack(path);
      });
    });

    this.element.querySelectorAll(".media-genre-pill").forEach(pill => {
      pill.addEventListener("click", () => {
        const tag = pill.getAttribute("data-tag");
        this.controller.viewStationsOf(tag);
      });
    });

    this.element.querySelectorAll(".media-link-radio").forEach(btn => {
      btn.addEventListener("click", () => {
        this.controller.navigateToTab("radio");
      });
    });

    this.element.querySelectorAll(".media-link-music").forEach(btn => {
      btn.addEventListener("click", () => {
        this.controller.navigateToTab("music");
      });
    });

    this.element.querySelector(".media-btn-scan")?.addEventListener("click", () => {
      this.controller.scanLibrary().catch((error) => this.log.warn("The library could not be scanned", { error: error?.message }));
    });

    this.element.querySelector(".media-btn-view-retry")?.addEventListener("click", () => { void this.loadData(); });

    this.element.querySelector(".media-btn-open-url")?.addEventListener("click", () => {
      this.controller.openNetworkUrlModal();
    });
  }

  async _playAlbum(album, artist) {
    try {
      const songs = await readAllMedia((method, input) => this.appClient.rpc(method, input), "MediaRpc.getSongs", songsOf("album", album, artist));
      if (songs.length > 0) await this.playback.playQueue(songs, 0);
    } catch (error) { this.log.warn("The album could not be loaded for playing", { error: error?.message }); }
  }

  _formatDuration(seconds) {
    if (!seconds) return "--:--";
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${secs.toString().padStart(2, "0")}`;
  }

  _isStationCurrent(cur, st) {
    if (!cur || cur.sourceType !== "radio" || !st) return false;
    return Boolean(
      (cur.stationuuid && st.stationuuid && cur.stationuuid === st.stationuuid) ||
      (cur.sourceUri && (cur.sourceUri === (st.url_resolved || st.url))) ||
      (cur.streamUrl && (cur.streamUrl === (st.url_resolved || st.url))) ||
      (cur.title && st.name && cur.title.toLowerCase() === st.name.toLowerCase())
    );
  }

  updatePlaybackState(playbackState) {
    const cur = playbackState?.currentTrack;
    const isPlaying = playbackState?.status === "playing";
    this.element.querySelectorAll(".media-radio-card").forEach(card => {
      try {
        const raw = card.getAttribute("data-station");
        if (!raw) return;
        const st = JSON.parse(raw);
        const isCurrent = this._isStationCurrent(cur, st);
        card.classList.toggle("media-card-active", Boolean(isCurrent));
        const playIcon = card.querySelector(".media-play-overlay-btn i");
        if (playIcon) {
          playIcon.className = `bi ${isCurrent && isPlaying ? "bi-pause-fill" : "bi-play-fill"}`;
        }
      } catch {}
    });

    this.element.querySelectorAll(".media-song-row, .media-table-row").forEach(row => {
      const id = row.getAttribute("data-id");
      const path = row.getAttribute("data-path");
      const isCurrent = (cur?.id && cur.id === id) || (cur?.sourceUri && cur.sourceUri === path);
      row.classList.toggle("media-row-active", Boolean(isCurrent));
      const icon = row.querySelector(".media-row-playing-icon i, .media-btn-row-play i");
      if (icon) {
        icon.className = `bi ${isCurrent && isPlaying ? "bi-pause-fill" : "bi-play-fill"}`;
      }
    });
  }
}
