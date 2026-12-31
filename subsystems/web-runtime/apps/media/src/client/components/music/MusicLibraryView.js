import { Logger } from "@appmage/app-sdk";
import { MediaContextMenu } from "../shell/MediaContextMenu.js";
import { MediaIncrementalList } from "../shell/MediaIncrementalList.js";
import { escapeMediaText as esc, filterMediaRecords, mediaImageHtml, nameMark, readAllMedia, readMediaRpc, songsOf } from "../../MediaSearch.js";

export class MusicLibraryView {
  t(key, values) { return (typeof window !== "undefined" && window.translationManager?.t) ? window.translationManager.t(key, values) : key; }
  /** Songs, albums and artists are drawn a part at a time. */
  get list() { return (this._list ||= new MediaIncrementalList({ t: (key, values) => this.t(key, values) })); }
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

  destroy() { this._destroyed = true; this._list?.detach(); this._unsubscribePlayback?.(); }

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

  _fetchActiveData() { return (this._loaded = this._load()); }

  /** Try again: goes on with the page that failed, or starts over when none had arrived. */
  _retry() { return this._rest?.all.length ? (this._loaded = this._load(this._rest)) : this._fetchActiveData(); }

  async _load(rest = null) {
    const request = this._request = (this._request || 0) + 1;
    this.loadError = null;
    this._rest = null;
    if (!rest) {
      this.isLoading = true;
      this._render();
    }

    const subtab = this.state.activeMusicSubtab;
    const search = this.state.searchQuery || undefined;

    const detail = this.state.viewDetailContext;
    const query = ["album", "artist"].includes(detail?.type) ? { kind: "songs", input: { ...this._songsOf(detail), search } }
      : { songs: { kind: "songs", input: { search } }, albums: { kind: "albums", input: { search } }, artists: { kind: "artists", input: { search } } }[subtab];
    try {
      if (!rest) this.list.reset();
      if (query) {
        const method = { songs: "MediaRpc.getSongs", albums: "MediaRpc.getAlbums", artists: "MediaRpc.getArtists" }[query.kind];
        let first = !rest;
        await readAllMedia((name, input) => readMediaRpc(this, request, name, input), method, query.input, (all, done) => {
          this[query.kind] = all;
          if (first && !done) this._show(); // the rest follows while the person already sees the first part
          else if (!first) this._updateCounts();
          first = false;
        }, rest);
        this.list.failed = false;
      } else if (subtab === "genres") {
        this.genres = filterMediaRecords(await readMediaRpc(this, request, "MediaRpc.getGenres", {}) || [], search, ["name"]);
      }
    } catch (err) {
      if (err.code === "STALE_VIEW") return;
      this.loadError = err.message;
      this._rest = err.rest || null;
      this.list.failed = true;
      if (this._rest && query) this[query.kind] = this._rest.all; // not what an earlier list left behind
      this.log.warn("Error fetching data:", err);
    } finally {
      if (this._destroyed || request !== this._request) return;
      // Everything arrived in one part, or the list was drawn already and must keep its scroll place.
      if (this.isLoading) this._show();
      else this._updateCounts();
    }
  }

  /** An album or artist as the server finds it, in the record's order. Two albums may have one name: the artist tells them apart. */
  _songsOf({ type, name, artist }) {
    return songsOf(type, name, artist);
  }

  /** The library's words for "not known" are kept as they are in the data and translated only here. */
  _name(value) { return !value || value === "Unknown" ? this.t("Unknown") : value === "Unknown Artist" || value === "Unknown Album" ? this.t(value) : value; }

  _show() {
    this.isLoading = false;
    this._render();
    this._bind();
    this._updateActiveRowHighlight();
  }

  _updateCounts() {
    this._list?.update(this.element);
    const meta = this.element?.querySelector?.(".media-detail-meta");
    if (meta) meta.textContent = this._detailMeta(this.state.viewDetailContext);
  }

  _detailMeta(detail) { return `${detail?.artist ? `${detail.artist} • ` : ""}${this.t("{count} tracks", { count: this.songs.length })}`; }

  /** Plays the list on screen from `index` (shuffled: from any title): all of it, also when its last pages are still on their way. */
  async _playList(index, { shuffle = false } = {}) {
    const request = this._request;
    await this._loaded;
    if (request !== this._request || this.songs.length === 0) return;
    if (shuffle) this.playback.state.setShuffle(true);
    await this.playback.playQueue(this.songs, shuffle ? Math.floor(Math.random() * this.songs.length) : index);
  }

  /** What the list on screen holds, how one part of it is drawn, and where. */
  _listed() {
    const subtab = this.state.activeMusicSubtab;
    if (["album", "artist"].includes(this.state.viewDetailContext?.type) || subtab === "songs") return { items: this.songs, html: (items, from) => this._songRows(items, from), into: ".media-songs-tbody" };
    if (subtab === "albums") return { items: this.albums, html: (items) => this._albumCards(items), into: ".media-grid-albums" };
    if (subtab === "artists") return { items: this.artists, html: (items) => this._artistCards(items), into: ".media-grid-artists" };
    return null;
  }

