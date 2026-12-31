export class MediaSidebar {
  constructor({ workspaceState, workspaceController, appClient }) {
    this.state = workspaceState;
    this.controller = workspaceController;
    this.appClient = appClient;
    this.element = document.createElement("aside");
    this.element.className = "os-sidebar media-sidebar";
    this.playlists = [];
    this._render();
    this._bind();
    this.refreshPlaylists();
  }

  async refreshPlaylists() {
    if (!this.appClient?.rpc || this._destroyed) return;
    const request = this._request = (this._request || 0) + 1;
    try {
      const playlists = await this.appClient.rpc("MediaRpc.listPlaylists", {}) || [];
      if (this._destroyed || request !== this._request) return;
      this.playlists = playlists;
      this._renderPlaylistsSublist();
    } catch {}
  }

  _render() {
    this.element.innerHTML = `
      <div class="media-sidebar-nav">
        <div class="os-sidebar-section media-sidebar-section">
          <div class="os-sidebar-heading media-sidebar-heading" data-i18n="Discover">Discover</div>
          <button type="button" class="os-sidebar-item media-nav-item ${this.state.activeTab === "home" ? "active" : ""}" data-tab="home">
            <i class="bi bi-house-door-fill"></i>
            <span data-i18n="Home">Home</span>
          </button>
        </div>

        <div class="os-sidebar-section media-sidebar-section">
          <div class="os-sidebar-heading media-sidebar-heading" data-i18n="Library">Library</div>
          <button type="button" class="os-sidebar-item media-nav-item ${this.state.activeTab === "music" ? "active" : ""}" data-tab="music">
            <i class="bi bi-music-note-beamed"></i>
            <span data-i18n="Music">Music</span>
          </button>
          <button type="button" class="os-sidebar-item media-nav-item ${this.state.activeTab === "video" ? "active" : ""}" data-tab="video">
            <i class="bi bi-film"></i>
            <span data-i18n="Videos">Videos</span>
          </button>
          <button type="button" class="os-sidebar-item media-nav-item ${this.state.activeTab === "radio" ? "active" : ""}" data-tab="radio">
            <i class="bi bi-broadcast"></i>
            <span data-i18n="Internet Radio">Internet Radio</span>
          </button>
          <button type="button" class="os-sidebar-item media-nav-item ${this.state.activeTab === "playlists" ? "active" : ""}" data-tab="playlists">
            <i class="bi bi-collection-play-fill"></i>
            <span data-i18n="Playlists">Playlists</span>
          </button>
        </div>

        <div class="os-sidebar-section media-sidebar-section media-sidebar-playlists-section">
          <div class="os-sidebar-heading media-sidebar-heading media-sidebar-heading-action">
            <span data-i18n="My Playlists">My Playlists</span>
            <button type="button" class="media-btn-icon media-btn-add-pl" title="Create Playlist" data-i18n-title="Create Playlist">
              <i class="bi bi-plus-lg"></i>
            </button>
          </div>
          <div class="media-playlists-list"></div>
        </div>

        <div class="os-sidebar-section media-sidebar-section">
          <div class="os-sidebar-heading media-sidebar-heading" data-i18n="Active">Active</div>
          <button type="button" class="os-sidebar-item media-nav-item ${this.state.activeTab === "queue" ? "active" : ""}" data-tab="queue">
            <i class="bi bi-music-note-list"></i>
            <span data-i18n="Play Queue">Play Queue</span>
          </button>
        </div>
      </div>
    `;
  }

  _renderPlaylistsSublist() {
    const listEl = this.element.querySelector(".media-playlists-list");
    if (!listEl) return;

    if (this.playlists.length === 0) {
      listEl.innerHTML = `<div class="media-sidebar-empty" data-i18n="No playlists yet">No playlists yet</div>`;
      return;
    }

    listEl.replaceChildren();
    for (const pl of this.playlists) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "os-sidebar-item media-nav-item media-nav-playlist-item";
      btn.title = String(pl.name || "");
      btn.setAttribute("data-playlist-id", String(pl.id));
      const icon = document.createElement("i"); icon.className = "bi bi-music-player";
      const name = document.createElement("span"); name.className = "media-truncate"; name.textContent = String(pl.name || ""); name.dataset.i18nSkip = "";
      const count = document.createElement("span"); count.className = "os-sidebar-badge media-badge"; count.textContent = String(pl.itemCount || 0);
      btn.append(icon, name, count);
      btn.addEventListener("click", () => {
        this.controller.viewPlaylist(pl.id, pl.name || "");
      });
      listEl.appendChild(btn);
    }
  }

  destroy() { this._destroyed = true; this._request = (this._request || 0) + 1; }

  _bind() {
    this.element.addEventListener("click", (e) => {
      const navItem = e.target.closest(".media-nav-item[data-tab]");
      if (navItem) {
        const tab = navItem.getAttribute("data-tab");
        this.controller.navigateToTab(tab);
      }

      const addPlBtn = e.target.closest(".media-btn-add-pl");
      if (addPlBtn) {
        this.controller.openCreatePlaylistModal();
      }
    });
  }

  update() {
    const items = this.element.querySelectorAll(".media-nav-item[data-tab]");
    items.forEach(item => {
      const tab = item.getAttribute("data-tab");
      item.classList.toggle("active", tab === this.state.activeTab);
    });

    if (this.state.sidebarCollapsed) {
      this.element.classList.add("collapsed");
    } else {
      this.element.classList.remove("collapsed");
    }
  }
}
