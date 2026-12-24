import { Logger } from "@appmage/app-sdk";
import { MediaContextMenu } from "../shell/MediaContextMenu.js";
import { escapeMediaText as esc, filterMediaRecords, mediaImageHtml, readMediaRpc } from "../../MediaSearch.js";

export class MusicLibraryView {
  get log() { return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger(this.constructor.name) : new Logger(this.constructor.name)); }
  constructor({ workspaceState, workspaceController, playbackController, queueController, appClient }) {
    this.state = workspaceState;
    this.workspace = workspaceController;
    this.playback = playbackController;
    this.queue = queueController;
    this.appClient = appClient;

    this.element = document.createElement("div");
    this.element.className = "media-view media-music-view";
    this.songs = [];
    this.albums = [];
    this.artists = [];
    this.genres = [];
    this.isLoading = false;

    this._render();
    this.ready = this._fetchActiveData();
    this._subscribePlayback();
  }

  _formatTime(seconds) {
    if (!seconds || isNaN(seconds)) return "0:00";
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${secs.toString().padStart(2, "0")}`;
  }

  _subscribePlayback() {
    this._unsubscribePlayback = this.playback.state.subscribeState(() => {
      this._updateActiveRowHighlight();
    });
  }

  updatePlaybackState(playbackState) {
    this._updateActiveRowHighlight();
  }

  destroy() { this._destroyed = true; this._unsubscribePlayback?.(); }

  _updateActiveRowHighlight() {
    const cur = this.playback.state.currentTrack;
    const isPlaying = this.playback.state.status === "playing" || this.playback.state.status === "loading";

    this.element.querySelectorAll(".media-table-row").forEach(row => {
      const rowId = row.getAttribute("data-id");
      const rowPath = row.getAttribute("data-path");
      const isMatch = (cur?.id && cur.id === rowId) || (cur?.sourceUri && cur.sourceUri === rowPath);

      const numCell = row.querySelector(".media-row-num");
      const playIcon = row.querySelector(".media-btn-row-play i");

      if (isMatch) {
        row.classList.add("media-row-active");
        if (numCell) {
          numCell.querySelector(".media-row-playing-icon")?.remove();
          const idxEl = numCell.querySelector(".media-row-index");
          if (idxEl) idxEl.style.display = "none";

          const icon = document.createElement("span");
          icon.className = "media-row-playing-icon";
          icon.innerHTML = `<i class="bi ${isPlaying ? "bi-soundwave" : "bi-pause-fill"}"></i>`;
          numCell.prepend(icon);
        }
        if (playIcon) {
          playIcon.className = `bi ${isPlaying ? "bi-pause-fill" : "bi-play-fill"}`;
        }
      } else {
        row.classList.remove("media-row-active");
        if (numCell) {
          numCell.querySelector(".media-row-playing-icon")?.remove();
          const idxEl = numCell.querySelector(".media-row-index");
          if (idxEl) idxEl.style.display = "";
        }
        if (playIcon) {
          playIcon.className = "bi bi-play-fill";
        }
      }
    });
  }

  async _fetchActiveData() {
    const request = this._request = (this._request || 0) + 1;
    this.loadError = null;
    this.isLoading = true;
    this._render();

    try {
      const subtab = this.state.activeMusicSubtab;
      const search = this.state.searchQuery || undefined;

      if (this.state.viewDetailContext?.type === "album") {
        this.songs = await readMediaRpc(this, request, "MediaRpc.getSongs", { album: this.state.viewDetailContext.name, search }) || [];
      } else if (this.state.viewDetailContext?.type === "artist") {
        this.songs = await readMediaRpc(this, request, "MediaRpc.getSongs", { artist: this.state.viewDetailContext.name, search }) || [];
      } else if (subtab === "songs") {
        this.songs = await readMediaRpc(this, request, "MediaRpc.getSongs", { search, limit: 200 }) || [];
      } else if (subtab === "albums") {
        this.albums = await readMediaRpc(this, request, "MediaRpc.getAlbums", { search }) || [];
      } else if (subtab === "artists") {
        this.artists = await readMediaRpc(this, request, "MediaRpc.getArtists", { search }) || [];
      } else if (subtab === "genres") {
        this.genres = filterMediaRecords(await readMediaRpc(this, request, "MediaRpc.getGenres", {}) || [], search, ["name"]);
      }
    } catch (err) {
      if (err.code === "STALE_VIEW") return;
      this.loadError = err.message;
      this.log.warn("Error fetching data:", err);
    } finally {
      if (this._destroyed || request !== this._request) return;
      this.isLoading = false;
      this._render();
      this._bind();
      this._updateActiveRowHighlight();
    }
  }

  _render() {
    const subtab = this.state.activeMusicSubtab;
    const detail = this.state.viewDetailContext;

    if (detail && (detail.type === "album" || detail.type === "artist")) {
      this._renderDetailView(detail);
      return;
    }

    this.element.innerHTML = `
      <div class="media-subtab-bar">
        <div class="media-subtabs">
          <button type="button" class="media-subtab ${subtab === "songs" ? "active" : ""}" data-subtab="songs" data-i18n="Songs">Songs</button>
          <button type="button" class="media-subtab ${subtab === "albums" ? "active" : ""}" data-subtab="albums" data-i18n="Albums">Albums</button>
          <button type="button" class="media-subtab ${subtab === "artists" ? "active" : ""}" data-subtab="artists" data-i18n="Artists">Artists</button>
          <button type="button" class="media-subtab ${subtab === "genres" ? "active" : ""}" data-subtab="genres" data-i18n="Genres">Genres</button>
        </div>
      </div>

      <div class="media-music-content">
        ${this.isLoading ? `
          <div class="media-loading-state"><div class="media-spinner"></div><span data-i18n="Loading music...">Loading music...</span></div>
        ` : (
          subtab === "songs" ? this._renderSongs() :
          subtab === "albums" ? this._renderAlbums() :
          subtab === "artists" ? this._renderArtists() :
          this._renderGenres()
        )}
      </div>
    `;
  }

  _renderDetailView(detail) {
    this.element.innerHTML = `
      <div class="media-detail-header">
        <button type="button" class="media-btn-icon media-btn-back" title="Back to Music Library" data-i18n-title="Back to Music Library">
          <i class="bi bi-arrow-left"></i>
        </button>
        <div class="media-detail-art">
          <i class="bi ${detail.type === "album" ? "bi-disc-fill" : "bi-person-fill"}"></i>
        </div>
        <div class="media-detail-info">
          <div class="media-detail-tag">${esc(detail.type.toUpperCase())}</div>
          <h1 class="media-detail-title">${esc(detail.name)}</h1>
          <div class="media-detail-meta">${detail.artist ? `${esc(detail.artist)} • ` : ""}${this.songs.length} tracks</div>
          <div class="media-detail-actions">
            <button type="button" class="media-btn media-btn-primary media-btn-play-all">
              <i class="bi bi-play-fill"></i>
              <span data-i18n="Play All">Play All</span>
            </button>
            <button type="button" class="media-btn media-btn-ghost media-btn-shuffle-all">
              <i class="bi bi-shuffle"></i>
              <span data-i18n="Shuffle">Shuffle</span>
            </button>
          </div>
        </div>
      </div>
      <div class="media-music-content">
        ${this._renderSongs(this.songs)}
      </div>
    `;
  }

  _renderSongs(songList = this.songs) {
    if (songList.length === 0) {
      return `
        <div class="media-empty-view">
          <i class="bi bi-music-note-beamed"></i>
          <h3 data-i18n="No songs found in library">No songs found in library</h3>
          <p data-i18n="Scan your ~/Music directory or open a media stream URL.">Scan your ~/Music directory or open a media stream URL.</p>
        </div>
      `;
    }

    const cur = this.playback.state.currentTrack;
    const isPlaying = this.playback.state.status === "playing";
    const visibleSongs = songList.slice(0, this._renderedSongCount || 100);

    return `
      <table class="media-table">
        <thead>
          <tr>
            <th style="width: 44px">#</th>
            <th data-i18n="Title">Title</th>
            <th data-i18n="Artist">Artist</th>
            <th data-i18n="Album">Album</th>
            <th style="width: 80px; text-align: end" data-i18n="Duration">Duration</th>
            <th style="width: 40px"></th>
          </tr>
        </thead>
        <tbody class="media-songs-tbody">
          ${visibleSongs.map((s, idx) => {
            const isCurrent = (cur?.id && cur.id === s.id) || (cur?.sourceUri && cur.sourceUri === s.resource_path);
            return `
              <tr class="media-table-row ${isCurrent ? "media-row-active" : ""}" data-id="${esc(s.id)}" data-path="${esc(s.resource_path)}" data-index="${idx}" data-song="${esc(JSON.stringify(s))}">
                <td class="media-row-num">
                  ${isCurrent ? `
                    <span class="media-row-playing-icon"><i class="bi ${isPlaying ? "bi-soundwave" : "bi-pause-fill"}"></i></span>
                  ` : `
                    <span class="media-row-index">${idx + 1}</span>
                  `}
                  <button type="button" class="media-btn-icon media-btn-row-play" title="Play" data-i18n-title="Play">
                    <i class="bi ${isCurrent && isPlaying ? "bi-pause-fill" : "bi-play-fill"}"></i>
                  </button>
                </td>
                <td class="media-row-title">
                  <div class="media-truncate" title="${esc(s.title)}">${esc(s.title)}</div>
                </td>
                <td class="media-row-artist">
                  <div class="media-truncate" title="${esc(s.artist || "Unknown")}">${esc(s.artist || "Unknown")}</div>
                </td>
                <td class="media-row-album">
                  <div class="media-truncate" title="${esc(s.album || "Unknown")}">${esc(s.album || "Unknown")}</div>
                </td>
                <td class="media-row-dur" style="text-align: end">${this._formatTime(s.duration)}</td>
                <td class="media-row-actions">
                  <button type="button" class="media-btn-icon media-btn-row-menu" title="Actions" data-i18n-title="Actions">
                    <i class="bi bi-three-dots-vertical"></i>
                  </button>
                </td>
              </tr>
            `;
          }).join("")}
        </tbody>
      </table>
      ${songList.length > (this._renderedSongCount || 100) ? `
        <div class="media-load-more-sentinel" style="text-align: center; padding: 12px; opacity: 0.6; font-size: var(--os-text-xs);">
          Showing ${Math.min(songList.length, this._renderedSongCount || 100)} of ${songList.length} tracks
        </div>
      ` : ""}
    `;
  }

  _renderAlbums() {
    if (this.albums.length === 0) {
      return `<div class="media-empty-view"><i class="bi bi-disc"></i><h3 data-i18n="No albums found">No albums found</h3></div>`;
    }
    return `
      <div class="media-card-grid media-grid-albums">
        ${this.albums.map(alb => `
          <div class="media-album-card" data-album="${esc(alb.album)}" data-artist="${esc(alb.artist)}">
            <div class="media-album-art">
              ${mediaImageHtml(alb.artwork_uri, { alt: alb.album }) || `<i class="bi bi-disc"></i>`}
              <button type="button" class="media-play-overlay-btn" title="Play Album" data-i18n-title="Play Album"><i class="bi bi-play-fill"></i></button>
            </div>
            <div class="media-card-body">
              <div class="media-card-title media-truncate">${esc(alb.album)}</div>
              <div class="media-card-subtitle media-truncate">${esc(alb.artist || "Various")} • ${Number(alb.track_count) || 0} tracks</div>
            </div>
          </div>
        `).join("")}
      </div>
    `;
  }

  _renderArtists() {
    if (this.artists.length === 0) {
      return `<div class="media-empty-view"><i class="bi bi-person"></i><h3 data-i18n="No artists found">No artists found</h3></div>`;
    }
    return `
      <div class="media-card-grid media-grid-artists">
        ${this.artists.map(art => `
          <div class="media-artist-card" data-artist="${esc(art.name)}">
            <div class="media-artist-avatar">
              <i class="bi bi-person-fill"></i>
              <button type="button" class="media-play-overlay-btn" title="Play Artist" data-i18n-title="Play Artist"><i class="bi bi-play-fill"></i></button>
            </div>
            <div class="media-card-body" style="text-align: center">
              <div class="media-card-title media-truncate">${esc(art.name)}</div>
              <div class="media-card-subtitle">${Number(art.album_count) || 0} albums • ${Number(art.track_count) || 0} songs</div>
            </div>
          </div>
        `).join("")}
      </div>
    `;
  }

  _renderGenres() {
    if (this.genres.length === 0) {
      return `<div class="media-empty-view"><i class="bi bi-tag"></i><h3 data-i18n="No genres found">No genres found</h3></div>`;
    }
    return `
      <div class="media-genres-grid">
        ${this.genres.map(g => `
          <div class="media-genre-card" data-genre="${esc(g.name)}">
            <div class="media-genre-name">${esc(g.name)}</div>
            <div class="media-genre-count">${Number(g.track_count) || 0} tracks</div>
          </div>
        `).join("")}
      </div>
    `;
  }

  _bind() {
    // Subtab clicks
    this.element.querySelectorAll(".media-subtab").forEach(tab => {
      tab.addEventListener("click", () => {
        const sub = tab.getAttribute("data-subtab");
        this.workspace.clearViewDetail();
        this.workspace.navigateToMusicSubtab(sub);
        this._fetchActiveData();
      });
    });

    // Detail Back button
    this.element.querySelector(".media-btn-back")?.addEventListener("click", () => {
      this.workspace.clearViewDetail();
      this._fetchActiveData();
    });

    // Play All / Shuffle buttons in detail
    this.element.querySelector(".media-btn-play-all")?.addEventListener("click", () => {
      if (this.songs.length > 0) this.playback.playQueue(this.songs, 0);
    });

    this.element.querySelector(".media-btn-shuffle-all")?.addEventListener("click", () => {
      if (this.songs.length > 0) {
        this.playback.state.setShuffle(true);
        this.playback.playQueue(this.songs, 0);
      }
    });

    // Song row clicks and Context Menu
    this.element.querySelectorAll(".media-table-row").forEach(row => {
      row.addEventListener("click", (e) => {
        if (e.target.closest(".media-btn-row-menu")) {
          const s = JSON.parse(row.getAttribute("data-song"));
          const rect = e.target.closest(".media-btn-row-menu").getBoundingClientRect();
          MediaContextMenu.show({
            x: rect.left,
            y: rect.bottom + 4,
            item: s,
            playbackController: this.playback,
            queueController: this.queue,
            workspaceController: this.workspace,
            appClient: this.appClient
          });
          return;
        }

        try {
          const s = JSON.parse(row.getAttribute("data-song"));
          const idx = parseInt(row.getAttribute("data-index"), 10);
          if (!isNaN(idx) && this.songs && this.songs.length > 0) {
            this.playback.playQueue(this.songs, idx);
          } else {
            this.playback.playTrack(s);
          }
        } catch {}
      });

      row.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        try {
          const s = JSON.parse(row.getAttribute("data-song"));
          MediaContextMenu.show({
            x: e.clientX,
            y: e.clientY,
            item: s,
            playbackController: this.playback,
            queueController: this.queue,
            workspaceController: this.workspace,
            appClient: this.appClient
          });
        } catch {}
      });
    });

    // Album card clicks
    this.element.querySelectorAll(".media-album-card").forEach(card => {
      card.addEventListener("click", (e) => {
        const album = card.getAttribute("data-album");
        const artist = card.getAttribute("data-artist");
        if (e.target.closest(".media-play-overlay-btn")) {
          this.appClient.rpc("MediaRpc.getSongs", { album }).then(songs => {
            if (songs?.length > 0) this.playback.playQueue(songs, 0);
          });
          return;
        }
        this.workspace.openViewDetail({ type: "album", name: album, artist });
        this._fetchActiveData();
      });
    });

    // Artist card clicks
    this.element.querySelectorAll(".media-artist-card").forEach(card => {
      card.addEventListener("click", (e) => {
        const artist = card.getAttribute("data-artist");
        if (e.target.closest(".media-play-overlay-btn")) {
          this.appClient.rpc("MediaRpc.getSongs", { artist }).then(songs => {
            if (songs?.length > 0) this.playback.playQueue(songs, 0);
          });
          return;
        }
        this.workspace.openViewDetail({ type: "artist", name: artist });
        this._fetchActiveData();
      });
    });

    // Genre clicks
    this.element.querySelectorAll(".media-genre-card").forEach(card => {
      card.addEventListener("click", () => {
        const genre = card.getAttribute("data-genre");
        this.appClient.rpc("MediaRpc.getSongs", { genre }).then(songs => {
          if (songs?.length > 0) this.playback.playQueue(songs, 0);
        });
      });
    });
  }
}