  _appendItems(from, to) {
    const listed = this._listed();
    const host = listed && this.element.querySelector(listed.into);
    if (!host) return;
    const part = document.createElement("template");
    part.innerHTML = listed.html(listed.items.slice(from, to), from);
    this._bindItems(part.content);
    host.append(part.content);
    this._updateActiveRowHighlight();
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
          <div class="media-detail-tag">${esc(detail.type === "album" ? this.t("ALBUM") : this.t("ARTIST"))}</div>
          <h1 class="media-detail-title" ${nameMark(detail.name)}>${esc(this._name(detail.name))}</h1>
          <div class="media-detail-meta">${esc(this._detailMeta(detail))}</div>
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
    if (songList.length === 0 && this.list.failed) return /* html-ok: escaped fixed texts */ this.list.footerHtml(0);
    if (songList.length === 0) {
      return `
        <div class="media-empty-view">
          <i class="bi bi-music-note-beamed"></i>
          <h3 data-i18n="No songs found in library">No songs found in library</h3>
          <p data-i18n="Scan your ~/Music directory or open a media stream URL.">Scan your ~/Music directory or open a media stream URL.</p>
        </div>
      `;
    }

    return `
      <table class="media-table">
        <thead>
          <tr>
            <th style="width: 64px">#</th>
            <th data-i18n="Title">Title</th>
            <th data-i18n="Artist">Artist</th>
            <th data-i18n="Album">Album</th>
            <th style="width: 80px; text-align: end" data-i18n="Duration">Duration</th>
            <th style="width: 40px"></th>
          </tr>
        </thead>
        <tbody class="media-songs-tbody">
          ${this._songRows(songList.slice(0, this.list.shown), 0)}
        </tbody>
      </table>
      ${/* html-ok: numbers and escaped fixed texts */ this.list.footerHtml(songList.length)}
    `;
  }

  _songRows(songs, from) {
    const cur = this.playback.state.currentTrack;
    const isPlaying = this.playback.state.status === "playing";
    return songs.map((s, position) => {
      const idx = from + position;
      const isCurrent = (cur?.id && cur.id === s.id) || (cur?.sourceUri && cur.sourceUri === s.resource_path);
      return `
        <tr class="media-table-row ${isCurrent ? "media-row-active" : ""}" data-id="${esc(s.id)}" data-path="${esc(s.resource_path)}" data-index="${esc(idx)}" data-song="${esc(JSON.stringify(s))}">
          <td class="media-row-num">
            ${isCurrent ? `
              <span class="media-row-playing-icon"><i class="bi ${isPlaying ? "bi-soundwave" : "bi-pause-fill"}"></i></span>
            ` : ""}
            <span class="media-row-index"${isCurrent ? ' style="display: none"' : ""}>${Number(idx + 1)}</span>
            <button type="button" class="media-btn-icon media-btn-row-play" title="Play" data-i18n-title="Play">
              <i class="bi ${isCurrent && isPlaying ? "bi-pause-fill" : "bi-play-fill"}"></i>
            </button>
          </td>
          <td class="media-row-title">
            <div class="media-truncate" title="${esc(s.title)}" data-i18n-skip>${esc(s.title)}</div>
          </td>
          <td class="media-row-artist">
            <div class="media-truncate" title="${esc(this._name(s.artist))}" ${nameMark(s.artist)}>${esc(this._name(s.artist))}</div>
          </td>
          <td class="media-row-album">
            <div class="media-truncate" title="${esc(this._name(s.album))}" ${nameMark(s.album)}>${esc(this._name(s.album))}</div>
          </td>
          <td class="media-row-dur" style="text-align: end">${this._formatTime(s.duration)}</td>
          <td class="media-row-actions">
            <button type="button" class="media-btn-icon media-btn-row-menu" title="Actions" data-i18n-title="Actions">
              <i class="bi bi-three-dots-vertical"></i>
            </button>
          </td>
        </tr>
      `;
    }).join("");
  }

  _albumCards(albums) {
    return albums.map(alb => `
      <div class="media-album-card" data-album="${esc(alb.album)}" data-artist="${esc(alb.artist)}">
        <div class="media-album-art">
          ${mediaImageHtml(alb.artwork_uri, { alt: alb.album }) || `<i class="bi bi-disc"></i>`}
          <button type="button" class="media-play-overlay-btn" title="Play Album" data-i18n-title="Play Album"><i class="bi bi-play-fill"></i></button>
        </div>
        <div class="media-card-body">
          <div class="media-card-title media-truncate" ${nameMark(alb.album)}>${esc(this._name(alb.album))}</div>
          <div class="media-card-subtitle media-truncate"><span ${nameMark(alb.artist)}>${esc(!alb.artist || alb.artist === "Unknown Artist" ? this.t("Various") : alb.artist)}</span> • ${esc(this.t("{count} tracks", { count: Number(alb.track_count) || 0 }))}</div>
        </div>
      </div>
    `).join("");
  }

