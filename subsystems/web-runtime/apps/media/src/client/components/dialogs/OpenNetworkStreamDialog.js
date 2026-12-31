import { escapeMediaText as esc, mediaText as t } from "../../MediaSearch.js";

export class OpenNetworkStreamDialog {
  constructor({ workspaceState, playbackController, appClient }) {
    this.state = workspaceState;
    this.playback = playbackController;
    this.appClient = appClient;
    this.element = document.createElement("div");
    this.element.className = "media-modal-backdrop";
    this._render();
    this._bind();
  }

  _render() {
    this.element.innerHTML = `
      <div class="media-modal-box" role="dialog" aria-modal="true">
        <div class="media-modal-header">
          <h3 class="media-modal-title"><i class="bi bi-link-45deg"></i> ${esc(t("Open Network Stream"))}</h3>
          <button type="button" class="media-btn-icon media-modal-close" title="Close" data-i18n-title="Close"><i class="bi bi-x-lg"></i></button>
        </div>
        <div class="media-modal-body">
          <p class="media-modal-desc" data-i18n="Enter an HTTP, HTTPS, or HLS (.m3u8) audio/video streaming URL or online playlist:">Enter an HTTP, HTTPS, or HLS (.m3u8) audio/video streaming URL or online playlist:</p>
          <input type="url" class="media-modal-input media-input-stream-url" placeholder="https://example.com/live/stream.m3u8" autofocus>
          <p class="media-form-status" role="alert"></p>
        </div>
        <div class="media-modal-footer">
          <button type="button" class="media-btn media-btn-ghost media-modal-cancel" data-i18n="Cancel">Cancel</button>
          <button type="button" class="media-btn media-btn-primary media-modal-play">
            <i class="bi bi-play-fill"></i>
            <span data-i18n="Play Stream">Play Stream</span>
          </button>
        </div>
      </div>
    `;
  }

  _bind() {
    const input = this.element.querySelector(".media-input-stream-url");
    const playBtn = this.element.querySelector(".media-modal-play");
    const cancelBtn = this.element.querySelector(".media-modal-cancel");
    const closeBtn = this.element.querySelector(".media-modal-close");

    const doPlay = () => {
      const url = input.value.trim();
      if (url) {
        this.playback.playTrack(url);
        this.state.closeModal();
      }
    };

    playBtn?.addEventListener("click", doPlay);
    input?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") doPlay();
      if (e.key === "Escape") this.state.closeModal();
    });

    cancelBtn?.addEventListener("click", () => this.state.closeModal());
    closeBtn?.addEventListener("click", () => this.state.closeModal());
  }
}

export class AddRadioStationDialog {
  constructor({ workspaceState, workspaceController, appClient }) {
    this.state = workspaceState;
    this.workspace = workspaceController;
    this.appClient = appClient;
    this.element = document.createElement("div");
    this.element.className = "media-modal-backdrop";
    this._render();
    this._bind();
  }

  _render() {
    this.element.innerHTML = `
      <div class="media-modal-box" role="dialog" aria-modal="true">
        <div class="media-modal-header">
          <h3 class="media-modal-title"><i class="bi bi-broadcast-pin"></i> ${esc(t("Add Custom Radio Station"))}</h3>
          <button type="button" class="media-btn-icon media-modal-close" title="Close" data-i18n-title="Close"><i class="bi bi-x-lg"></i></button>
        </div>
        <div class="media-modal-body">
          <div class="media-form-group">
            <label data-i18n="Station Name">Station Name</label>
            <input type="text" class="media-modal-input media-input-radio-name" placeholder="e.g. My Favorite Radio" data-i18n-placeholder="e.g. My Favorite Radio" required autofocus>
          </div>
          <div class="media-form-group">
            <label data-i18n="Stream URL (Icecast / Shoutcast / Direct audio stream)">Stream URL (Icecast / Shoutcast / Direct audio stream)</label>
            <input type="url" class="media-modal-input media-input-radio-url" placeholder="https://stream.example.com/radio.mp3" required>
          </div>
          <div class="media-form-group">
            <label data-i18n="Genre / Tag (optional)">Genre / Tag (optional)</label>
            <input type="text" class="media-modal-input media-input-radio-genre" placeholder="e.g. Jazz, Rock, News" data-i18n-placeholder="e.g. Jazz, Rock, News">
          </div>
          <p class="media-form-status" role="alert"></p>
        </div>
        <div class="media-modal-footer">
          <button type="button" class="media-btn media-btn-ghost media-modal-cancel" data-i18n="Cancel">Cancel</button>
          <button type="button" class="media-btn media-btn-primary media-modal-save">
            <i class="bi bi-check-lg"></i>
            <span data-i18n="Add Station">Add Station</span>
          </button>
        </div>
      </div>
    `;
  }

