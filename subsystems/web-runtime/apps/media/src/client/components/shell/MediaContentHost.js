import { MediaHomeView } from "../home/MediaHomeView.js";
import { MusicLibraryView } from "../music/MusicLibraryView.js";
import { VideoLibraryView } from "../video/VideoLibraryView.js";
import { RadioHomeView } from "../radio/RadioHomeView.js";
import { PlaylistLibraryView } from "../playlists/PlaylistLibraryView.js";
import { MediaQueuePanel } from "../queue/MediaQueuePanel.js";
import { MediaListKeys } from "../../MediaListKeys.js";
import { SEARCHABLE_VIEWS } from "../../MediaSearch.js";

export class MediaContentHost {
  constructor({ workspaceState, workspaceController, playbackController, queueController, appClient }) {
    this.state = workspaceState;
    this.workspace = workspaceController;
    this.playback = playbackController;
    this.queue = queueController;
    this.appClient = appClient;

    this.element = document.createElement("main");
    this.element.className = "media-content-host";
    this.currentViewInstance = null;
    this.currentViewType = null;
    this.keys = new MediaListKeys(this.element);

    this._mountView();
  }

  _mountView() {
    const tab = this.state.activeTab;
    const detailKey = this.state.viewDetailContext ? `${this.state.viewDetailContext.type}:${JSON.stringify([this.state.viewDetailContext.id, this.state.viewDetailContext.name, this.state.viewDetailContext.artist])}` : ""; // two may have one name
    const searchKey = SEARCHABLE_VIEWS.includes(tab) ? this.state.searchQuery || "" : "";
    const viewKey = `${tab}-${detailKey}-${searchKey}-${this.state.activeMusicSubtab}-${this.state.activeRadioSubtab}`;

    if (this.currentViewType === viewKey && this.currentViewInstance) {
      return;
    }

    this.currentViewInstance?.destroy?.();
    this.element.innerHTML = "";
    this.currentViewType = viewKey;

    const ctx = {
      workspaceState: this.state,
      workspaceController: this.workspace,
      playbackController: this.playback,
      queueController: this.queue,
      appClient: this.appClient
    };

    if (tab === "home") {
      this.currentViewInstance = new MediaHomeView(ctx);
    } else if (tab === "music") {
      this.currentViewInstance = new MusicLibraryView(ctx);
    } else if (tab === "video") {
      this.currentViewInstance = new VideoLibraryView(ctx);
    } else if (tab === "radio") {
      this.currentViewInstance = new RadioHomeView(ctx);
    } else if (tab === "playlists") {
      this.currentViewInstance = new PlaylistLibraryView(ctx);
    } else if (tab === "queue") {
      this.currentViewInstance = new MediaQueuePanel(ctx);
    }

    if (this.currentViewInstance?.element) {
      this.element.appendChild(this.currentViewInstance.element);
      if (tab === "home") this.currentViewInstance.loadData();
    }
  }

  update() {
    this._mountView();
  }

  destroy() {
    this.keys?.destroy();
    this.currentViewInstance?.destroy?.();
    this.currentViewInstance = null;
  }

  async waitForContent({ signal } = {}) {
    const view = this.currentViewInstance;
    const identity = this.currentViewType;
    let cancel;
    try {
      await Promise.race([view?.ready, new Promise((_resolve, reject) => {
        cancel = () => reject(Object.assign(new Error("Media search cancelled"), { code: "CANCELLED" }));
        if (signal?.aborted) cancel();
        else signal?.addEventListener("abort", cancel, { once: true });
      })]);
    } finally { signal?.removeEventListener("abort", cancel); }
    if (view !== this.currentViewInstance || identity !== this.currentViewType) throw Object.assign(new Error("Media view changed during search"), { code: "STALE_VIEW" });
    if (view?.loadError) throw Object.assign(new Error(view.loadError), { code: "SEARCH_FAILED" });
    return this.snapshot();
  }

  snapshot({ offset = 0, limit = 20 } = {}) {
    const view = this.currentViewInstance;
    const collections = {};
    if (this.state.activeTab === "music") {
      const kind = this.state.viewDetailContext ? "songs" : this.state.activeMusicSubtab;
      collections[kind] = view?.[kind] || [];
    } else if (this.state.activeTab === "video") collections.videos = view?.videos || [];
    else if (this.state.activeTab === "playlists") collections[view?.activePlaylist ? "items" : "playlists"] = view?.activePlaylist ? view.visibleItems() : view?.playlists || [];
    else if (this.state.activeTab === "radio") {
      if (view?.activeCategoryFilter) collections.stations = view.categoryStations;
      else if (!this.state.searchQuery && this.state.activeRadioSubtab === "categories") Object.assign(collections, view?.categories || {});
      else Object.assign(collections, view?.radioData || {});
    } else if (this.state.activeTab === "queue") collections.items = this.queue.items;
    else Object.assign(collections, view?.data || {});
    return { view: this.state.activeTab, searchQuery: this.state.searchQuery, searchSupported: SEARCHABLE_VIEWS.includes(this.state.activeTab), loading: Boolean(view?.isLoading), error: view?.loadError || null,
      category: view?.activeCategoryFilter || null,
      collections: Object.entries(collections).filter(([, items]) => Array.isArray(items)).slice(0, 12).map(([kind, items]) => ({
        kind, total: items.length, offset, records: items.slice(offset, offset + limit).map(item => ({
          id: item.id ?? item.stationuuid ?? null, name: item.title || item.name || item.album || item.artist || (typeof item === "string" ? item : null),
          sourceUri: typeof item === "string" ? item : item.sourceUri || item.resource_path || item.url_resolved || item.url || ""
        })) })) };
  }

  refresh() { this.currentViewType = null; this._mountView(); }

  onPlaybackStateChanged(playbackState) {
    if (this.currentViewInstance?.updatePlaybackState) {
      this.currentViewInstance.updatePlaybackState(playbackState);
    }
  }
}