  _renderAlbums() {
    if (this.albums.length === 0 && this.list.failed) return /* html-ok: escaped fixed texts */ this.list.footerHtml(0);
    if (this.albums.length === 0) {
      return `<div class="media-empty-view"><i class="bi bi-disc"></i><h3 data-i18n="No albums found">No albums found</h3></div>`;
    }
    return `
      <div class="media-card-grid media-grid-albums">
        ${this._albumCards(this.albums.slice(0, this.list.shown))}
      </div>
      ${/* html-ok: numbers and escaped fixed texts */ this.list.footerHtml(this.albums.length)}
    `;
  }

  _artistCards(artists) {
    return artists.map(art => `
      <div class="media-artist-card" data-artist="${esc(art.name)}">
        <div class="media-artist-avatar">
          <i class="bi bi-person-fill"></i>
          <button type="button" class="media-play-overlay-btn" title="Play Artist" data-i18n-title="Play Artist"><i class="bi bi-play-fill"></i></button>
        </div>
        <div class="media-card-body" style="text-align: center">
          <div class="media-card-title media-truncate" ${nameMark(art.name)}>${esc(this._name(art.name))}</div>
          <div class="media-card-subtitle">${esc(this.t("{count} albums", { count: Number(art.album_count) || 0 }))} • ${esc(this.t("{count} songs", { count: Number(art.track_count) || 0 }))}</div>
        </div>
      </div>
    `).join("");
  }

  _renderArtists() {
    if (this.artists.length === 0 && this.list.failed) return /* html-ok: escaped fixed texts */ this.list.footerHtml(0);
    if (this.artists.length === 0) {
      return `<div class="media-empty-view"><i class="bi bi-person"></i><h3 data-i18n="No artists found">No artists found</h3></div>`;
    }
    return `
      <div class="media-card-grid media-grid-artists">
        ${this._artistCards(this.artists.slice(0, this.list.shown))}
      </div>
      ${/* html-ok: numbers and escaped fixed texts */ this.list.footerHtml(this.artists.length)}
    `;
  }

  _renderGenres() {
    if (this.list.failed) return /* html-ok: escaped fixed texts */ this.list.footerHtml(0);
    if (this.genres.length === 0) {
      return `<div class="media-empty-view"><i class="bi bi-tag"></i><h3 data-i18n="No genres found">No genres found</h3></div>`;
    }
    return `
      <div class="media-genres-grid">
        ${this.genres.map(g => `
          <div class="media-genre-card" data-genre="${esc(g.name)}">
            <div class="media-genre-name" ${nameMark(g.name)}>${esc(g.name === "General" ? this.t("General") : g.name)}</div>
            <div class="media-genre-count">${esc(this.t("{count} tracks", { count: Number(g.track_count) || 0 }))}</div>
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
      void this._playList(0);
    });

    this.element.querySelector(".media-btn-shuffle-all")?.addEventListener("click", () => {
      void this._playList(0, { shuffle: true });
    });

    this._bindItems(this.element);
    const listed = this._listed();
    if (listed || this.list.failed) this.list.attach(this.element, { total: () => this._listed()?.items.length || 0, append: (from, to) => this._appendItems(from, to), retry: () => this._retry() });

    // Genre clicks
    this.element.querySelectorAll(".media-genre-card").forEach(card => {
      card.addEventListener("click", () => this._playAll(songsOf("genre", card.getAttribute("data-genre"))));
    });
  }

  /** Every song of an album, artist or genre, however many there are. */
  async _playAll(input) {
    try {
      const songs = await readAllMedia((method, params) => this.appClient.rpc(method, params), "MediaRpc.getSongs", input);
      if (songs.length > 0) await this.playback.playQueue(songs, 0);
    } catch (error) { this.log.warn("Songs could not be loaded for playing", error); }
  }

  /** The rows and cards inside `root`: the whole view, or the part just drawn. */
  _bindItems(root) {
    // Song row clicks and Context Menu
    root.querySelectorAll(".media-table-row").forEach(row => {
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
            void this._playList(idx);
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
    root.querySelectorAll(".media-album-card").forEach(card => {
      card.addEventListener("click", (e) => {
        const album = card.getAttribute("data-album");
        const artist = card.getAttribute("data-artist");
        if (e.target.closest(".media-play-overlay-btn")) {
          this._playAll(this._songsOf({ type: "album", name: album, artist }));
          return;
        }
        this.workspace.viewAlbum(album, artist);
        this._fetchActiveData();
      });
    });

    // Artist card clicks
    root.querySelectorAll(".media-artist-card").forEach(card => {
      card.addEventListener("click", (e) => {
        const artist = card.getAttribute("data-artist");
        if (e.target.closest(".media-play-overlay-btn")) {
          this._playAll(this._songsOf({ type: "artist", name: artist }));
          return;
        }
        this.workspace.viewArtist(artist);
        this._fetchActiveData();
      });
    });
  }
}
