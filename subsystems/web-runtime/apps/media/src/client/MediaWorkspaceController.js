export class MediaWorkspaceController {
  constructor({ workspaceState, playbackController, appClient }) {
    this.state = workspaceState;
    this.playback = playbackController;
    this.appClient = appClient;
  }

  navigateToTab(tab) {
    this.state.setTab(tab);
  }

  async search(query, options) {
    this.state.setSearchQuery(query);
    return await this.waitForContent?.(options) || null;
  }

  navigateToMusicSubtab(subtab) {
    this.state.setMusicSubtab(subtab);
  }

  navigateToRadioSubtab(subtab) {
    this.state.setRadioSubtab(subtab);
  }

  /** The stations of one genre, from anywhere in Media. */
  viewStationsOf(tag) {
    this.state.radioCategory = { type: "tag", name: `#${tag}`, value: tag };
    this.state.activeRadioSubtab = "categories";
    this.state.setTab("radio");
  }

  viewAlbum(albumName, artist = "") {
    this.state.setTab("music");
    this.state.setViewDetail({ type: "album", name: albumName, artist });
  }

  viewArtist(artistName) {
    this.state.setTab("music");
    this.state.setViewDetail({ type: "artist", name: artistName });
  }

  viewPlaylist(playlistId, name = "") {
    this.state.setTab("playlists");
    this.state.setViewDetail({ type: "playlist", id: playlistId, name });
  }

  /** Back from one album, artist or playlist to its list. */
  clearViewDetail() {
    this.state.clearViewDetail();
  }

  openNetworkUrlModal() {
    this.state.openModal("open_url");
  }

  openAddRadioModal() {
    this.state.openModal("add_radio");
  }

  openCreatePlaylistModal() {
    this.state.openModal("create_playlist");
  }

  openMediaPropertiesModal(mediaItem) {
    this.state.openModal("media_info", mediaItem);
  }

  closeModal() {
    this.state.closeModal();
  }

  openLibraryFoldersModal() {
    this.state.openModal("library_folders");
  }

  /** Looks for new and deleted files and shows them. options: { ifOlderThanSeconds } (MediaRpc.scanLibrary). */
  async scanLibrary(options = {}) {
    if (!this.appClient?.rpc) return null;
    const result = await this.appClient.rpc("MediaRpc.scanLibrary", options);
    if (result?.added || result?.updated || result?.removed) await this.refreshView?.();
    return result;
  }
}
