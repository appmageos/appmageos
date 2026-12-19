import { Logger } from "@appmage/app-sdk";
import { escapeMediaText as esc, filterMediaRecords, mediaImageHtml, readMediaRpc } from "../../MediaSearch.js";

export class PlaylistLibraryView {
  get log() { return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger(this.constructor.name) : new Logger(this.constructor.name)); }
  constructor({ workspaceState, workspaceController, playbackController, appClient }) {
    this.state = workspaceState;
    this.workspace = workspaceController;
    this.playback = playbackController;
    this.appClient = appClient;

    this.element = document.createElement("div");
    this.element.className = "media-view media-playlists-view";
    this.playlists = [];
    this.activePlaylist = null;
    this.isLoading = false;

    this.ready = this._fetchData();
  }

  _formatTime(seconds) {
    if (!seconds || isNaN(seconds)) return "0:00";
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${secs.toString().padStart(2, "0")}`;
  }

  destroy() { this._destroyed = true; this._unsubscribePlayback?.(); }

  visibleItems() { return filterMediaRecords(this.activePlaylist?.items || [], this.state.searchQuery, ["title", "artist", "album", "sourceUri"]); }

  async _fetchData() {
    const request = this._request = (this._request || 0) + 1;
    const query = this.state.searchQuery;
    this.loadError = null;
    this.isLoading = true;
    this._render();
    try {
      if (this.state.viewDetailContext?.type === "playlist") {
        this.activePlaylist = await readMediaRpc(this, request, "MediaRpc.getPlaylist", { id: this.state.viewDetailContext.id });
      } else {
        this.playlists = filterMediaRecords(await readMediaRpc(this, request, "MediaRpc.listPlaylists", {}) || [], query, ["name", "description"]);
      }
    } catch (err) {
      if (err.code === "STALE_VIEW") return;
      this.loadError = err.message;
      this.log.warn("Fetch error:", err);
    } finally {
      if (this._destroyed || request !== this._request) return;
      this.isLoading = false;
      this._render();
      this._bind();
    }
  }

  _render() {
    if (this.state.viewDetailContext?.type === "playlist" && this.activePlaylist) {
      this._renderPlaylistDetail();
      return;
    }

    this.element.innerHTML = `
      <div class="media-section-header">
        <h2 class="media-section-title"><i class="bi bi-collection-play-fill"></i> Playlists (${this.playlists.length})</h2>
        <button type="button" class="media-btn media-btn-primary media-btn-create-pl">
          <i class="bi bi-plus-lg"></i>
          <span data-i18n="Create Playlist">Create Playlist</span>
        </button>
      </div>

      <div class="media-playlists-content">
        ${this.isLoading ? `
          <div class="media-loading-state"><div class="media-spinner"></div><span data-i18n="Loading playlists...">Loading playlists...</span></div>
        ` : (this.playlists.length === 0 ? `
          <div class="media-empty-view">
            <i class="bi bi-music-player"></i>
            <h3>${this.state.searchQuery ? "No matching playlists" : "No custom playlists yet"}</h3>
            <p data-i18n="Create a playlist to organize your favorite songs and streams.">Create a playlist to organize your favorite songs and streams.</p>
            <button type="button" class="media-btn media-btn-primary media-btn-create-pl">
              <i class="bi bi-plus-lg"></i>
              <span data-i18n="Create Playlist">Create Playlist</span>
            </button>
          </div>
        ` : `
          <div class="media-card-grid media-grid-playlists">
            ${this.playlists.map(pl => `
              <div class="media-playlist-card" data-id="${esc(pl.id)}" data-name="${esc(pl.name)}">
                <div class="media-playlist-art">
                  ${mediaImageHtml(pl.artworkUri) || `<i class="bi bi-music-note-list"></i>`}
                  <button type="button" class="media-play-overlay-btn" title="Play Playlist" data-i18n-title="Play Playlist">
                    <i class="bi bi-play-fill"></i>
                  </button>
                </div>
                <div class="media-card-body">
                  <div class="media-card-title media-truncate">${esc(pl.name)}</div>
                  <div class="media-card-subtitle">${Number(pl.itemCount) || 0} songs • ${Math.round((Number(pl.duration) || 0) / 60)} mins</div>
                </div>
              </div>
            `).join("")}
          </div>
        `)}
      </div>
    `;
  }

  _renderPlaylistDetail() {
    const pl = this.activePlaylist;
    const items = this.visibleItems();
    this.element.innerHTML = `
      <div class="media-detail-header">
        <button type="button" class="media-btn-icon media-btn-back-playlists" title="Back to Playlists" data-i18n-title="Back to Playlists">
          <i class="bi bi-arrow-left"></i>
        </button>
        <div class="media-detail-art">
          <i class="bi bi-music-player-fill"></i>
        </div>
        <div class="media-detail-info">
          <div class="media-detail-tag" data-i18n="PLAYLIST">PLAYLIST</div>
          <h1 class="media-detail-title">${esc(pl.name)}</h1>
          <p class="media-detail-desc">${esc(pl.description || "Custom Playlist")}</p>
          <div class="media-detail-meta">${Number(pl.itemCount) || 0} tracks • ${Math.round((Number(pl.duration) || 0) / 60)} minutes</div>
          <div class="media-detail-actions">
            <button type="button" class="media-btn media-btn-primary media-btn-pl-play">
              <i class="bi bi-play-fill"></i>
              <span data-i18n="Play All">Play All</span>
            </button>
            <button type="button" class="media-btn media-btn-ghost media-btn-pl-export" title="Export as M3U" data-i18n-title="Export as M3U">
              <i class="bi bi-download"></i>
              <span data-i18n="Export M3U">Export M3U</span>
            </button>
            <button type="button" class="media-btn media-btn-ghost media-btn-pl-delete" style="color: var(--os-danger)" title="Delete Playlist" data-i18n-title="Delete Playlist">
              <i class="bi bi-trash"></i>
              <span data-i18n="Delete">Delete</span>
            </button>
          </div>
        </div>
      </div>

      <div class="media-music-content">
        ${items.length === 0 ? `
            <div class="media-empty-view"><p>${this.state.searchQuery ? "No matching tracks." : "Playlist is empty. Add songs from your Music Library."}</p></div>
        ` : `
          <table class="media-table">
            <thead>
              <tr>
                <th style="width: 40px">#</th>
                <th data-i18n="Title">Title</th>
                <th data-i18n="Artist">Artist</th>
                <th style="width: 80px; text-align: end" data-i18n="Duration">Duration</th>
                <th style="width: 40px"></th>
              </tr>
            </thead>
            <tbody>
              ${items.map((item, idx) => `
                <tr class="media-table-row" data-source-index="${pl.items.indexOf(item)}" data-item="${esc(JSON.stringify(item))}">
                  <td class="media-row-num">${idx + 1}</td>
                  <td class="media-row-title"><div class="media-truncate">${esc(item.title)}</div></td>
                  <td class="media-row-artist"><div class="media-truncate">${esc(item.artist || "")}</div></td>
                  <td class="media-row-dur" style="text-align: end">${this._formatTime(item.duration)}</td>
                  <td class="media-row-actions">
                    <button type="button" class="media-btn-icon media-btn-remove-pl-item" data-item-id="${esc(item.id)}" title="Remove from playlist" data-i18n-title="Remove from playlist">
                      <i class="bi bi-x-lg"></i>
                    </button>
                  </td>
                </tr>
              `).join("")}
            </tbody>
          </table>
        `}
      </div>
    `;
  }

  _subscribePlayback() {
    this._unsubscribePlayback?.();
    if (this._destroyed) return;
    this._unsubscribePlayback = this.playback.state.subscribeState(() => {
      const cur = this.playback.state.currentTrack;
      this.element.querySelectorAll(".media-table-row").forEach(row => {
        try {
          const item = JSON.parse(row.getAttribute("data-item"));
          const isMatch = (cur?.id && cur.id === item.id) || (cur?.sourceUri && cur.sourceUri === item.sourceUri);
          if (isMatch) row.classList.add("media-row-active");
          else row.classList.remove("media-row-active");
        } catch {}
      });
    });
  }

  _bind() {
    this._subscribePlayback();

    // Create playlist button
    this.element.querySelectorAll(".media-btn-create-pl").forEach(btn => {
      btn.addEventListener("click", () => this.workspace.openCreatePlaylistModal());
    });

    // Playlist card clicks
    this.element.querySelectorAll(".media-playlist-card").forEach(card => {
      card.addEventListener("click", (e) => {
        const id = card.getAttribute("data-id");
        const name = card.getAttribute("data-name");
        const playBtn = e.target.closest(".media-play-overlay-btn");
        if (playBtn) {
          this.appClient.rpc("MediaRpc.getPlaylist", { id }).then(pl => {
            if (pl.items?.length > 0) this.playback.playQueue(pl.items, 0);
          });
        } else {
          this.workspace.viewPlaylist(id, name);
          this._fetchData();
        }
      });
    });

    // Back to playlists button
    this.element.querySelector(".media-btn-back-playlists")?.addEventListener("click", () => {
      this.workspace.clearViewDetail();
      this._fetchData();
    });

    // Play all in playlist
    this.element.querySelector(".media-btn-pl-play")?.addEventListener("click", () => {
      if (this.activePlaylist?.items?.length > 0) {
        this.playback.playQueue(this.activePlaylist.items, 0);
      }
    });

    // Export M3U
    this.element.querySelector(".media-btn-pl-export")?.addEventListener("click", async () => {
      if (!this.activePlaylist) return;
      const m3uContent = await this.appClient.rpc("MediaRpc.exportPlaylistM3u", { id: this.activePlaylist.id });
      const blob = new Blob([m3uContent], { type: "application/x-mpegurl" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${this.activePlaylist.name.replace(/[^a-zA-Z0-9_-]/g, "_")}.m3u`;
      a.click();
      URL.revokeObjectURL(url);
    });

    // Delete Playlist
    this.element.querySelector(".media-btn-pl-delete")?.addEventListener("click", async () => {
      if (!this.activePlaylist) return;
      if (this.activePlaylist) {
        await this.appClient.rpc("MediaRpc.deletePlaylist", { id: this.activePlaylist.id });
        await this.workspace.refreshPlaylists?.();
        this.state.clearViewDetail();
      }
    });

    // Remove item
    this.element.querySelectorAll(".media-btn-remove-pl-item").forEach(btn => {
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const itemId = btn.getAttribute("data-item-id");
        this.activePlaylist = await this.appClient.rpc("MediaRpc.removePlaylistItem", {
          playlistId: this.activePlaylist.id,
          itemId
        });
        await this.workspace.refreshPlaylists?.();
        this._render();
        this._bind();
      });
    });

    // Single click track in playlist -> play queue
    this.element.querySelectorAll(".media-table-row").forEach(row => {
      row.addEventListener("click", (e) => {
        if (e.target.closest(".media-btn-remove-pl-item")) return;
        if (this.activePlaylist?.items?.length > 0) {
          this.playback.playQueue(this.activePlaylist.items, Number(row.dataset.sourceIndex));
        }
      });
    });
  }
}
