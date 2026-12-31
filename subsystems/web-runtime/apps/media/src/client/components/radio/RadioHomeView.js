import { Logger } from "@appmage/app-sdk";
import { escapeMediaText, escapeMediaText as esc, listProblemHtml, mediaImageHtml, readMediaRpc } from "../../MediaSearch.js";

const tr = (key, values) => globalThis.translationManager?.t(key, values) ?? key;

export class RadioHomeView {
  get log() { return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger(this.constructor.name) : new Logger(this.constructor.name)); }
  constructor({ workspaceState, workspaceController, playbackController, appClient }) {
    this.state = workspaceState;
    this.workspace = workspaceController;
    this.playback = playbackController;
    this.appClient = appClient;

    this.element = document.createElement("div");
    this.element.className = "media-view media-radio-view";
    this.radioData = {
      popular: [],
      trending: [],
      local: [],
      favorites: []
    };
    this.categories = {
      tags: [
        { name: "pop", stationcount: 6200 },
        { name: "rock", stationcount: 5100 },
        { name: "electronic", stationcount: 4300 },
        { name: "dance", stationcount: 3900 },
        { name: "news", stationcount: 3400 },
        { name: "jazz", stationcount: 2900 },
        { name: "classical", stationcount: 2500 },
        { name: "ambient", stationcount: 1800 },
        { name: "chillout", stationcount: 1600 },
        { name: "hiphop", stationcount: 1400 },
        { name: "indie", stationcount: 1200 },
        { name: "metal", stationcount: 980 }
      ],
      countries: [
        { name: "United States", iso_3166_1: "US", stationcount: 4500 },
        { name: "Germany", iso_3166_1: "DE", stationcount: 3200 },
        { name: "United Kingdom", iso_3166_1: "GB", stationcount: 2800 },
        { name: "France", iso_3166_1: "FR", stationcount: 2100 },
        { name: "Canada", iso_3166_1: "CA", stationcount: 1400 },
        { name: "India", iso_3166_1: "IN", stationcount: 1100 }
      ]
    };
    this.categoryStations = [];
    this.activeCategoryFilter = null;
    this.isLoading = false;

    this._render();
    this._bind();
    const { radioCategory } = this.state;
    this.state.radioCategory = null;
    this.ready = radioCategory ? this._openCategory(radioCategory) : this._fetchData();
    this._subscribePlayback();
  }

  _subscribePlayback() {
    this._unsubscribePlayback = this.playback.state.subscribeState(() => {
      this.updatePlaybackState(this.playback.state);
    });
  }

  async _fetchData() {
    const request = this._request = (this._request || 0) + 1;
    this.loadError = null;
    this.isLoading = true;
    try {
      const subtab = this.state.activeRadioSubtab;
      if (this.state.searchQuery) {
        const results = await readMediaRpc(this, request, "MediaRpc.searchRadio", { name: this.state.searchQuery, limit: 60 });
        this.radioData = { searchResults: results || [], popular: [], trending: [], local: [], favorites: [] };
      } else if (subtab === "explore" || subtab === "favorites") {
        if (this.appClient?.rpc) {
          const res = await readMediaRpc(this, request, "MediaRpc.getRadioHome", { locale: navigator.language || "en-US" });
          if (res) {
            this.radioData = {
              popular: Array.isArray(res.popular) ? res.popular : [],
              trending: Array.isArray(res.trending) ? res.trending : [],
              local: Array.isArray(res.local) ? res.local : [],
              favorites: Array.isArray(res.favorites) ? res.favorites : []
            };
          }
        }
      } else if (subtab === "categories") {
        if (this.appClient?.rpc) {
          const res = await readMediaRpc(this, request, "MediaRpc.getRadioCategories", {});
          if (res) this.categories = res;
        }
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

  /** The stations of one genre or country. Going back or on to another one leaves a late answer behind. */
  async _openCategory(filter) {
    const request = this._request = (this._request || 0) + 1;
    this.loadError = null;
    this.activeCategoryFilter = filter;
    this.categoryStations = [];
    this.isLoading = true;
    this._render();
    this._bind();
    try {
      this.categoryStations = await readMediaRpc(this, request, "MediaRpc.getRadioStations", { type: filter.type, value: filter.value, limit: 40 }) || [];
    } catch (err) {
      if (err.code === "STALE_VIEW") return;
      this.log.warn("Stations of a category could not be loaded", { type: filter.type, error: err?.message });
      this.loadError = err.message;
    }
    if (this._destroyed || request !== this._request) return;
    this.isLoading = false;
    this._render();
    this._bind();
  }

  destroy() { this._destroyed = true; this._unsubscribePlayback?.(); }

  _render() {
    const subtab = this.state.activeRadioSubtab;

    this.element.innerHTML = `
      <div class="media-subtab-bar">
        <div class="media-subtabs">
          <button type="button" class="media-subtab ${!this.state.searchQuery && subtab === "explore" ? "active" : ""}" data-subtab="explore" data-i18n="Explore">Explore</button>
          <button type="button" class="media-subtab ${!this.state.searchQuery && subtab === "favorites" ? "active" : ""}" data-subtab="favorites" data-i18n="Favorites">Favorites</button>
          <button type="button" class="media-subtab ${!this.state.searchQuery && subtab === "categories" ? "active" : ""}" data-subtab="categories" data-i18n="Browse Catalog">Browse Catalog</button>
        </div>
        <button type="button" class="media-btn media-btn-ghost media-btn-add-custom-station">
          <i class="bi bi-plus-circle"></i>
          <span data-i18n="Add Custom Stream">Add Custom Stream</span>
        </button>
      </div>

      <p class="media-view-status" role="status"></p>
      <div class="media-radio-content">
        ${
          this.state.searchQuery ? this._renderExplore() :
          (subtab === "favorites" ? this._renderFavorites() :
          (subtab === "categories" ? this._renderCategories() :
          this._renderExplore()))
        }
      </div>
    `;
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

  _renderExplore() {
    const { popular = [], trending = [], local = [], searchResults = [] } = this.radioData || {};

    if (this.state.searchQuery) {
      if (this.loadError) return listProblemHtml();
      return `
        <div class="media-section">
          <h2 class="media-section-title"><i class="bi bi-search"></i> ${esc(tr("Results for “{query}” ({count})", { query: this.state.searchQuery, count: searchResults.length }))}</h2>
          ${this._renderStationGrid(searchResults)}
        </div>
      `;
    }
    if (this.loadError) return listProblemHtml();

    return `
      <div class="media-home-scroll">
        ${local.length > 0 ? `
          <div class="media-section">
            <div class="media-section-header">
              <h2 class="media-section-title"><i class="bi bi-geo-alt-fill" style="color: var(--os-success);"></i> ${tr("Stations in Your Region")}</h2>
            </div>
            ${this._renderStationGrid(local.slice(0, 12))}
          </div>
        ` : ""}

        <div class="media-section">
          <div class="media-section-header">
            <h2 class="media-section-title"><i class="bi bi-star-fill" style="color: var(--os-warning);"></i> ${tr("Most Popular Worldwide")}</h2>
          </div>
          ${this._renderStationGrid(popular.slice(0, 12))}
        </div>

        <div class="media-section">
          <div class="media-section-header">
            <h2 class="media-section-title"><i class="bi bi-fire" style="color: var(--os-danger);"></i> ${tr("Trending Now")}</h2>
          </div>
          ${this._renderStationGrid(trending.slice(0, 12))}
        </div>
      </div>
    `;
  }

  _renderFavorites() {
    const favorites = this.radioData?.favorites || [];
    if (this.loadError) return listProblemHtml();
    if (favorites.length === 0) {
      return `
        <div class="media-empty-view">
          <i class="bi bi-heart"></i>
          <h3 data-i18n="No favorite radio stations">No favorite radio stations</h3>
          <p data-i18n="Click the heart icon on any station card to save it for quick access.">Click the heart icon on any station card to save it for quick access.</p>
        </div>
      `;
    }
    return `
      <div class="media-section">
        <div class="media-section-header">
          <h2 class="media-section-title"><i class="bi bi-heart-fill" style="color: #ec4899"></i> ${tr("Your Favorite Stations ({count})", { count: favorites.length })}</h2>
        </div>
        ${this._renderStationGrid(favorites, true)}
      </div>
    `;
  }

  _renderCategories() {
    if (this.activeCategoryFilter) {
      return `
        <div class="media-detail-header">
          <button type="button" class="media-btn-icon media-btn-cat-back" title="Back to catalog" data-i18n-title="Back to catalog"><i class="bi bi-arrow-left"></i></button>
          <div class="media-detail-info">
            <h2 class="media-detail-title" data-i18n-skip>${esc(this.activeCategoryFilter.name)}</h2>
            <div class="media-detail-meta">${esc(this.isLoading ? tr("Fetching stations...") : tr("{count} live stations", { count: this.categoryStations.length }))}</div>
          </div>
        </div>
        <div class="media-section">
          ${this.isLoading ? `
            <div class="media-loading-state">
              <div class="media-spinner"></div>
              <span data-i18n="Connecting to worldwide radio stations...">Connecting to worldwide radio stations...</span>
            </div>
          ` : this._renderStationGrid(this.categoryStations)}
        </div>
      `;
    }

    const { countries = [], tags = [] } = this.categories || {};

    return `
      <div class="media-home-scroll">
        <div class="media-section">
          <div class="media-section-header">
            <h2 class="media-section-title"><i class="bi bi-tags-fill" style="color: var(--os-accent);"></i> ${esc(tr("Popular Genres & Tags"))}</h2>
          </div>
          <div class="media-tags-cloud">
            ${tags.map(t => {
              const count = typeof t.stationcount === "number" && t.stationcount > 0 ? `<span class="media-tag-count">${esc(t.stationcount.toLocaleString())}</span>` : "";
              return `
                <button type="button" class="media-tag-pill" data-type="tag" data-val="${esc(t.name)}">
                  <span data-i18n-skip>${esc(t.name)}</span> ${count}
                </button>
              `;
            }).join("")}
          </div>
        </div>

        <div class="media-section">
          <div class="media-section-header">
            <h2 class="media-section-title"><i class="bi bi-globe" style="color: #06b6d4;"></i> ${esc(tr("Browse by Country"))}</h2>
          </div>
          <div class="media-tags-cloud">
            ${countries.map(c => {
              const count = typeof c.stationcount === "number" && c.stationcount > 0 ? `<span class="media-tag-count">${esc(c.stationcount.toLocaleString())}</span>` : "";
              return `
                <button type="button" class="media-tag-pill" data-type="country" data-val="${esc(c.iso_3166_1 || c.name)}">
                  <span data-i18n-skip>${esc(c.name)}</span> ${count}
                </button>
              `;
            }).join("")}
          </div>
        </div>
      </div>
    `;
  }

  _renderStationGrid(stations, isFavoritesView = false) {
    if (this.loadError) return listProblemHtml();
    if (!stations || stations.length === 0) {
      return `
        <div class="media-empty-view">
          <i class="bi bi-broadcast"></i>
          <p data-i18n="No radio stations found.">No radio stations found.</p>
        </div>
      `;
    }

    const cur = this.playback.state.currentTrack;
    const isPlaying = this.playback.state.status === "playing" || this.playback.state.status === "loading";

    return `
      <div class="media-card-grid media-grid-radio">
        ${stations.map(st => {
          const isCurrent = this._isStationCurrent(cur, st);
          return `
            <div class="media-radio-card ${isCurrent ? "media-card-active" : ""}" data-station="${esc(JSON.stringify(st))}">
              <div class="media-radio-art">
                ${this._renderRadioArt(st)}
                <button type="button" class="media-play-overlay-btn" title="Tune In" data-i18n-title="Tune In">
                  <i class="bi ${isCurrent && isPlaying ? "bi-pause-fill" : "bi-play-fill"}"></i>
                </button>
                <button type="button" class="media-btn-icon media-btn-fav ${st.isFavorite || isFavoritesView ? "active" : ""}" data-uuid="${esc(st.stationuuid)}" title="Favorite" data-i18n-title="Favorite">
                  <i class="bi ${st.isFavorite || isFavoritesView ? "bi-heart-fill" : "bi-heart"}"></i>
                </button>
              </div>
              <div class="media-card-body">
                <div class="media-card-title media-truncate" title="${esc(st.name)}" data-i18n-skip>${esc(st.name)}</div>
                <div class="media-card-subtitle media-truncate" title="${esc(st.country || tr("Global"))} • ${esc(st.codec || "MP3")}">${esc(st.country || tr("Global"))} • ${esc(st.codec || "MP3")}</div>
              </div>
            </div>
          `;
        }).join("")}
      </div>
    `;
  }

  _bind() {
    this.element.querySelectorAll(".media-subtab").forEach(tab => {
      tab.addEventListener("click", () => {
        const sub = tab.getAttribute("data-subtab");
        this.activeCategoryFilter = null;
        this.state.setRadioSubtab(sub);
        this._render();
        this._bind();
        this._fetchData();
      });
    });

    this.element.querySelectorAll(".media-radio-card").forEach(card => {
      card.addEventListener("click", (e) => {
        if (e.target.closest(".media-btn-fav")) return;
        try {
          const raw = card.getAttribute("data-station");
          if (raw) {
            const station = JSON.parse(raw);
            const cur = this.playback.state.currentTrack;
            if (this._isStationCurrent(cur, station)) {
              if (this.playback.state.status === "playing") {
                this.playback.pause();
              } else {
                this.playback.playTrack(station);
              }
            } else {
              this.playback.playTrack(station);
            }
          }
        } catch (err) {
          this.log.error("Failed to parse radio card:", err);
        }
      });
    });

    this.element.querySelectorAll(".media-btn-fav").forEach(btn => {
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const card = btn.closest(".media-radio-card");
        const raw = card?.getAttribute("data-station");
        if (!raw || !this.appClient?.rpc) return;

        try {
          const station = JSON.parse(raw);
          const isFav = btn.classList.contains("active");
          if (!this.radioData) this.radioData = { favorites: [], popular: [], trending: [] };
          if (!this.radioData.favorites) this.radioData.favorites = [];

          if (isFav) {
            await this.appClient.rpc("MediaRpc.removeRadioFavorite", { stationuuid: station.stationuuid });
            btn.classList.remove("active");
            btn.innerHTML = `<i class="bi bi-heart"></i>`;
            station.isFavorite = false;
            this.radioData.favorites = this.radioData.favorites.filter(s => s.stationuuid !== station.stationuuid);
          } else {
            await this.appClient.rpc("MediaRpc.addRadioFavorite", { station });
            btn.classList.add("active");
            btn.innerHTML = `<i class="bi bi-heart-fill"></i>`;
            station.isFavorite = true;
            if (!this.radioData.favorites.some(s => s.stationuuid === station.stationuuid)) {
              this.radioData.favorites.unshift(station);
            }
          }
        } catch (err) {
          this.log.warn("Favorite could not be changed", { error: err?.message });
          const status = this.element.querySelector(".media-view-status");
          if (status) status.textContent = tr("Your favorites could not be changed. Try again.");
        }
      });
    });

    this.element.querySelectorAll("[data-type='tag'], [data-type='country']").forEach(btn => btn.addEventListener("click", () => {
      const { type, val: value } = btn.dataset;
      this.ready = this._openCategory({ type, name: type === "tag" ? `#${value}` : value, value });
    }));

    this.element.querySelector(".media-btn-view-retry")?.addEventListener("click", () => {
      const filter = this.activeCategoryFilter;
      if (filter) { this.ready = this._openCategory(filter); return; }
      this.ready = this._fetchData();
      this._render();
      this._bind();
    });

    this.element.querySelector(".media-btn-cat-back")?.addEventListener("click", () => {
      this.activeCategoryFilter = null;
      this.ready = this._fetchData();
      this._render();
      this._bind();
    });

    this.element.querySelector(".media-btn-add-custom-station")?.addEventListener("click", () => {
      this.workspace.openAddRadioModal();
    });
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
  }
}
