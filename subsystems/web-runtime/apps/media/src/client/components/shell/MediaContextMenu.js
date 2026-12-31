import { Logger } from "@appmage/app-sdk";
import { escapeMediaText as esc, mediaText as t, nameMark } from "../../MediaSearch.js";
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
  static get log() { return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger(this.name) : new Logger(this.name)); }
  static activeMenu = null;

  static show({ x, y, item, playbackController, queueController, workspaceController, appClient }) {
    this.close();

    const menu = document.createElement("div");
    menu.className = "media-context-menu";
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", t("Actions"));
    this.opener = document.activeElement;
    menu.style.position = "fixed";
    menu.style.zIndex = "99999";
    menu.style.left = `${Math.min(x, window.innerWidth - 220)}px`;
    menu.style.top = `${Math.min(y, window.innerHeight - 300)}px`;

    const isVideo = item.kind === "video";
    const isRadio = item.sourceType === "radio" || Boolean(item.stationuuid);

    menu.innerHTML = `
      <button type="button" role="menuitem" class="media-menu-item" data-action="play">
        <i class="bi bi-play-fill"></i>
        <span data-i18n="Play Now">Play Now</span>
      </button>
      ${!isRadio ? `
        <button type="button" role="menuitem" class="media-menu-item" data-action="play-next">
          <i class="bi bi-text-indent-left"></i>
          <span data-i18n="Play Next">Play Next</span>
        </button>
        <button type="button" role="menuitem" class="media-menu-item" data-action="add-queue">
          <i class="bi bi-plus-lg"></i>
          <span data-i18n="Add to Queue">Add to Queue</span>
        </button>
        <div class="media-menu-divider"></div>
        <button type="button" role="menuitem" class="media-menu-item" data-action="add-playlist">
          <i class="bi bi-music-note-list"></i>
          <span data-i18n="Add to Playlist...">Add to Playlist...</span>
        </button>
      ` : ""}
      <div class="media-menu-divider"></div>
      ${item.album ? `
        <button type="button" role="menuitem" class="media-menu-item" data-action="view-album">
          <i class="bi bi-disc"></i>
          <span data-i18n="View Album">View Album</span>
        </button>
      ` : ""}
      ${item.artist && item.artist !== "Unknown Artist" && item.artist !== "Unknown" ? `
        <button type="button" role="menuitem" class="media-menu-item" data-action="view-artist">
          <i class="bi bi-person"></i>
          <span data-i18n="View Artist">View Artist</span>
        </button>
      ` : ""}
      ${localMediaPath(item) ? `
        <button type="button" role="menuitem" class="media-menu-item" data-action="reveal">
          <i class="bi bi-folder2-open"></i>
          <span data-i18n="Show in Files">Show in Files</span>
        </button>
      ` : ""}
      <button type="button" role="menuitem" class="media-menu-item" data-action="info">
        <i class="bi bi-info-circle"></i>
        <span data-i18n="Media Info">Media Info</span>
      </button>
    `;

    document.body.appendChild(menu);
    this.activeMenu = menu;

    const closeHandler = (e) => {
      if (!menu.contains(e.target)) {
        this.close();
      }
    };

    const items = [...menu.querySelectorAll(".media-menu-item")];
    // not-a-text-field: the menu holds only buttons
    menu.addEventListener("keydown", (e) => {
      const at = items.indexOf(document.activeElement);
      const next = { ArrowDown: (at + 1) % items.length, ArrowUp: (at - 1 + items.length) % items.length, Home: 0, End: items.length - 1 }[e.key];
      if (next !== undefined) { e.preventDefault(); items[next].focus(); }
      else if (e.key === "Escape" || e.key === "Tab") { e.preventDefault(); e.stopPropagation(); this.close(); }
    });
    items[0]?.focus();

    // They belong to this menu only: one that stayed would close the next menu at its first click.
    const outside = this.outside = new AbortController();
    setTimeout(() => {
      if (outside.signal.aborted) return;
      for (const type of ["click", "contextmenu"]) window.addEventListener(type, closeHandler, { signal: outside.signal });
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
            this.showAddToPlaylistModal(item, appClient, { onAdded: () => workspaceController?.refreshPlaylists?.() });
            break;
          case "view-album":
            workspaceController?.viewAlbum(item.album, item.album_artist || item.artist);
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
    this.outside?.abort();
    this.outside = null;
    if (this.activeMenu) {
      this.activeMenu.remove();
      this.activeMenu = null;
      if (this.opener?.isConnected) this.opener.focus?.();
      this.opener = null;
    }
  }

  /** A dialog over the app: Escape, its x and a click beside it close it, and the focus goes back to where it was. */
  static _openModal(title, icon, body, footer = "") {
    const opener = document.activeElement;
    const modal = document.createElement("div");
    modal.className = "media-modal-backdrop";
    modal.innerHTML = `
      <div class="media-modal-card" role="dialog" aria-modal="true" aria-label="${esc(title)}">
        <div class="media-modal-header">
          <h3><i class="bi bi-${icon}" aria-hidden="true"></i> ${esc(title)}</h3>
          <button type="button" class="media-btn-icon media-modal-close" title="${esc(t("Close"))}" aria-label="${esc(t("Close"))}"><i class="bi bi-x-lg"></i></button>
        </div>
        <div class="media-modal-body">${body}</div>
        ${footer}
      </div>`;
    const close = () => { modal.remove(); if (opener?.isConnected) opener.focus?.(); };
    modal.addEventListener("click", (e) => { if (e.target === modal || e.target.closest(".media-modal-close, .media-modal-ok")) close(); });
    modal.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); } });
    document.body.appendChild(modal);
    return { modal, close };
  }

  static async showAddToPlaylistModal(item, appClient, { onAdded } = {}) {
    let playlists = null;
    try { playlists = await appClient.rpc("MediaRpc.getPlaylists", {}) || []; }
    catch (err) { this.log.warn("Playlists could not be loaded", { error: err?.message }); }

    const { modal } = this._openModal(t("Add to Playlist"), "music-note-list", `
          <p style="font-size: 0.8125rem; color: var(--os-text-muted, #94a3b8); margin-bottom: 12px;">${esc(t("Choose a playlist for “{title}”:", { title: item.title || t("Untitled") }))}</p>
          <div class="media-playlist-selector-list" style="max-height: 180px; overflow-y: auto; margin-bottom: 16px;">
            ${!playlists?.length ? `
              <div style="padding: 12px; text-align: center; color: var(--os-text-muted, #64748b); font-size: 0.8125rem;">
                ${esc(playlists ? t("No existing playlists. Create one below!") : t("Your playlists could not be loaded. Close this and try again."))}
              </div>
            ` : playlists.map(p => `
              <button type="button" class="media-playlist-select-item" data-id="${esc(p.id)}" data-name="${esc(p.name)}">
                <span style="font-weight: 600; font-size: 0.875rem;"><i class="bi bi-music-player-fill" aria-hidden="true"></i> <span data-i18n-skip>${esc(p.name)}</span></span>
                <span style="font-size: 0.75rem; color: var(--os-text-muted, #64748b);">${esc(t("{count} songs", { count: Number(p.itemCount) || 0 }))}</span>
              </button>
            `).join("")}
          </div>
          <div style="border-top: 1px solid var(--os-border-color, rgba(255,255,255,0.08)); padding-top: 14px;">
            <label style="font-size: 0.75rem; font-weight: 600; text-transform: uppercase; color: var(--os-text-muted, #94a3b8); margin-bottom: 6px; display: block;">${esc(t("Or Create New Playlist"))}</label>
            <div style="display: flex; gap: 8px;">
              <input type="text" class="media-new-pl-input" placeholder="${esc(t("Playlist name..."))}" aria-label="${esc(t("Playlist name..."))}" style="flex: 1; padding: 8px 12px; border-radius: var(--os-radius-sm); background: var(--os-surface-2, #1e293b); border: 1px solid var(--os-border-color, rgba(255,255,255,0.1)); color: var(--os-text-primary);">
              <button type="button" class="media-btn media-btn-primary media-btn-create-add" style="padding: 8px 14px; white-space: nowrap;">${esc(t("Create & Add"))}</button>
            </div>
          </div>
          <p class="media-add-status" role="status" style="min-height: 1.25rem; margin: 10px 0 0;"></p>`);

    let busy = false;
    let made = null; // a playlist made by a try whose song did not get in: the next try uses it
    /** Adds the song and says how it went; the dialog stays, so that a failure can be tried again. */
    const add = async (playlist) => {
      if (busy) return;
      busy = true;
      const status = modal.querySelector(".media-add-status");
      try {
        const target = await playlist();
        await appClient.rpc("MediaRpc.addPlaylistItem", {
          playlistId: target.id,
          sourceUri: item.resource_path || item.sourceUri || item.uri || "",
          title: item.title || t("Untitled"),
          artist: item.artist || "",
          album: item.album || "",
          duration: item.duration || 0,
          artworkUri: item.artwork_uri || item.artworkUri || ""
        });
        made = null;
        status.textContent = t("Added to “{name}”.", { name: target.name });
        await onAdded?.();
      } catch (err) {
        this.log.warn("Song not added to the playlist", { error: err?.message });
        status.textContent = t("The song could not be added. Try again.");
      } finally { busy = false; }
    };
    modal.querySelectorAll(".media-playlist-select-item").forEach(el => el.addEventListener("click", () => add(async () => ({ id: el.dataset.id, name: el.dataset.name }))));
    const input = modal.querySelector(".media-new-pl-input");
    const create = () => {
      const name = input.value.trim();
      if (name) void add(async () => (made?.name === name ? made : (made = await appClient.rpc("MediaRpc.createPlaylist", { name }))));
    };
    modal.querySelector(".media-btn-create-add").addEventListener("click", create);
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") create(); });
    (modal.querySelector(".media-playlist-select-item") || input).focus();
  }

  static showMediaInfoModal(item) {
    const time = item.duration ? `${Math.floor(item.duration / 60)}:${Math.floor(item.duration % 60).toString().padStart(2, "0")}` : "";
    const known = (value) => (!value || ["Unknown Artist", "Unknown Album", "Unknown"].includes(value) ? t("Unknown") : value);
    const rows = [
      [t("Title:"), known(item.title), item.title], [t("Artist:"), known(item.artist), item.artist], [t("Album:"), known(item.album), item.album],
      [t("Genre:"), !item.genre || item.genre === "General" ? t("General") : item.genre, item.genre],
      [t("Duration:"), time || t("Unknown")], [t("Kind:"), item.kind === "video" ? t("Video") : t("Audio")],
      [t("File Size:"), item.file_size ? t("{size} MB", { size: (item.file_size / (1024 * 1024)).toFixed(2) }) : t("Unknown")],
      [t("Location:"), item.resource_path || item.sourceUri || t("Network Stream"), item.resource_path || item.sourceUri]
    ];
    const { modal } = this._openModal(t("Media Information"), "info-circle",
      `<table class="media-info-table">${rows.map(([label, value, written]) => `<tr><th>${esc(label)}</th><td class="media-break-all" ${nameMark(written)}>${esc(value)}</td></tr>`).join("")}</table>`,
      `<div class="media-modal-footer"><button type="button" class="media-btn media-btn-primary media-modal-ok">${esc(t("OK"))}</button></div>`);
    modal.querySelector(".media-modal-ok").focus();
  }
}
