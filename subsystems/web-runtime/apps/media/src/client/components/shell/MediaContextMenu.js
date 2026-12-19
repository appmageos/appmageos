import { Logger } from "@appmage/app-sdk";
import { escapeMediaText as esc } from "../../MediaSearch.js";
export function localMediaPath(item) {
  const candidate = item?.resource_path || item?.sourceUri;
  if (typeof candidate !== "string") return null;
  if (candidate.startsWith("/")) return candidate;
  if (!candidate.startsWith("file:///")) return null;
  try {
    const uri = new URL(candidate);
    return uri.host ? null : decodeURIComponent(uri.pathname);
  } catch {
    return null;
  }
}

export class MediaContextMenu {
  get log() { return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger(this.constructor.name) : new Logger(this.constructor.name)); }
  static activeMenu = null;

  static show({ x, y, item, playbackController, queueController, workspaceController, appClient }) {
    this.close();

    const menu = document.createElement("div");
    menu.className = "media-context-menu";
    menu.style.position = "fixed";
    menu.style.zIndex = "99999";
    menu.style.left = `${Math.min(x, window.innerWidth - 220)}px`;
    menu.style.top = `${Math.min(y, window.innerHeight - 300)}px`;

    const isVideo = item.kind === "video";
    const isRadio = item.sourceType === "radio" || Boolean(item.stationuuid);

    menu.innerHTML = `
      <div class="media-menu-item" data-action="play">
        <i class="bi bi-play-fill"></i>
        <span data-i18n="Play Now">Play Now</span>
      </div>
      ${!isRadio ? `
        <div class="media-menu-item" data-action="play-next">
          <i class="bi bi-text-indent-left"></i>
          <span data-i18n="Play Next">Play Next</span>
        </div>
        <div class="media-menu-item" data-action="add-queue">
          <i class="bi bi-plus-lg"></i>
          <span data-i18n="Add to Queue">Add to Queue</span>
        </div>
        <div class="media-menu-divider"></div>
        <div class="media-menu-item" data-action="add-playlist">
          <i class="bi bi-music-note-list"></i>
          <span data-i18n="Add to Playlist...">Add to Playlist...</span>
        </div>
      ` : ""}
      <div class="media-menu-divider"></div>
      ${item.album ? `
        <div class="media-menu-item" data-action="view-album">
          <i class="bi bi-disc"></i>
          <span data-i18n="View Album">View Album</span>
        </div>
      ` : ""}
      ${item.artist && item.artist !== "Unknown Artist" && item.artist !== "Unknown" ? `
        <div class="media-menu-item" data-action="view-artist">
          <i class="bi bi-person"></i>
          <span data-i18n="View Artist">View Artist</span>
        </div>
      ` : ""}
      ${localMediaPath(item) ? `
        <div class="media-menu-item" data-action="reveal">
          <i class="bi bi-folder2-open"></i>
          <span data-i18n="Show in Files">Show in Files</span>
        </div>
      ` : ""}
      <div class="media-menu-item" data-action="info">
        <i class="bi bi-info-circle"></i>
        <span data-i18n="Media Info">Media Info</span>
      </div>
    `;

    document.body.appendChild(menu);
    this.activeMenu = menu;

    const closeHandler = (e) => {
      if (!menu.contains(e.target)) {
        this.close();
      }
    };

    const keyHandler = (e) => {
      if (e.key === "Escape") {
        this.close();
      }
    };

    setTimeout(() => {
      window.addEventListener("click", closeHandler, { once: true });
      window.addEventListener("contextmenu", closeHandler, { once: true });
      window.addEventListener("keydown", keyHandler, { once: true });
    }, 10);

    menu.querySelectorAll(".media-menu-item").forEach(el => {
      el.addEventListener("click", async (e) => {
        e.stopPropagation();
        const action = el.getAttribute("data-action");
        this.close();

        switch (action) {
          case "play":
            playbackController?.playTrack(item);
            break;
          case "play-next":
            queueController?.enqueueNext(item);
            break;
          case "add-queue":
            queueController?.enqueueLast(item);
            break;
          case "add-playlist":
            this.showAddToPlaylistModal(item, appClient);
            break;
          case "view-album":
            workspaceController?.viewAlbum(item.album, item.artist);
            break;
          case "view-artist":
            workspaceController?.viewArtist(item.artist);
            break;
          case "reveal": {
            const filePath = localMediaPath(item);
            if (filePath && appClient?.rpc) {
              const folder = filePath.slice(0, filePath.lastIndexOf("/")) || "/";
              appClient.rpc("DesktopAppRegistryRpc.launchApp", {
                id: "org.appmage.Files", filePath: folder
              }).catch(err => this.log.error("Show media in Files failed:", err));
            }
            break;
          }
          case "info":
            this.showMediaInfoModal(item);
            break;
        }
      });
    });
  }

  static close() {
    if (this.activeMenu) {
      this.activeMenu.remove();
      this.activeMenu = null;
    }
  }

  static async showAddToPlaylistModal(item, appClient) {
    let playlists = [];
    try {
      if (appClient?.rpc) {
        playlists = await appClient.rpc("MediaRpc.getPlaylists", {}) || [];
      }
    } catch {}

    const modal = document.createElement("div");
    modal.className = "media-modal-backdrop";
    modal.innerHTML = `
      <div class="media-modal-card" style="max-width: 440px;">
        <div class="media-modal-header">
          <h3><i class="bi bi-music-note-list"></i> Add to Playlist</h3>
          <button type="button" class="media-btn-icon media-modal-close"><i class="bi bi-x-lg"></i></button>
        </div>
        <div class="media-modal-body">
          <p style="font-size: 0.8125rem; color: var(--os-text-muted, #94a3b8); margin-bottom: 12px;">
            Choose a playlist for <strong>${esc(item.title || "this track")}</strong>:
          </p>

          <div class="media-playlist-selector-list" style="max-height: 180px; overflow-y: auto; margin-bottom: 16px;">
            ${playlists.length === 0 ? `
              <div style="padding: 12px; text-align: center; color: var(--os-text-muted, #64748b); font-size: 0.8125rem;">
                No existing playlists. Create one below!
              </div>
            ` : playlists.map(p => `
              <div class="media-playlist-select-item" data-id="${esc(p.id)}" style="display: flex; align-items: center; justify-content: space-between; padding: 10px 14px; border-radius: var(--os-radius-sm); cursor: pointer; background: var(--os-surface-1, rgba(255,255,255,0.03)); margin-bottom: 6px; transition: background var(--os-motion-duration-fast) var(--os-motion-easing-standard);">
                <div style="display: flex; align-items: center; gap: 10px;">
                  <i class="bi bi-music-player-fill" style="color: var(--bs-primary, #6366f1)"></i>
                  <span style="font-weight: 600; font-size: 0.875rem;">${esc(p.name)}</span>
                </div>
                <span style="font-size: 0.75rem; color: var(--os-text-muted, #64748b);">${Number(p.itemCount) || 0} songs</span>
              </div>
            `).join("")}
          </div>

          <div style="border-top: 1px solid var(--os-border-color, rgba(255,255,255,0.08)); padding-top: 14px;">
            <label style="font-size: 0.75rem; font-weight: 600; text-transform: uppercase; color: var(--os-text-muted, #94a3b8); margin-bottom: 6px; display: block;" data-i18n="Or Create New Playlist">Or Create New Playlist</label>
            <div style="display: flex; gap: 8px;">
              <input type="text" class="media-new-pl-input" placeholder="Playlist name..." data-i18n-placeholder="Playlist name..." style="flex: 1; padding: 8px 12px; border-radius: var(--os-radius-sm); background: var(--os-surface-2, #1e293b); border: 1px solid var(--os-border-color, rgba(255,255,255,0.1)); color: var(--os-on-color);">
              <button type="button" class="media-btn media-btn-primary media-btn-create-add" style="padding: 8px 14px; white-space: nowrap;" data-i18n="Create & Add">Create & Add</button>
            </div>
          </div>
        </div>
      </div>
    `;

    document.body.appendChild(modal);

    const closeModal = () => modal.remove();
    modal.querySelector(".media-modal-close").addEventListener("click", closeModal);
    modal.addEventListener("click", (e) => { if (e.target === modal) closeModal(); });

    // Handle existing playlist click
    modal.querySelectorAll(".media-playlist-select-item").forEach(itemEl => {
      itemEl.addEventListener("mouseenter", () => itemEl.style.background = "var(--os-hover-bg, rgba(255,255,255,0.08))");
      itemEl.addEventListener("mouseleave", () => itemEl.style.background = "var(--os-surface-1, rgba(255,255,255,0.03))");
      itemEl.addEventListener("click", async () => {
        const playlistId = itemEl.getAttribute("data-id");
        if (playlistId && appClient?.rpc) {
          try {
            await appClient.rpc("MediaRpc.addPlaylistItem", {
              playlistId,
              sourceUri: item.resource_path || item.sourceUri || item.uri || "",
              title: item.title || "Untitled",
              artist: item.artist || "",
              album: item.album || "",
              duration: item.duration || 0,
              artworkUri: item.artwork_uri || item.artworkUri || ""
            });
          } catch (err) {
            this.log.error("Failed to add playlist item:", err);
          }
        }
        closeModal();
      });
    });

    // Handle Create & Add
    const createBtn = modal.querySelector(".media-btn-create-add");
    const inputEl = modal.querySelector(".media-new-pl-input");

    const handleCreate = async () => {
      const name = inputEl?.value?.trim();
      if (!name || !appClient?.rpc) return;

      try {
        const newPl = await appClient.rpc("MediaRpc.createPlaylist", { name });
        if (newPl?.id) {
          await appClient.rpc("MediaRpc.addPlaylistItem", {
            playlistId: newPl.id,
            sourceUri: item.resource_path || item.sourceUri || item.uri || "",
            title: item.title || "Untitled",
            artist: item.artist || "",
            album: item.album || "",
            duration: item.duration || 0,
            artworkUri: item.artwork_uri || item.artworkUri || ""
          });
        }
      } catch (err) {
        this.log.error("Failed to create playlist and add track:", err);
      } finally {
        closeModal();
      }
    };

    createBtn?.addEventListener("click", handleCreate);
    inputEl?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") handleCreate();
    });
  }

  static showMediaInfoModal(item) {
    const modal = document.createElement("div");
    modal.className = "media-modal-backdrop";
    modal.innerHTML = `
      <div class="media-modal-card">
        <div class="media-modal-header">
          <h3><i class="bi bi-info-circle"></i> Media Information</h3>
          <button type="button" class="media-btn-icon media-modal-close"><i class="bi bi-x-lg"></i></button>
        </div>
        <div class="media-modal-body">
          <table class="media-info-table">
            <tr><th data-i18n="Title:">Title:</th><td>${esc(item.title || "Unknown")}</td></tr>
            <tr><th data-i18n="Artist:">Artist:</th><td>${esc(item.artist || "Unknown")}</td></tr>
            <tr><th data-i18n="Album:">Album:</th><td>${esc(item.album || "Unknown")}</td></tr>
            <tr><th data-i18n="Genre:">Genre:</th><td>${esc(item.genre || "General")}</td></tr>
            <tr><th data-i18n="Duration:">Duration:</th><td>${item.duration ? `${Math.floor(item.duration / 60)}:${Math.floor(item.duration % 60).toString().padStart(2, "0")}` : "N/A"}</td></tr>
            <tr><th data-i18n="Kind:">Kind:</th><td>${esc(item.kind || "audio")}</td></tr>
            <tr><th data-i18n="File Size:">File Size:</th><td>${item.file_size ? `${(item.file_size / (1024 * 1024)).toFixed(2)} MB` : "N/A"}</td></tr>
            <tr><th data-i18n="Location:">Location:</th><td class="media-break-all">${esc(item.resource_path || item.sourceUri || "Network Stream")}</td></tr>
          </table>
        </div>
        <div class="media-modal-footer">
          <button type="button" class="media-btn media-btn-primary media-modal-ok" data-i18n="OK">OK</button>
        </div>
      </div>
    `;

    document.body.appendChild(modal);
    modal.querySelector(".media-modal-close").addEventListener("click", () => modal.remove());
    modal.querySelector(".media-modal-ok").addEventListener("click", () => modal.remove());
    modal.addEventListener("click", (e) => { if (e.target === modal) modal.remove(); });
  }
}
