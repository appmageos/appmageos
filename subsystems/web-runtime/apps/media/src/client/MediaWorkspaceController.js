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

  async scanLibrary() {
    if (this.appClient?.rpc) {
      await this.appClient.rpc("MediaRpc.scanLibrary", {});
    }
  }
}