  _bind() {
    const nameInput = this.element.querySelector(".media-input-radio-name");
    const urlInput = this.element.querySelector(".media-input-radio-url");
    const genreInput = this.element.querySelector(".media-input-radio-genre");
    const saveBtn = this.element.querySelector(".media-modal-save");
    const cancelBtn = this.element.querySelector(".media-modal-cancel");
    const closeBtn = this.element.querySelector(".media-modal-close");

    const doSave = async () => {
      const name = nameInput.value.trim();
      const url = urlInput.value.trim();
      const genre = genreInput.value.trim();

      if (!name || !url) return;

      try { await this.appClient.rpc("MediaRpc.addManualStation", { name, url, genre }); }
      catch { this.element.querySelector(".media-form-status").textContent = t("The station could not be added. Check the address, then try again."); return; }
      this.state.closeModal();
      await this.workspace?.refreshView?.();
    };

    saveBtn?.addEventListener("click", doSave);
    for (const input of [nameInput, urlInput, genreInput]) input?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") doSave();
      if (e.key === "Escape") this.state.closeModal();
    });
    cancelBtn?.addEventListener("click", () => this.state.closeModal());
    closeBtn?.addEventListener("click", () => this.state.closeModal());
  }
}

export class CreatePlaylistDialog {
  constructor({ workspaceState, workspaceController, appClient }) {
    this.state = workspaceState;
    this.workspace = workspaceController;
    this.appClient = appClient;
    this.element = document.createElement("div");
    this.element.className = "media-modal-backdrop";
    this._render();
    this._bind();
  }

  _render() {
    this.element.innerHTML = `
      <div class="media-modal-box" role="dialog" aria-modal="true">
        <div class="media-modal-header">
          <h3 class="media-modal-title"><i class="bi bi-plus-square"></i> ${esc(t("New Playlist"))}</h3>
          <button type="button" class="media-btn-icon media-modal-close" title="Close" data-i18n-title="Close"><i class="bi bi-x-lg"></i></button>
        </div>
        <div class="media-modal-body">
          <div class="media-form-group">
            <label data-i18n="Playlist Name">Playlist Name</label>
            <input type="text" class="media-modal-input media-input-pl-name" placeholder="e.g. Chill Vibes, Workout Mix" data-i18n-placeholder="e.g. Chill Vibes, Workout Mix" required autofocus>
          </div>
          <div class="media-form-group">
            <label data-i18n="Description (optional)">Description (optional)</label>
            <input type="text" class="media-modal-input media-input-pl-desc" placeholder="Brief description" data-i18n-placeholder="Brief description">
          </div>
          <p class="media-form-status" role="alert"></p>
        </div>
        <div class="media-modal-footer">
          <button type="button" class="media-btn media-btn-ghost media-modal-cancel" data-i18n="Cancel">Cancel</button>
          <button type="button" class="media-btn media-btn-primary media-modal-save">
            <i class="bi bi-check-lg"></i>
            <span data-i18n="Create Playlist">Create Playlist</span>
          </button>
        </div>
      </div>
    `;
  }

  _bind() {
    const nameInput = this.element.querySelector(".media-input-pl-name");
    const descInput = this.element.querySelector(".media-input-pl-desc");
    const saveBtn = this.element.querySelector(".media-modal-save");
    const cancelBtn = this.element.querySelector(".media-modal-cancel");
    const closeBtn = this.element.querySelector(".media-modal-close");

    const doSave = async () => {
      const name = nameInput.value.trim();
      const description = descInput.value.trim();
      if (!name) return;

      let pl;
      try { pl = await this.appClient.rpc("MediaRpc.createPlaylist", { name, description }); }
      catch { this.element.querySelector(".media-form-status").textContent = t("The playlist could not be created. Try again."); return; }
      await this.workspace.refreshPlaylists?.();
      this.state.closeModal();
      if (pl?.id) {
        this.workspace.viewPlaylist(pl.id, pl.name);
      }
    };

    saveBtn?.addEventListener("click", doSave);
    nameInput?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") doSave();
      if (e.key === "Escape") this.state.closeModal();
    });

    cancelBtn?.addEventListener("click", () => this.state.closeModal());
    closeBtn?.addEventListener("click", () => this.state.closeModal());
  }
}
