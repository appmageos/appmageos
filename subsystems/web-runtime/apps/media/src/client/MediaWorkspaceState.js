import { Logger } from "@appmage/app-sdk";
import { normalizeSearch } from "./MediaSearch.js";

export class MediaWorkspaceState {
  get log() { return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger(this.constructor.name) : new Logger(this.constructor.name)); }
  constructor() {
    this.activeTab = "home"; // 'home', 'music', 'video', 'radio', 'playlists', 'queue'
    this.activeMusicSubtab = "songs"; // 'songs', 'albums', 'artists', 'genres'
    this.activeRadioSubtab = "explore"; // 'explore', 'favorites', 'search', 'categories'
    this.searchQuery = "";
    this.isSearchActive = false;
    this.activeModal = null; // null, 'open_url', 'add_radio', 'create_playlist', 'library_folders', 'media_info'
    this.modalData = null;
    this.isVideoFullscreen = false;
    this.isVideoMiniPlayer = false;
    this.sidebarCollapsed = false;
    this.radioCategory = null; // { type: 'tag'|'country', name, value }: the Radio view opens with these stations
    this.viewDetailContext = null; // { type: 'album'|'artist'|'playlist', id, name }
    this.listeners = new Set();
  }

  setTab(tab) {
    if (this.activeTab === tab) return;
    this.activeTab = tab;
    this.viewDetailContext = null;
    this.notify();
  }

  setMusicSubtab(subtab) {
    if (this.activeMusicSubtab === subtab) return;
    this.activeMusicSubtab = subtab;
    this.notify();
  }

  setRadioSubtab(subtab) {
    if (this.activeRadioSubtab === subtab) return;
    this.activeRadioSubtab = subtab;
    this.notify();
  }

  setSearchQuery(query) {
    this.searchQuery = normalizeSearch(query);
    this.isSearchActive = Boolean(this.searchQuery.trim());
    this.notify();
  }

  openModal(modalName, modalData = null) {
    this.activeModal = modalName;
    this.modalData = modalData;
    this.notify();
  }

  closeModal() {
    this.activeModal = null;
    this.modalData = null;
    this.notify();
  }

  setViewDetail(context) {
    this.viewDetailContext = context;
    this.notify();
  }

  clearViewDetail() {
    this.viewDetailContext = null;
    this.notify();
  }

  setVideoFullscreen(fullscreen) {
    this.isVideoFullscreen = Boolean(fullscreen);
    this.notify();
  }

  setVideoMiniPlayer(mini) {
    this.isVideoMiniPlayer = Boolean(mini);
    this.notify();
  }

  toggleSidebar() {
    this.sidebarCollapsed = !this.sidebarCollapsed;
    this.notify();
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  notify() {
    for (const listener of this.listeners) {
      try {
        listener(this);
      } catch (err) {
        this.log.error("Listener error:", err);
      }
    }
  }
}
