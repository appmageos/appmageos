import { OsAppShellBase, command, state, contractError } from "@appmage/app-sdk";
import { MediaWorkspaceState } from "../MediaWorkspaceState.js";
import { MediaPlaybackState, waitForPlayback } from "../MediaPlaybackState.js";
import { MediaQueueController } from "../MediaQueueController.js";
import { MediaSourceResolver } from "../MediaSourceResolver.js";
import { MediaPlaybackController } from "../MediaPlaybackController.js";
import { MediaWorkspaceController } from "../MediaWorkspaceController.js";
import { MediaShortcutManager } from "../MediaShortcutManager.js";
import { MediaSessionCoordinator } from "../MediaSessionCoordinator.js";
import { MediaWorkspaceView } from "./shell/MediaWorkspaceView.js";
import { MediaVideoFullscreen } from "../MediaVideoFullscreen.js";
import { SEARCHABLE_VIEWS, normalizeSearch, readAllMedia, songsOf } from "../MediaSearch.js";
import { failureTitle, sourceOf } from "../PlaybackFailure.js";

const empty = { type: "object", additionalProperties: false };
const boolean = { type: "boolean" };
const indexed = { type: "object", additionalProperties: false, required: ["index", "revision"], properties: {
  index: { type: "integer", minimum: 0, maximum: 100000 }, revision: { type: "integer", minimum: 0 } } };

import { OPEN_EXTENSIONS, SUBTITLE_EXTENSIONS } from "../MediaFileTypes.js";
import { openRequestFile, keepRestoredTrack, viewForTrack } from "../MediaOpenRequests.js";

export class OsMediaApp extends OsAppShellBase {
  readPlaybackState = state({
    id: "playback.state", private: { none: "what plays by its title, and how, as the panel shows it to everyone near" }, returns: "others",
    description: "Playback summary; position is queried, not streamed into the event journal",
    inputSchema: empty,
    subscribe: notify => this.playbackState.subscribeState(notify)
  }, () => ({ status: this.playbackState.status, position: this.playbackState.position, duration: this.playbackState.duration,
        volume: this.playbackState.volume, muted: this.playbackState.muted, playbackRate: this.playbackState.playbackRate,
        repeatMode: this.playbackState.repeatMode, shuffle: this.playbackState.shuffle, error: this.playbackState.errorMessage,
        lastFailure: this.playbackState.notice ? { title: this.playbackState.notice.title, reason: this.playbackState.notice.kind } : null,
        subtitleTracks: this.playbackState.subtitleTracks || [], activeSubtitleTrack: this.playbackState.activeSubtitleTrack ?? null,
        capabilities: { pictureInPicture: true, audioTrackSelection: false },
        track: this.playbackState.currentTrack ? { id: this.playbackState.currentTrack.id ?? null, title: this.playbackState.currentTrack.title || "",
          sourceUri: this.playbackState.currentTrack.sourceUri || "", kind: this.playbackState.currentTrack.kind || "audio", isLive: Boolean(this.playbackState.currentTrack.isLive) } : null }));

  playbackStop = command({
    id: "playback.stop", risk: "local-write", everyday: true,
    description: "Pause current source and rewind non-live media",
    inputSchema: empty,
    enabled: () => this.mediaPlayable(),
    verify: () => ({ passed: this.playbackState.status === "paused" && (Boolean(this.playbackState.currentTrack?.isLive) || this.playbackState.position < 1),
      evidence: { status: this.playbackState.status, position: this.playbackState.position } })
  }, () => this.playback.stop());

  // Picture-in-picture is the OS mini window (the WebKitGTK runtime has no browser PiP):
  // the same window shrinks, stays on top on every workspace and keeps playing.
  playbackPipToggle = command({
    id: "playback.pip.toggle", risk: "local-write", everyday: true,
    description: "Toggle the mini window (picture-in-picture): the playing video or the playback bar in a small window on top of every other window, and back",
    inputSchema: empty,
    enabled: () => this.windowMode === "mini" || Boolean(this.playbackState.currentTrack),
    verify: (_input, result) => ({ passed: this.windowMode !== result.wasMode, evidence: { mode: this.windowMode } })
  }, async () => {
    const wasMode = this.windowMode;
    if (wasMode !== "mini") {
      // A video shows only in the Video view: go there for the mini window, back on Expand.
      this._viewBeforeMini = this.workspaceState?.activeTab || null;
      if (this.playbackState.currentTrack?.kind === "video" && this._viewBeforeMini !== "video") await this.workspace?.navigateToTab?.("video");
    }
    await this.setWindowMode(wasMode === "mini" ? "normal" : "mini");
    if (wasMode === "mini" && this._viewBeforeMini && this.workspaceState?.activeTab !== this._viewBeforeMini) await this.workspace?.navigateToTab?.(this._viewBeforeMini);
    if (wasMode === "mini") this._viewBeforeMini = null;
    return { wasMode };
  });

  playbackSubtitleSelect = command({
    id: "playback.subtitle.select", risk: "local-write", everyday: true,
    description: "Show one of the video's subtitles by its id in subtitleTracks, or none with an empty id",
    inputSchema: { type: "string", maxLength: 64 },
    verify: id => this.playbackState.activeSubtitleTrack === (id || null)
  }, id => { if (id && !(this.playbackState.subtitleTracks || []).some(track => track.id === id)) throw contractError("INVALID_COMMAND_INPUT", "Subtitle track not found"); return this.playback.subtitleManager.selectSubtitleTrack(id || null); });

  playbackOpen = command({
    // background: music and radio play without the window (the panel's media control shows them);
    // Media started for this starts hidden. A video needs its picture, so it shows the window.
    id: "playback.open", risk: "local-write", everyday: true, background: true,
    description: "Open a local path or network media URI and wait for playback",
    intents: ["play a video", "play this song", "watch the video", "play the file in the media app"],
    inputSchema: { type: "string", maxLength: 4096 },
    verify: (_source, result) => this.playbackState.status === "playing" && this.playbackState.currentTrack?.sourceUri === result.sourceUri
  }, async (source, { signal }) => {
          if (!source.trim()) throw contractError("INVALID_COMMAND_INPUT", "Media source required");
          await this.playback.playTrack(source, { resume: false, skip: false });
          await waitForPlayback(this.playbackState, () => this.playbackState.status === "playing", signal);
          this.showPlayingSection();
          if (this.playbackState.currentTrack?.kind === "video") this.showOwnWindow();
          return { sourceUri: this.playbackState.currentTrack?.sourceUri || "" };
        });

  playbackCollectionPlay = command({
    id: "playback.collection.play", risk: "local-write", everyday: true, background: true, timeoutMs: 30000,
    description: "Play all songs of the library, or those of an album, artist, genre or playlist, in their order (`shuffle: false`) or shuffled; without `shuffle` as the player is set. `name` is the album's, artist's or genre's name or the playlist's id",
    intents: ["play an album", "play all songs of an artist", "shuffle my music", "play my playlist"],
    inputSchema: { type: "object", additionalProperties: false, required: ["kind"], properties: {
      kind: { type: "string", enum: ["songs", "album", "artist", "genre", "playlist"] }, name: { type: "string", maxLength: 512 },
      artist: { type: "string", maxLength: 512 }, shuffle: { type: "boolean" } } },
    verify: ({ shuffle }) => this.queueItemPlays() && !this.playbackState.notice && (shuffle === undefined || this.playbackState.shuffle === shuffle)
  }, async ({ kind, name, artist, shuffle }, { signal }) => {
    if ((kind === "songs") === Boolean(name)) throw contractError("INVALID_COMMAND_INPUT", kind === "songs" ? "All songs have no name" : "A name is needed");
    const rpc = (method, input) => this.appClient.rpc(method, input);
    const songs = kind === "playlist"
      ? await rpc("MediaRpc.getPlaylist", { id: name }).then(({ items }) => items, error => { throw /Playlist not found/u.test(error?.message) ? contractError("TARGET_NOT_FOUND", "There is no playlist with this id") : error; })
      : await readAllMedia(rpc, "MediaRpc.getSongs", songsOf(kind, name, artist));
    if (!songs?.length) throw contractError("TARGET_NOT_FOUND", "There are no songs to play");
    signal?.throwIfAborted();
    if (shuffle !== undefined) this.playbackState.setShuffle(shuffle);
    await this.playback.playQueue(songs, shuffle ? Math.floor(Math.random() * songs.length) : 0);
    await waitForPlayback(this.playbackState, () => this.playbackState.status === "playing", signal);
    return { titles: songs.length };
  });

  playbackPlay = command({
    id: "playback.play", risk: "local-write", everyday: true,
    description: "Play current media",
    inputSchema: empty,
    enabled: () => this.mediaPlayable(),
    verify: () => this.playbackState.status === "playing"
  }, async (_input, { signal }) => { if (this.playbackState.status !== "playing") await this.playback.togglePlayPause(); await waitForPlayback(this.playbackState, () => this.playbackState.status === "playing", signal); });

  playbackPause = command({
    id: "playback.pause", risk: "local-write", everyday: true,
    description: "Pause current media and wait for backend acknowledgement",
    intents: ["pause the video", "pause the music", "stop playing for now"],
    inputSchema: empty,
    enabled: () => this.mediaPlayable(),
    verify: () => this.playbackState.status === "paused"
  }, async (_input, { signal }) => { await this.playback.pause(); await waitForPlayback(this.playbackState, () => this.playbackState.status === "paused", signal); });

  playbackToggle = command({
    id: "playback.toggle", risk: "local-write", everyday: true, agent: false,
    description: "Toggle play/pause",
    inputSchema: empty,
    enabled: () => this.mediaPlayable()
  }, () => this.playback.togglePlayPause());

  playbackNext = command({
    id: "playback.next", risk: "local-write", everyday: true,
    description: "Play the next item of the queue and wait until it plays",
    inputSchema: empty,
    enabled: () => this.queue.hasNext(this.playbackState.repeatMode, this.playbackState.shuffle),
    verify: () => this.queueItemPlays()
  }, async (_input, { signal }) => { await this.playback.next(); await waitForPlayback(this.playbackState, () => this.playbackState.status === "playing", signal); return { index: this.queue.currentIndex }; });

  playbackPrevious = command({
    id: "playback.previous", risk: "local-write", everyday: true, evidence: "event",
    description: "Rewind or select previous track",
    inputSchema: empty,
    enabled: () => this.mediaPlayable()
  }, () => this.playback.previous());

  playbackSeek = command({
    id: "playback.seek", risk: "local-write", everyday: true,
    description: "Seek current non-live media in seconds",
    inputSchema: { type: "number", minimum: 0, maximum: 86400 },
    enabled: () => this.mediaSeekable(),
    verify: seconds => ({ passed: Math.abs(this.playback.activeBackend.currentTime - seconds) < 1, evidence: { position: this.playback.activeBackend.currentTime, source: "backend-position" } })
  }, async seconds => { if (seconds > this.playbackState.duration) throw contractError("INVALID_COMMAND_INPUT", "Seek exceeds duration"); await this.playback.seek(seconds); });

  playbackSeekRelative = command({
    id: "playback.seek.relative", risk: "local-write", everyday: true, evidence: "event",
    description: "Seek relative to current position",
    inputSchema: { type: "number", minimum: -600, maximum: 600 },
    enabled: () => this.mediaSeekable()
  }, delta => this.playback.seekRelative(delta));

  playbackVolumeSet = command({
    id: "playback.volume.set", risk: "local-write", everyday: true,
    sameAction: { "SystemRpc.setSystemControl": "Changes the sound this computer plays, on screen in the player; the method also switches radios and power." },
    description: "Set normalized playback volume; verifies application state, not audible output",
    inputSchema: { type: "number", minimum: 0, maximum: 1 },
    verify: value => this.playbackState.volume === value
  }, value => this.playback.setVolume(value));

  playbackVolumeAdjust = command({
    id: "playback.volume.adjust", risk: "local-write", agent: false,
    description: "Adjust normalized playback volume",
    inputSchema: { type: "number", minimum: -1, maximum: 1 }
  }, delta => this.playback.setVolume(this.playbackState.volume + delta));

  playbackMutedSet = command({
    id: "playback.muted.set", risk: "local-write", everyday: true,
    sameAction: { "SystemRpc.setSystemControl": "Changes the sound this computer plays, on screen in the player; the method also switches radios and power." },
    description: "Set playback mute",
    inputSchema: boolean,
    verify: value => this.playbackState.muted === value
  }, value => { if (this.playbackState.muted !== value) this.playback.toggleMute(); });

  playbackMutedToggle = command({
    id: "playback.muted.toggle", risk: "local-write", agent: false,
    description: "Toggle playback mute",
    inputSchema: empty
  }, () => this.playback.toggleMute());

  playbackRateSet = command({
    id: "playback.rate.set", risk: "local-write", everyday: true,
    description: "Set playback speed",
    inputSchema: { type: "number", minimum: 0.5, maximum: 2 },
    verify: value => ({ passed: this.playback.activeBackend?.playbackRate === value, evidence: { playbackRate: this.playback.activeBackend?.playbackRate ?? null, source: "backend-rate" } })
  }, value => this.playback.setPlaybackRate(value));

  playbackRepeatSet = command({
    id: "playback.repeat.set", risk: "local-write", everyday: true,
    description: "Set queue repeat mode",
    inputSchema: { type: "string", enum: ["off", "all", "one"] },
    verify: value => this.playbackState.repeatMode === value
  }, value => this.playbackState.setRepeatMode(value));

  playbackRepeatCycle = command({
    id: "playback.repeat.cycle", risk: "local-write", everyday: true, agent: false,
    description: "Cycle queue repeat mode",
    inputSchema: empty
  }, () => this.playback.toggleRepeat());

  playbackShuffleSet = command({
    id: "playback.shuffle.set", risk: "local-write", everyday: true,
    description: "Set queue shuffle",
    inputSchema: boolean,
    verify: value => this.playbackState.shuffle === value
  }, value => this.playbackState.setShuffle(value));

  playbackShuffleToggle = command({
    id: "playback.shuffle.toggle", risk: "local-write", everyday: true, agent: false,
    description: "Toggle queue shuffle",
    inputSchema: empty
  }, () => this.playback.toggleShuffle());

  readWorkspaceContent = state({
    id: "workspace.content", private: { none: "titles of the music and videos in the view shown, as the file list shows them" }, returns: "others",
    description: "Current rendered view's bounded semantic records and data loading state",
    inputSchema: {
      type: "object", additionalProperties: false, properties: { offset: { type: "integer", minimum: 0, maximum: 100000 }, limit: { type: "integer", minimum: 1, maximum: 50 } } }
  }, input => this.workspace.inspectView?.(input) || { view: this.workspaceState.activeTab, loading: true, collections: [] });

  readWorkspaceState = state({
    id: "workspace.state",
    description: "Internal view, subview, search and modal state; not URL subroutes",
    inputSchema: empty,
    subscribe: notify => this.workspaceState.subscribe(notify)
  }, () => ({ view: this.workspaceState.activeTab, musicSubview: this.workspaceState.activeMusicSubtab, radioSubview: this.workspaceState.activeRadioSubtab,
        searchQuery: this.workspaceState.searchQuery, modal: this.workspaceState.activeModal, fullscreen: this.workspaceState.isVideoFullscreen,
        visualizerMode: this.workspace.getVisualizerMode?.() || "off", audioAnalysisAvailable: Boolean(this.workspace.playback?.getAnalyser?.()),
        sidebarCollapsed: this.workspaceState.sidebarCollapsed, selectedRecord: this.workspaceState.viewDetailContext }));

  workspaceFileOpen = command({
    id: "workspace.file.open", risk: "local-write", agent: false,
    description: "Open the existing interactive file picker; headless playback should use playback.open with an explicit path. Picker dispatch is not playback verification.",
    inputSchema: empty,
    enabled: () => typeof this.workspace.openFile === "function"
  }, () => this.workspace.openFile());

  workspaceVisualizerSet = command({
    id: "workspace.visualizer.set", risk: "local-write",
    description: "Set visualizer display mode; does not prove audio analysis is available",
    inputSchema: { type: "string", enum: ["oscilloscope", "spectrum", "off"] },
    enabled: () => Boolean(this.workspace.setVisualizerMode),
    verify: mode => this.workspace.getVisualizerMode() === mode
  }, mode => this.workspace.setVisualizerMode(mode));

  workspaceMediaInfoOpen = command({
    id: "workspace.media-info.open", risk: "local-write", paths: { source: "read" },
    description: "Show the details of a title: of the file or address in `source`, else of what plays",
    inputSchema: { type: "object", additionalProperties: false, properties: { source: { type: "string", maxLength: 4096 } } },
    verify: () => this.workspaceState.activeModal === "media_info"
  }, async (input) => {
    let title = this.workspace.playback?.state.currentTrack;
    if (input?.source !== undefined) {
      if (!input.source.trim()) throw contractError("INVALID_COMMAND_INPUT", "Media source required");
      try { title = await this.appClient.rpc("MediaRpc.resolveResource", { uri: input.source, details: true }); }
      catch (error) { throw contractError("TARGET_NOT_FOUND", /^File not found|^Path is not/u.test(error?.message) ? "There is no such file" : "The title could not be read"); }
      title = { ...title, sourceUri: title.uri };
    }
    if (!title) throw contractError("CONTROL_NOT_ACTIONABLE", "Nothing plays; name a source");
    this.workspace.openMediaPropertiesModal(title);
  });

  workspaceRefresh = command({
    id: "workspace.refresh", risk: "local-write", everyday: true, evidence: "event",
    description: "Refresh current view from its existing owning RPCs; inspect workspace.content until data finishes loading",
    inputSchema: empty
  }, () => this.workspace.refreshView?.());

  workspaceMusicSelect = command({
    id: "workspace.music.select", risk: "local-write", everyday: true,
    description: "Select internal music panel",
    inputSchema: { type: "string", enum: ["songs", "albums", "artists", "genres"] },
    verify: value => this.workspaceState.activeTab === "music" && this.workspaceState.activeMusicSubtab === value
  }, value => { this.workspace.navigateToTab("music"); this.workspace.navigateToMusicSubtab(value); });

  workspaceRadioSelect = command({
    id: "workspace.radio.select", risk: "local-write", everyday: true,
    description: "Select internal radio panel",
    inputSchema: { type: "string", enum: ["explore", "favorites", "search", "categories"] },
    verify: value => this.workspaceState.activeTab === "radio" && this.workspaceState.activeRadioSubtab === value
  }, value => { this.workspace.navigateToTab("radio"); this.workspace.navigateToRadioSubtab(value); });

  workspaceAlbumOpen = command({
    id: "workspace.album.open", risk: "local-write",
    description: "Show album detail",
    inputSchema: { type: "string", maxLength: 512 },
    verify: name => this.workspaceState.viewDetailContext?.type === "album" && this.workspaceState.viewDetailContext.name === name
  }, (name, options) => this.openDetail(() => this.workspace.viewAlbum(name), "songs", options));

  workspaceArtistOpen = command({
    id: "workspace.artist.open", risk: "local-write",
    description: "Show artist detail",
    inputSchema: { type: "string", maxLength: 512 },
    verify: name => this.workspaceState.viewDetailContext?.type === "artist" && this.workspaceState.viewDetailContext.name === name
  }, (name, options) => this.openDetail(() => this.workspace.viewArtist(name), "songs", options));

  workspacePlaylistSelect = command({
    id: "workspace.playlist.select", risk: "local-write", everyday: true,
    description: "Show playlist detail by persistent record ID",
    inputSchema: { type: "string", maxLength: 256 },
    verify: id => this.workspaceState.viewDetailContext?.type === "playlist" && this.workspaceState.viewDetailContext.id === id
  }, (id, options) => this.openDetail(() => this.workspace.viewPlaylist(id), "playlist", options));

  workspaceDetailClose = command({
    id: "workspace.detail.close", risk: "local-write", everyday: true,
    description: "Return to the current view catalog",
    inputSchema: empty,
    verify: () => this.workspaceState.viewDetailContext === null
  }, () => this.workspaceState.clearViewDetail());

  workspaceLibraryScan = command({
    id: "workspace.library.scan", risk: "local-write", everyday: true, evidence: "result", timeoutMs: 30000,
    description: "Look for new, changed and deleted files in the library's folders; the answer counts them (added, updated, removed)",
    inputSchema: empty
  }, () => this.workspace.scanLibrary());

  workspaceLibraryFoldersOpen = command({
    id: "workspace.library.folders.open", intents: ["choose the folders of my media library", "show the library folders"], risk: "local-write",
    description: "Open the dialog with the library's folders",
    inputSchema: empty,
    verify: () => this.workspaceState.activeModal === "library_folders"
  }, () => this.workspace.openLibraryFoldersModal());

  workspaceViewSelect = command({
    id: "workspace.view.select", risk: "local-write", everyday: true,
    description: "Select internal Media view",
    inputSchema: { type: "string", enum: ["home", "music", "video", "radio", "playlists", "queue"] },
    verify: view => this.workspaceState.activeTab === view
  }, view => this.workspace.navigateToTab(view));

  workspaceSearchSet = command({
    id: "workspace.search.set", risk: "local-write", everyday: true,
    description: "Search the current music/video/radio/playlist view and await loaded results; empty query clears search",
    inputSchema: { type: "string", maxLength: 512 },
    enabled: () => SEARCHABLE_VIEWS.includes(this.workspaceState.activeTab),
    verify: query => this.workspaceState.searchQuery === normalizeSearch(query) && (!this.workspace.inspectView || (!this.workspace.inspectView().loading && !this.workspace.inspectView().error && this.workspace.inspectView().searchQuery === normalizeSearch(query)))
  }, (query, options) => this.workspace.search(query, options));

  // The playing video fills the screen: the HTML Fullscreen API on the player (video plus Media's
  // own controls); WebKitGTK makes the window fullscreen. Verified from the document's real state.
  /** True while the video player itself is on screen (the Video view showing a video). */
  videoPlayerShown() {
    return Boolean(globalThis.document?.querySelector?.(".media-workspace-root.media-video-shown"));
  }

  workspaceFullscreenSet = command({
    id: "workspace.fullscreen.set", risk: "local-write",
    description: "Show the playing video fullscreen (true) or leave fullscreen (false); verifies the window's real fullscreen state",
    inputSchema: { type: "boolean" },
    // Only the video player on screen goes fullscreen: never from a list or
    // another view, even while a video is the current track.
    enabled: () => Boolean(this.videoFullscreen?.isActive()) || this.videoPlayerShown(),
    verify: value => ({ passed: Boolean(this.videoFullscreen?.isActive()) === value && this.workspaceState.isVideoFullscreen === value,
      evidence: { fullscreen: Boolean(this.videoFullscreen?.isActive()), source: "document.fullscreenElement" } })
  }, async value => {
    await this.videoFullscreen.set(value);
  });

  workspaceUrlOpen = command({
    id: "workspace.url.open", risk: "local-write",
    description: "Open network source dialog",
    inputSchema: empty,
    verify: () => this.workspaceState.activeModal === "open_url"
  }, () => this.workspace.openNetworkUrlModal());

  workspaceRadioOpen = command({
    id: "workspace.radio.open", risk: "local-write",
    description: "Open custom radio dialog",
    inputSchema: empty,
    verify: () => this.workspaceState.activeModal === "add_radio"
  }, () => this.workspace.openAddRadioModal());

  workspacePlaylistOpen = command({
    id: "workspace.playlist.open", risk: "local-write",
    description: "Open playlist creation dialog",
    inputSchema: empty,
    verify: () => this.workspaceState.activeModal === "create_playlist"
  }, () => this.workspace.openCreatePlaylistModal());

  workspaceModalClose = command({
    id: "workspace.modal.close", risk: "local-write", everyday: true,
    description: "Close current Media dialog",
    inputSchema: empty,
    verify: () => this.workspaceState.activeModal === null
  }, () => this.workspace.closeModal());

  workspaceSidebarToggle = command({
    id: "workspace.sidebar.toggle", risk: "local-write", everyday: true, evidence: "event",
    description: "Toggle sidebar visibility",
    inputSchema: empty
  }, () => this.workspaceState.toggleSidebar());

  queueAppend = command({
    id: "queue.append", risk: "local-write",
    description: "Append bounded media sources to the queue",
    inputSchema: { type: "array", maxItems: 50, items: { type: "string", maxLength: 4096 } },
    verify: (_sources, result) => result.revision === this.queue.revision && result.total === this.queue.items.length
  }, sources => { if (sources.some(source => !source.trim())) throw contractError("INVALID_COMMAND_INPUT", "Empty media source"); this.queue.enqueueLast(sources); return { revision: this.queue.revision, total: this.queue.items.length }; });

  queuePlayNext = command({
    id: "queue.play-next", risk: "local-write",
    description: "Put media sources into the queue right after what plays, also in shuffle",
    intents: ["play this next", "play this song after the current one"],
    inputSchema: { type: "array", maxItems: 50, items: { type: "string", maxLength: 4096 } },
    verify: (_sources, result) => result.revision === this.queue.revision && result.total === this.queue.items.length
  }, sources => { if (!sources.length || sources.some(source => !source.trim())) throw contractError("INVALID_COMMAND_INPUT", "Empty media source"); this.queue.enqueueNext(sources); return { revision: this.queue.revision, total: this.queue.items.length }; });

  queueRemove = command({
    id: "queue.remove", risk: "destructive",
    description: "Remove queue item only at the observed revision",
    inputSchema: indexed,
    verify: (_input, result) => result.total === this.queue.items.length
  }, input => { this.assertQueueCurrent(input); this.queue.removeAt(input.index); return { total: this.queue.items.length }; });

  queueMove = command({
    id: "queue.move", risk: "local-write", evidence: "result",
    description: "Reorder queue at the observed revision",
    inputSchema: { type: "object", additionalProperties: false, required: ["index", "to", "revision"], properties: {
        index: { type: "integer", minimum: 0, maximum: 100000 }, to: { type: "integer", minimum: 0, maximum: 100000 }, revision: { type: "integer", minimum: 0 } } }
  }, input => { this.assertQueueCurrent(input); if (input.to >= this.queue.items.length) throw contractError("INVALID_COMMAND_INPUT", "Queue destination not found"); this.queue.move(input.index, input.to); return { revision: this.queue.revision }; });

  queuePlay = command({
    id: "queue.play", risk: "local-write", everyday: true,
    description: "Play queue item at the observed revision",
    inputSchema: indexed,
    verify: () => this.queueItemPlays() && !this.playbackState.notice
  }, async (input, { signal }) => { this.assertQueueCurrent(input); await this.playback.playTrack(this.queue.select(input.index)); await waitForPlayback(this.playbackState, () => this.playbackState.status === "playing", signal); });

  queueClear = command({
    id: "queue.clear", risk: "destructive",
    description: "Stop current playback and clear the queue",
    inputSchema: empty,
    verify: () => this.queue.items.length === 0
  }, async () => { if (this.playback?.state.currentTrack) await this.playback.stop(); this.queue.clear(); });

  readQueueState = state({
    id: "queue.state",
    description: "Bounded queue page with the index of the item whose turn it is (-1 while something outside the queue plays before its next item); dynamic items are not static controls",
    inputSchema: { type: "object", additionalProperties: false, properties: { offset: { type: "integer", minimum: 0, maximum: 100000 }, limit: { type: "integer", minimum: 1, maximum: 50 } } },
    subscribe: notify => this.queue.subscribe(notify)
  }, ({ offset = 0, limit = 20 }) => ({ revision: this.queue.revision, total: this.queue.items.length, currentIndex: this.queue.playingIndex, offset,
        items: this.queue.items.slice(offset, offset + limit).map((item, index) => ({ index: offset + index,
          id: item.id ?? null, title: failureTitle(item), sourceUri: sourceOf(item) })) }));

  mediaPlayable = () => Boolean(this.playbackState.currentTrack || this.queue.getCurrent());
  mediaSeekable = () => Boolean(this.playbackState.currentTrack && !this.playbackState.currentTrack.isLive && this.playbackState.duration > 0);

  /** The queue's item is what plays, not something that was there before. */
  queueItemPlays() {
    const track = this.playbackState.currentTrack;
    return this.playbackState.status === "playing" && Boolean(track) && this.queue.playingIndex >= 0 && this.playback.currentItem === this.queue.getCurrent();
  }

  /** Opens one album, artist or playlist and waits for its songs: a name or id that the library doesn't have is refused. */
  async openDetail(open, holds, options) {
    const before = { tab: this.workspaceState.activeTab, detail: this.workspaceState.viewDetailContext };
    open();
    const refuse = (message) => {
      this.workspace.navigateToTab(before.tab);
      this.workspaceState.setViewDetail(before.detail);
      throw contractError("TARGET_NOT_FOUND", message);
    };
    if (!this.workspace.waitForContent) return;
    let content;
    try { content = await this.workspace.waitForContent(options); }
    catch (error) {
      if (holds === "playlist" && /Playlist not found/u.test(error?.message)) refuse("There is no playlist with this id");
      throw error;
    }
    if (holds === "songs" && !content.searchQuery && !content.collections.some(({ total }) => total > 0)) refuse("The library has no songs under this name");
  }

  assertQueueCurrent(input) {
    if (input.revision !== this.queue.revision) throw contractError("STALE_QUEUE", "Read queue.state again before editing");
    if (input.index >= this.queue.items.length) throw contractError("INVALID_COMMAND_INPUT", "Queue item not found");
  }

  /**
   * The sidebar toggle leads, the library search sits in the centre (disabled where the
   * view has nothing to search, by workspace.search.set's own enabled()), and the Add menu (network
   * stream, radio station, playlist) and Scan Library trail. Every item is a workspace command.
   */
  titlebarSpec() {
    return {
      leading: [
        { id: "workspace.sidebar.toggle", kind: "button", command: "workspace.sidebar.toggle", icon: "layout-sidebar", label: "Toggle Sidebar", priority: 95 }
      ],
      center: { id: "workspace.search.set", kind: "search", command: "workspace.search.set", param: "query", bare: true,
        placeholder: "Search songs, albums, artists, radio...", priority: 88, minWidth: 140, maxWidth: 320,
        value: () => this.workspaceState.searchQuery || "" },
      trailing: [
        { id: "media.add", kind: "menu", icon: "plus-lg", label: "Add", priority: 85, items: [
          { id: "open-url", command: "workspace.url.open", label: "Open URL", icon: "link-45deg" },
          { id: "add-radio", command: "workspace.radio.open", label: "Add Radio", icon: "broadcast-pin" },
          { id: "new-playlist", command: "workspace.playlist.open", label: "New Playlist", icon: "plus-square" }
        ] },
        { id: "workspace.library.scan", kind: "button", command: "workspace.library.scan", icon: "arrow-repeat", label: "Scan Library", priority: 60 }
      ]
    };
  }

  static styles = `${OsAppShellBase.styles}
    .media-workspace-root {
      width: 100%;
      height: 100%;
      display: flex;
      flex-direction: column;
      overflow: hidden;
      position: relative;
      background: var(--os-surface-0, #0f1117);
      color: var(--os-text-primary, #f1f5f9);
      font-family: var(--app-font-ui);
      user-select: none;
    }

    .media-layout-grid {
      display: flex;
      flex-direction: column;
      width: 100%;
      height: 100%;
      overflow: hidden;
    }

    /* ── Buttons ────────────────────────────────────────── */
    .media-btn {
      height: 28px;
      padding: 0 10px;
      border-radius: var(--os-radius-sm);
      border: 1px solid transparent;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 0.75rem;
      font-weight: 600;
      cursor: pointer;
      transition: all var(--os-motion-duration-fast) var(--os-motion-easing-standard);
      white-space: nowrap;
    }

    .media-btn-primary {
      background: var(--bs-primary, #6366f1);
      color: var(--os-on-color);
    }

    .media-btn-primary:hover {
      filter: brightness(1.1);
      transform: translateY(-1px);
    }

    .media-btn-ghost {
      background: var(--os-surface-2, rgba(255, 255, 255, 0.04));
      color: inherit;
      border-color: var(--os-border-color, rgba(255, 255, 255, 0.08));
    }

    .media-btn-ghost:hover {
      background: var(--os-hover-bg, rgba(255, 255, 255, 0.08));
    }

    .media-btn-icon {
      width: 28px;
      height: 28px;
      border-radius: var(--os-radius-sm);
      border: none;
      background: transparent;
      color: inherit;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      transition: all var(--os-motion-duration-fast) var(--os-motion-easing-standard);
      font-size: 0.875rem;
    }

    .media-btn-icon:hover {
      background: var(--os-hover-bg, rgba(255, 255, 255, 0.08));
    }

    .media-btn-icon.active {
      color: var(--bs-primary, #6366f1);
    }

    .spinning i {
      animation: spin 1s linear infinite;
    }

    @keyframes spin {
      100% { transform: rotate(360deg); }
    }

    /* ── Body (Sidebar + Content) ────────────────────────── */
    .media-body-container {
      flex: 1;
      min-height: 0;
      display: flex;
      overflow: hidden;
    }

    /* ── Sidebar ────────────────────────────────────────── */
    .media-sidebar {
      width: var(--os-sidebar-width);
      min-height: 100%;
      max-height: 100%;
      border-right: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.08));
      overflow-y: auto;
      transition: width var(--os-motion-duration-base) var(--os-motion-easing-standard), margin var(--os-motion-duration-base) var(--os-motion-easing-standard);
    }

    .media-sidebar-nav { display: flex; flex-direction: column; gap: var(--os-sidebar-section-gap); min-inline-size: 0; }

    .media-sidebar.collapsed {
      width: 0;
      padding: 0;
      overflow: hidden;
      border-right: none;
    }

    .media-sidebar-heading-action {
      display: flex;
      align-items: center;
      justify-content: space-between;
    }

    .media-badge {
      margin-inline-start: auto;
      font-size: 0.6875rem;
      padding: 1px 6px;
      border-radius: var(--os-radius-pill);
      background: var(--os-surface-2, rgba(255, 255, 255, 0.1));
      color: var(--os-text-muted, #94a3b8);
    }

    .media-sidebar-empty {
      padding: 8px 10px;
      font-size: 0.75rem;
      color: var(--os-text-muted, #64748b);
      font-style: italic;
    }

    /* ── Content Host ───────────────────────────────────── */
    .media-main-container {
      flex: 1;
      min-width: 0;
      display: flex;
      flex-direction: column;
      overflow: hidden;
      background: var(--os-surface-0, #0f1117);
    }

    .media-content-host {
      flex: 1;
      min-height: 0;
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }

    .media-view {
      flex: 1;
      min-height: 0;
      display: flex;
      flex-direction: column;
      overflow-y: auto;
      padding: 20px 24px;
    }

    .media-home-scroll {
      display: flex;
      flex-direction: column;
      gap: 28px;
    }

    .media-section {
      display: flex;
      flex-direction: column;
      gap: 12px;
    }

    .media-section-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
    }

    .media-section-title {
      font-size: 1.125rem;
      font-weight: 700;
      margin: 0;
      display: flex;
      align-items: center;
      gap: 8px;
    }

    .media-btn-link {
      background: transparent;
      border: none;
      color: var(--bs-primary, #6366f1);
      font-size: 0.8125rem;
      font-weight: 600;
      cursor: pointer;
    }

    .media-btn-link:hover {
      text-decoration: underline;
    }

    /* ── Hero Banner ────────────────────────────────────── */
    .media-hero-banner {
      padding: 32px;
      border-radius: var(--os-radius-md);
      background: linear-gradient(135deg, color-mix(in srgb, var(--os-accent) 20%, transparent) 0%, rgba(236, 72, 153, 0.15) 100%);
      border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.1));
      display: flex;
      align-items: center;
      gap: 24px;
    }

    .media-hero-icon {
      font-size: 3.5rem;
      color: var(--bs-primary, #6366f1);
    }

    .media-hero-title {
      font-size: 1.5rem;
      font-weight: 800;
      margin: 0 0 8px;
    }

    .media-hero-desc {
      font-size: 0.875rem;
      color: var(--os-text-muted, #94a3b8);
      margin: 0 0 16px;
      max-width: 540px;
      line-height: 1.5;
    }

    .media-hero-actions {
      display: flex;
      gap: 12px;
    }

    /* ── Grids & Cards ──────────────────────────────────── */
    .media-card-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(170px, 1fr));
      gap: 16px;
    }

    .media-grid-videos {
      grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
    }

    .media-album-card, .media-radio-card, .media-video-card, .media-playlist-card, .media-artist-card {
      background: var(--os-surface-1, rgba(255, 255, 255, 0.03));
      border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.06));
      border-radius: var(--os-card-radius);
      padding: 12px;
      cursor: pointer;
      transition: background var(--os-motion-duration-fast) var(--os-motion-easing-standard), border-color var(--os-motion-duration-fast) var(--os-motion-easing-standard);
      display: flex;
      flex-direction: column;
      gap: 10px;
    }

    .media-album-card:hover, .media-radio-card:hover, .media-video-card:hover, .media-playlist-card:hover, .media-artist-card:hover {
      background: var(--os-hover-bg, rgba(255, 255, 255, 0.08));
      border-color: color-mix(in srgb, var(--os-text-primary) 18%, transparent);
    }

    .media-album-art, .media-radio-art, .media-video-thumb, .media-playlist-art, .media-artist-avatar {
      position: relative;
      width: 100%;
      aspect-ratio: 1;
      border-radius: var(--os-radius-sm);
      overflow: hidden;
      background: var(--os-surface-2, rgba(255, 255, 255, 0.05));
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 2.5rem;
      color: var(--os-text-muted, #64748b);
    }

    .media-video-thumb {
      aspect-ratio: 16 / 9;
    }

    .media-artist-avatar {
      border-radius: 50%;
    }

    .media-album-art img, .media-radio-art img, .media-video-thumb img, .media-playlist-art img {
      width: 100%;
      height: 100%;
      object-fit: cover;
    }

    .media-radio-cover {
      width: 100%;
      height: 100%;
      position: absolute;
      inset: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      overflow: hidden;
      border-radius: var(--os-radius-sm);
    }

    .media-radio-img {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      object-fit: cover;
      z-index: 2;
      transition: opacity var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    }

    /* A small favicon (os-img-small, ImagePaintFix) is a centred icon on the station's gradient,
       not a blurry full-bleed picture. */
    .media-radio-img.os-img-small {
      inset: 0;
      margin: auto;
      width: 44%;
      height: 44%;
      object-fit: contain;
      border-radius: var(--os-radius-sm);
    }

    .media-radio-fallback-badge {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      text-align: center;
      gap: 3px;
      z-index: 1;
      padding: 8px;
    }

    .media-radio-fallback-icon {
      font-size: 1.5rem;
      color: color-mix(in srgb, var(--os-on-color) 70%, transparent);
    }

    .media-radio-fallback-text {
      font-size: 1.125rem;
      font-weight: 700;
      letter-spacing: 0.5px;
      color: var(--os-on-color);
      text-shadow: 0 2px 4px color-mix(in srgb, var(--os-shadow-color) 60%, transparent);
    }

    .media-radio-fallback-sub {
      font-size: 0.6875rem;
      font-weight: 600;
      color: color-mix(in srgb, var(--os-on-color) 70%, transparent);
      text-transform: uppercase;
      letter-spacing: 0.5px;
    }

    .media-play-overlay-btn {
      position: absolute;
      right: 10px;
      bottom: 10px;
      width: 40px;
      height: 40px;
      border-radius: 50%;
      background: var(--bs-primary, #6366f1);
      color: var(--os-on-color);
      border: none;
      box-shadow: 0 4px 12px color-mix(in srgb, var(--os-shadow-color) 40%, transparent);
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 1.25rem;
      z-index: 3; /* above a station's artwork (z-index 2) */
      opacity: 0;
      transform: translateY(6px);
      transition: all var(--os-motion-duration-fast) var(--os-motion-easing-standard);
      cursor: pointer;
    }

    .media-album-card:hover .media-play-overlay-btn,
    .media-radio-card:hover .media-play-overlay-btn,
    .media-video-card:hover .media-play-overlay-btn,
    .media-playlist-card:hover .media-play-overlay-btn,
    .media-artist-card:hover .media-play-overlay-btn {
      opacity: 1;
      transform: translateY(0);
    }

    .media-btn-fav {
      position: absolute;
      top: 8px;
      right: 8px;
      z-index: 3;
      background: color-mix(in srgb, var(--os-scrim-color) 50%, transparent);
      border-radius: 50%;
    }

    .media-btn-fav.active {
      color: #ec4899;
    }

    .media-card-title {
      font-size: 0.8125rem;
      font-weight: 600;
    }

    .media-card-subtitle {
      font-size: 0.75rem;
      color: var(--os-text-muted, #94a3b8);
    }

    .media-video-progress-bar {
      position: absolute;
      bottom: 0;
      left: 0;
      height: 4px;
      background: var(--bs-primary, #6366f1);
    }

    .media-video-badge-dur {
      position: absolute;
      right: 6px;
      bottom: 6px;
      padding: 2px 6px;
      border-radius: var(--os-radius-xs);
      background: color-mix(in srgb, var(--os-scrim-color) 75%, transparent);
      font-size: 0.6875rem;
      font-weight: 600;
      color: var(--os-on-color);
    }

    /* ── Subtabs ────────────────────────────────────────── */
    .media-subtab-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 16px;
      border-bottom: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.08));
      padding-bottom: 8px;
    }

    .media-subtabs {
      display: flex;
      gap: 6px;
    }

    .media-subtab {
      padding: 6px 14px;
      border-radius: var(--os-radius-sm);
      border: none;
      background: transparent;
      color: var(--os-text-muted, #94a3b8);
      font-size: 0.8125rem;
      font-weight: 600;
      cursor: pointer;
      transition: all var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    }

    .media-subtab:hover {
      color: var(--os-text-primary, #ffffff);
      background: var(--os-hover-bg, rgba(255, 255, 255, 0.06));
    }

    .media-subtab.active {
      background: var(--os-surface-2, rgba(255, 255, 255, 0.12));
      color: var(--os-text-primary, #ffffff);
    }

    /* ── Table (Songs / Queue) ──────────────────────────── */
    .media-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 0.8125rem;
    }

    .media-table th {
      text-align: start;
      padding: 8px 12px;
      font-size: 0.6875rem;
      font-weight: 700;
      color: var(--os-text-muted, #94a3b8);
      text-transform: uppercase;
      border-bottom: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.08));
    }

    .media-table-row {
      border-radius: var(--os-radius-sm);
      transition: background var(--os-motion-duration-fast) var(--os-motion-easing-standard), color var(--os-motion-duration-fast) var(--os-motion-easing-standard);
      cursor: pointer;
    }

    .media-table-row:hover {
      background: var(--os-hover-bg, rgba(255, 255, 255, 0.06));
    }

    .media-table-row.media-row-active {
      background: color-mix(in srgb, var(--bs-primary, #6366f1) 22%, transparent) !important;
      color: var(--os-on-color);
      font-weight: 600;
    }

    .media-table-row.media-row-active .media-row-title .media-truncate {
      color: var(--bs-primary, #6366f1) !important;
      font-weight: 700;
    }

    .media-table-row.media-row-active .media-row-num {
      color: var(--bs-primary, #6366f1) !important;
    }

    .media-row-playing-icon {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      color: var(--bs-primary, #6366f1);
      font-size: 0.875rem;
      animation: mediaPulse 1.2s ease-in-out infinite;
    }

    @keyframes mediaPulse {
      0%, 100% { transform: scale(1); opacity: 0.85; }
      50% { transform: scale(1.2); opacity: 1; filter: drop-shadow(0 0 4px var(--os-accent)); }
    }

    .media-table-row td {
      padding: 10px 12px;
      border-bottom: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.04));
    }

    .media-row-num {
      color: var(--os-text-muted, #64748b);
      font-size: 0.75rem;
      white-space: nowrap;
    }

    .media-song-row {
      display: flex;
      align-items: center;
      gap: 12px;
      padding: 8px 12px;
      border-radius: var(--os-radius-sm);
      background: var(--os-surface-1, rgba(255, 255, 255, 0.02));
      border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.04));
      cursor: pointer;
      transition: background var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    }

    .media-song-row:hover {
      background: var(--os-hover-bg, rgba(255, 255, 255, 0.06));
    }

    .media-song-thumb {
      width: 36px;
      height: 36px;
      border-radius: var(--os-radius-sm);
      background: var(--os-surface-2, rgba(255, 255, 255, 0.08));
      display: flex;
      align-items: center;
      justify-content: center;
      color: var(--bs-primary, #6366f1);
    }

    .media-song-info {
      flex: 1;
      min-width: 0;
    }

    .media-song-title {
      font-size: 0.8125rem;
      font-weight: 600;
    }

    .media-song-artist {
      font-size: 0.75rem;
      color: var(--os-text-muted, #94a3b8);
    }

    .media-song-duration {
      font-size: 0.75rem;
      color: var(--os-text-muted, #64748b);
    }

    /* ── Tags Cloud ─────────────────────────────────────── */
    .media-tags-cloud {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
    }

    .media-tag-pill {
      padding: 6px 12px;
      border-radius: var(--os-radius-pill);
      background: var(--os-surface-1, rgba(255, 255, 255, 0.05));
      border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.08));
      color: inherit;
      font-size: 0.75rem;
      font-weight: 500;
      cursor: pointer;
      transition: all var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    }

    .media-tag-pill:hover {
      background: var(--bs-primary, #6366f1);
      color: var(--os-on-color);
      border-color: transparent;
    }

    .media-tag-count {
      color: var(--os-text-muted, #94a3b8);
      font-size: 0.6875rem;
      margin-inline-start: 4px;
    }

    /* ── Detail View Header ─────────────────────────────── */
    .media-detail-header {
      display: flex;
      align-items: flex-end;
      gap: 20px;
      margin-bottom: 24px;
      padding-bottom: 20px;
      border-bottom: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.08));
    }

    .media-detail-art {
      width: 140px;
      height: 140px;
      border-radius: var(--os-radius-md);
      background: var(--os-surface-2, rgba(255, 255, 255, 0.06));
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 4rem;
      color: var(--bs-primary, #6366f1);
      box-shadow: 0 12px 32px color-mix(in srgb, var(--os-shadow-color) 40%, transparent);
    }

    .media-detail-info {
      flex: 1;
    }

    .media-detail-tag {
      font-size: 0.6875rem;
      font-weight: 700;
      color: var(--bs-primary, #6366f1);
      letter-spacing: 0.08em;
    }

    .media-detail-title {
      font-size: 1.75rem;
      font-weight: 800;
      margin: 4px 0 8px;
    }

    .media-detail-meta {
      font-size: 0.8125rem;
      color: var(--os-text-muted, #94a3b8);
      margin-bottom: 12px;
    }

    .media-detail-actions {
      display: flex;
      gap: 10px;
    }

    /* ── Video Player ───────────────────────────────────── */
    .media-video-player-wrapper {
      position: relative;
      width: 100%;
      height: 100%;
      min-height: 380px;
      background: var(--os-scrim-color);
      display: none;
      align-items: center;
      justify-content: center;
      border-radius: var(--os-radius-md);
      overflow: hidden;
    }

    .media-video-player-wrapper.active {
      display: flex;
      flex: 1;
    }

    .media-video-player-container {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      display: flex;
      align-items: center;
      justify-content: center;
      background: var(--os-scrim-color);
      overflow: hidden;
      z-index: 1;
    }

    .appmage-media-video-element {
      width: 100% !important;
      height: 100% !important;
      max-width: 100% !important;
      max-height: 100% !important;
      object-fit: contain !important;
      background: var(--os-scrim-color) !important;
      display: block !important;
      position: relative !important;
      z-index: 1 !important;
    }

    .appmage-media-video-element::-webkit-media-controls,
    .appmage-media-video-element::-webkit-media-controls-panel,
    .appmage-media-video-element::-webkit-media-controls-enclosure,
    .appmage-media-video-element::-webkit-media-controls-play-button,
    .appmage-media-video-element::-webkit-media-controls-start-playback-button,
    .appmage-media-video-element::-webkit-media-controls-timeline,
    .appmage-media-video-element::-webkit-media-controls-current-time-display,
    .appmage-media-video-element::-webkit-media-controls-time-remaining-display,
    .appmage-media-video-element::-webkit-media-controls-mute-button,
    .appmage-media-video-element::-webkit-media-controls-toggle-closed-captions-button,
    .appmage-media-video-element::-webkit-media-controls-volume-slider,
    .appmage-media-video-element::-webkit-media-controls-fullscreen-button {
      display: none !important;
      -webkit-appearance: none !important;
      opacity: 0 !important;
      pointer-events: none !important;
      visibility: hidden !important;
    }

    /* Subtitles are drawn at the picture's lower edge: above the controls while those show. */
    .media-video-player-wrapper:has(.media-video-overlay.visible) .appmage-media-video-element::-webkit-media-text-track-container { transform: translateY(-96px); }

    .media-video-overlay {
      position: absolute;
      inset: 0;
      background: linear-gradient(to bottom, color-mix(in srgb, var(--os-scrim-color) 70%, transparent) 0%, transparent 20%, transparent 80%, color-mix(in srgb, var(--os-scrim-color) 85%, transparent) 100%);
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      padding: 16px 20px;
      opacity: 0;
      transition: opacity var(--os-motion-duration-base) var(--os-motion-easing-standard);
      pointer-events: none;
      z-index: 10;
    }

    .media-video-overlay.visible {
      opacity: 1;
      pointer-events: auto;
    }

    /* Playing and idle: the controls are gone and so is the pointer. */
    .media-video-player-wrapper.media-controls-hidden,
    .media-video-player-wrapper.media-controls-hidden * { cursor: none !important; }

    /* Real fullscreen (HTML Fullscreen API on the player element). */
    .media-video-player-wrapper:fullscreen {
      inline-size: 100vw; block-size: 100vh; width: 100vw; height: 100vh;
      min-height: 0; border-radius: 0; background: var(--os-scrim-color);
    }
    .media-video-player-wrapper:-webkit-full-screen {
      inline-size: 100vw; block-size: 100vh; width: 100vw; height: 100vh;
      min-height: 0; border-radius: 0; background: var(--os-scrim-color);
    }
    .media-video-player-wrapper:fullscreen .media-video-overlay { padding: 24px 32px; }

    /* One set of controls: while the video is shown its overlay is the player's controls,
       so the footer playback bar is hidden (it returns for music and radio). */
    .media-workspace-root.media-video-shown .media-footer-container { display: none !important; }

    .media-video-overlay-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
    }

    .media-video-title {
      font-size: 1.125rem;
      font-weight: 700;
      color: var(--os-on-color);
      text-shadow: 0 1px 3px color-mix(in srgb, var(--os-shadow-color) 80%, transparent);
    }

    .media-video-controls-row {
      display: flex;
      align-items: center;
      gap: 12px;
      color: var(--os-on-color);
    }

    .media-video-overlay-bottom { display: flex; flex-direction: column; gap: 6px; }
    .media-video-overlay .media-btn-icon { width: 36px; height: 36px; font-size: 1.125rem; color: var(--os-on-color); }
    .media-video-overlay .media-btn-icon:focus-visible,
    .media-video-overlay input[type="range"]:focus-visible { outline: 2px solid var(--bs-primary, #6366f1); outline-offset: 2px; }
    .media-video-volume-slider { inline-size: 90px; accent-color: var(--bs-primary, #6366f1); }
    .media-video-time { font-size: 0.8125rem; font-variant-numeric: tabular-nums; white-space: nowrap;
      text-shadow: 0 1px 3px color-mix(in srgb, var(--os-shadow-color) 80%, transparent); }
    .media-video-controls-spacer { flex: 1; }
    .media-subtitles { position: relative; display: flex; }
    .media-subtitles-menu { position: absolute; inset-inline-end: 0; inset-block-end: 44px; min-width: 200px; max-width: min(340px, 80vw); max-height: 50vh; overflow-y: auto; padding: 6px; border-radius: var(--os-radius-sm); background: var(--os-surface-1); border: 1px solid var(--os-border-color); }
    .media-subtitles-menu[hidden] { display: none; }
    .media-subtitles-menu button { display: flex; gap: 8px; inline-size: 100%; padding: 7px 10px; border: 0; border-radius: var(--os-radius-sm); background: none; color: var(--os-text-primary); text-align: start; overflow-wrap: anywhere; cursor: pointer; }
    .media-subtitles-menu button:hover { background: var(--os-hover-bg); }
    .media-subtitles-menu button:focus-visible { outline: 2px solid var(--os-accent); outline-offset: -2px; }
    .media-subtitles-menu button i { visibility: hidden; }
    .media-subtitles-menu button[aria-checked="true"] i { visibility: visible; }
    .media-subtitles-status { margin: 0; padding: 4px 10px; color: var(--os-text-primary); }
    .media-subtitles-status:empty { display: none; }

    .media-video-scrub {
      display: flex;
    }

    .media-video-seek-slider {
      width: 100%;
      accent-color: var(--bs-primary, #6366f1);
    }

    .media-video-catalog.hidden {
      display: none !important;
    }

    /* ── Playback Bottom Bar ────────────────────────────── */
    .media-playback-bar {
      height: 76px;
      background: var(--os-surface-1, #161822);
      border-top: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.08));
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0 20px;
      gap: 20px;
      z-index: 20;
      contain: layout paint;
    }

    .media-oscilloscope-container {
      width: 110px;
      height: 34px;
      border-radius: var(--os-radius-sm);
      overflow: hidden;
      background: color-mix(in srgb, var(--os-scrim-color) 25%, transparent);
      border: 1px solid color-mix(in srgb, var(--os-text-primary) 5%, transparent);
      flex-shrink: 0;
      contain: strict;
    }

    .media-oscilloscope-canvas {
      color: var(--os-accent-default);
      display: block;
      width: 100%;
      height: 100%;
      contain: strict;
    }

    .media-bar-info {
      display: flex;
      align-items: center;
      gap: 12px;
      flex: 1 1 300px;
      min-width: 0;
    }

    .media-bar-art {
      width: 46px;
      height: 46px;
      border-radius: var(--os-radius-sm);
      object-fit: cover;
      flex-shrink: 0;
    }

    .media-bar-art-placeholder {
      background: var(--os-surface-2, rgba(255, 255, 255, 0.06));
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 1.25rem;
      color: var(--os-text-muted, #94a3b8);
      border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.06));
    }

    .media-bar-meta {
      flex: 1;
      min-width: 0;
    }

    .media-bar-title {
      font-size: 0.8125rem;
      font-weight: 600;
    }

    .media-bar-artist {
      font-size: 0.75rem;
      color: var(--os-text-muted, #94a3b8);
    }

    .media-bar-center {
      flex: 1 1 460px;
      max-width: 580px;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 6px;
    }

    .media-bar-controls {
      display: flex;
      align-items: center;
      gap: 16px;
    }

    .media-btn-play-pause {
      width: 36px;
      height: 36px;
      border-radius: 50%;
      background: var(--os-on-color);
      color: #0f1117;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 1.125rem;
      border: none;
      cursor: pointer;
      transition: all var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    }

    .media-btn-play-pause:hover {
      background: #f1f5f9;
      transform: scale(1.06);
    }

    .media-bar-scrub {
      width: 100%;
      display: flex;
      align-items: center;
      gap: 10px;
    }

    .media-time-label {
      font-size: 0.6875rem;
      color: var(--os-text-muted, #94a3b8);
      font-variant-numeric: tabular-nums;
      width: 34px;
      text-align: center;
    }

    .media-seek-container {
      position: relative;
      flex: 1;
      height: 16px;
      display: flex;
      align-items: center;
      cursor: pointer;
    }

    .media-seek-track {
      position: absolute;
      width: 100%;
      height: 4px;
      border-radius: var(--os-radius-pill);
      background: var(--os-surface-2, rgba(255, 255, 255, 0.12));
      overflow: hidden;
      pointer-events: none;
      transition: height var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    }

    .media-seek-buffer {
      position: absolute;
      height: 100%;
      border-radius: var(--os-radius-pill);
      background: color-mix(in srgb, var(--os-text-primary) 20%, transparent);
    }

    .media-seek-progress {
      position: absolute;
      height: 100%;
      border-radius: var(--os-radius-pill);
      background: var(--bs-primary, #6366f1);
    }

    .media-seek-slider {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      opacity: 0;
      cursor: pointer;
      margin: 0;
      z-index: 5;
    }

    .media-seek-container:hover .media-seek-track {
      height: 6px;
    }

    .media-bar-right {
      display: flex;
      align-items: center;
      gap: 10px;
      flex: 1 1 300px;
      justify-content: flex-end;
    }

    .media-rate-label {
      font-size: 0.6875rem;
      font-weight: 700;
    }

    .media-volume-wrapper {
      display: flex;
      align-items: center;
      gap: 4px;
    }

    .media-volume-slider {
      width: 72px;
      accent-color: var(--bs-primary, #6366f1);
      cursor: pointer;
    }

    /* ── Modals ─────────────────────────────────────────── */
    .media-modals-host {
      position: fixed;
      inset: 0;
      pointer-events: none;
      z-index: 100;
    }

    .media-modal-backdrop {
      position: fixed;
      inset: 0;
      background: color-mix(in srgb, var(--os-scrim-color) 60%, transparent);
      backdrop-filter: blur(8px);
      display: flex;
      align-items: center;
      justify-content: center;
      pointer-events: auto;
      animation: fadeIn var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    }

    .media-modal-box {
      width: 440px;
      max-width: 90vw;
      background: var(--os-surface-1, #1e222d);
      border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.12));
      border-radius: var(--os-radius-md);
      box-shadow: 0 20px 48px color-mix(in srgb, var(--os-shadow-color) 50%, transparent);
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }

    .media-modal-header {
      padding: 16px 20px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      border-bottom: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.08));
    }

    .media-modal-title {
      font-size: 1rem;
      font-weight: 700;
      margin: 0;
      display: flex;
      align-items: center;
      gap: 8px;
    }

    .media-modal-body {
      padding: 20px;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }

    .media-modal-desc {
      font-size: 0.8125rem;
      color: var(--os-text-muted, #94a3b8);
      margin: 0;
      line-height: 1.45;
    }

    .media-form-group {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }

    .media-form-group label {
      font-size: 0.75rem;
      font-weight: 600;
      color: var(--os-text-muted, #94a3b8);
    }

    .media-modal-input {
      width: 100%;
      height: var(--os-field-height);
      padding: 0 12px;
      border-radius: var(--os-field-radius);
      border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.12));
      background: var(--os-surface-2, rgba(255, 255, 255, 0.06));
      color: inherit;
      font-size: var(--os-field-size);
      outline: none;
    }

    .media-modal-input:focus {
      border-color: var(--bs-primary, #6366f1);
      box-shadow: 0 0 0 2px color-mix(in srgb, var(--os-accent) 25%, transparent);
    }

    .media-modal-footer {
      padding: 12px 20px;
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 10px;
      border-top: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.08));
      background: var(--os-surface-2, rgba(0, 0, 0, 0.15));
    }

    /* ── Empty & Loading States ─────────────────────────── */
    .media-empty-view {
      flex: 1;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      text-align: center;
      padding: 40px 20px;
      color: var(--os-text-muted, #94a3b8);
    }

    .media-empty-view i {
      font-size: 3rem;
      margin-bottom: 12px;
      opacity: 0.6;
    }

    .media-empty-view h3 {
      font-size: 1.125rem;
      font-weight: 700;
      margin: 0 0 6px;
      color: var(--os-text-primary, #ffffff);
    }

    .media-empty-view p {
      font-size: 0.8125rem;
      margin: 0 0 16px;
      max-width: 360px;
    }

    .media-loading-state {
      flex: 1;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 12px;
      color: var(--os-text-muted, #94a3b8);
      font-size: 0.8125rem;
    }

    .media-spinner {
      width: 28px;
      height: 28px;
      border-radius: 50%;
      border: 3px solid color-mix(in srgb, var(--os-text-primary) 10%, transparent);
      border-top-color: var(--bs-primary, #6366f1);
      animation: spin 800ms linear infinite;
    }

    .media-truncate {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .media-view :is(.media-table-row, .media-song-row, .media-album-card, .media-artist-card, .media-video-card, .media-playlist-card, .media-radio-card, .media-genre-card):focus-visible { outline: 2px solid var(--os-accent); outline-offset: -2px; }
    :is(.media-album-card, .media-artist-card, .media-video-card, .media-playlist-card, .media-radio-card):is(:focus-visible, :focus-within) .media-play-overlay-btn { opacity: 1; transform: none; }
    .media-video-card:is(:focus-visible, :focus-within) .media-btn-video-menu { opacity: 1; }
    .media-view-status { min-height: 1.25rem; margin: 4px 0 0; }
    button.media-menu-item, button.media-playlist-select-item { width: 100%; border: 0; background: none; font-family: inherit; text-align: start; color: inherit; }
    .media-menu-item:focus-visible, .media-playlist-select-item:focus-visible { outline: 2px solid var(--os-accent); outline-offset: -2px; }
    .media-playlist-select-item { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 10px 14px; margin-bottom: 6px; border-radius: var(--os-radius-sm); cursor: pointer; }
    button.media-playlist-select-item { background: var(--os-surface-1, rgba(255, 255, 255, 0.03)); }
    button.media-playlist-select-item:hover { background: var(--os-hover-bg, rgba(255, 255, 255, 0.08)); }
    .media-folder-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; max-height: 40vh; overflow-y: auto; }
    .media-folder-list li { display: flex; align-items: center; gap: 10px; }
    .media-folder-path { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
    .media-folder-count { color: var(--os-text-secondary); white-space: nowrap; font-size: 0.75rem; }
    .media-folder-status { min-height: 1.25rem; margin: 0; }
    .oas-root .media-modal-box .media-btn span { display: inline; }

    /* What did not play, above the playback bar and over the video of the mini window. */
    .media-notice { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 8px 12px; position: relative; z-index: 31;
      background: var(--os-surface-2); color: var(--os-text-primary); border-block-start: 1px solid var(--os-border-color); font-size: 0.8125rem; }
    .media-notice[hidden] { display: none; }
    .media-notice > i { color: var(--bs-warning); }
    .media-notice-text { flex: 1 1 12rem; min-width: 0; overflow-wrap: anywhere; }
    .oas-root .media-notice .media-btn span { display: inline; }

    @keyframes fadeIn {
      from { opacity: 0; }
      to { opacity: 1; }
    }

    @media (max-width: 768px) {
      .media-btn span { display: none; }
      .media-bar-info { width: 160px; }
      .media-bar-right { width: 140px; }
      .media-volume-wrapper { display: none; }
    }

    /* The playback bar on tablet and phone widths. Keyed on the app shell's size class,
       so it follows the window (and a phone's remote session), not the screen. The visualizer is
       decoration: it steps out first and never covers the controls. */
    .oas-root:is([data-os-size="tablet"], [data-os-size="phone"]) .media-oscilloscope-container { display: none; }
    .oas-root[data-os-size="tablet"] .media-btn span { display: none; }
    .oas-root[data-os-size="tablet"] .media-playback-bar { gap: 12px; padding: 0 12px; }
    .oas-root[data-os-size="tablet"] .media-bar-info { flex: 0 1 180px; width: auto; }
    .oas-root[data-os-size="tablet"] .media-bar-center { flex: 1 1 0; }
    .oas-root[data-os-size="tablet"] .media-bar-right { flex: 0 0 auto; width: auto; gap: 6px; }
    .oas-root[data-os-size="tablet"] .media-volume-wrapper { display: none; }
    /* Phone: two rows -- what is playing beside play/pause and skip, then the seek bar. */
    .oas-root[data-os-size="phone"] .media-playback-bar { height: auto; flex-wrap: wrap; padding: 8px 12px; gap: 6px 8px; }
    .oas-root[data-os-size="phone"] .media-bar-info { flex: 1 1 0; width: auto; min-width: 0; gap: 10px; }
    .oas-root[data-os-size="phone"] .media-bar-art { width: 40px; height: 40px; }
    .oas-root[data-os-size="phone"] .media-bar-center { display: contents; }
    .oas-root[data-os-size="phone"] .media-bar-controls { order: 1; gap: 2px; }
    .oas-root[data-os-size="phone"] .media-bar-right { order: 1; flex: 0 0 auto; width: auto; gap: 2px; }
    .oas-root[data-os-size="phone"] .media-bar-scrub { order: 2; flex: 1 0 100%; }
    .oas-root[data-os-size="phone"] :is(.media-btn-shuffle, .media-btn-repeat, .media-btn-rate, .media-volume-wrapper, .media-btn-pip) { display: none; }
    .oas-root[data-os-size="phone"] .media-playback-bar .media-btn-icon { width: 40px; height: 40px; }

    /* Mini window -- the playing video fills it (its own controls on hover); otherwise
       only the playback bar. */
    .oas-root[data-window-mode="mini"] .media-sidebar-container { display: none !important; }
    .oas-root[data-window-mode="mini"]:not(:has(.media-video-active)) .media-main-container { display: none !important; }
    .oas-root[data-window-mode="mini"]:has(.media-video-active) .media-footer-container { display: none !important; }
    .oas-root[data-window-mode="mini"] .media-video-player-wrapper.active { position: fixed; inset: var(--oas-chrome-h, 32px) 0 0 0; inline-size: auto; block-size: auto; height: auto; min-height: 0; z-index: 30; border-radius: 0; }
    .oas-root[data-window-mode="mini"] .media-btn-video-close { display: none; }
  `;

  constructor(config = {}) {
    super({
      appId: "org.appmage.Media",
      title: "Media",
      tabsEnabled: false,
      menuEnabled: true,
      titlebar: (app) => app.titlebarSpec(),
      mini: { width: 480, height: 300 },
      ...config
    });

    this.workspaceState = new MediaWorkspaceState();
    this.playback = typeof window !== "undefined" ? window.__appmage_active_media_playback__ || null : null;
    this.playbackState = this.playback?.state || new MediaPlaybackState();
    this.queue = this.playback?.queue || new MediaQueueController();
    this.sourceResolver = this.playback?.resolver || null;
    this.workspace = new MediaWorkspaceController({ workspaceState: this.workspaceState, playbackController: this.playback, appClient: this.appClient });
    this.shortcuts = null;
    this.sessionCoordinator = null;
    this.workspaceView = null;
    this.applyStyles("OsMediaApp-style", this.constructor.styles);
  }

  async initialize() {
    await super.initialize();

    if (this.appClient && typeof this.appClient.rpc !== "function") {
      this.appClient.rpc = (method, params) => {
        if (typeof this.appClient.rpcClient?.call === "function") {
          return this.appClient.rpcClient.call(method, params);
        }
        if (typeof this.appClient.callRpc === "function") {
          return this.appClient.callRpc(method, params);
        }
        throw new Error(`RPC unavailable for ${method}`);
      };
    }

    this.createShell();
    if (!this.playback) {
      this.sourceResolver = new MediaSourceResolver(this.appClient);
      this.playback = new MediaPlaybackController({
        playbackState: this.playbackState, queueController: this.queue,
        sourceResolver: this.sourceResolver, appClient: this.appClient
      });
    }
    this.workspace.playback = this.playback;
    this.workspace.appClient = this.appClient;

    this.workspace.openFile = () => this.openNativeFileDialog();
    this.workspace.dialogs = { prompt: (...args) => this.promptDialog(...args), destructive: (...args) => this.destructiveDialog(...args) };
    this.workspace.chooseSubtitles = async () => [await this.showFileSelectorDialog("open-file", [...SUBTITLE_EXTENSIONS], { title: this.t("Choose a subtitle file") })].flat()[0] || null;
    this.workspace.chooseFolder = async () => [await this.showFileSelectorDialog("open-folder", [], { title: this.t("Add a folder to the library") })].flat()[0] || null;
    this.workspace.commands = this.applicationContract;

    this.videoFullscreen = new MediaVideoFullscreen({
      workspaceState: this.workspaceState,
      getTarget: () => this.workspaceView?.element.querySelector(".media-video-player-wrapper.active") || null
    });
    this.appClient?.hotkeys?.useSpace?.();
    this.shortcuts = new MediaShortcutManager(this.applicationContract, error => this.log.warn("Media command failed", { code: error.code, message: error.message }), {
      isVideoFullscreen: () => this.videoFullscreen.isActive(),
      canFullscreen: () => this.videoPlayerShown(),
      toggleSubtitles: () => { if (this.videoPlayerShown()) void this.playback.subtitleManager.toggle().catch(error => this.log.warn("Subtitles could not be shown", { error: error?.message })); },
      closeWindow: () => this.closeWindow()
    });
    this.sessionCoordinator = new MediaSessionCoordinator({
      playbackState: this.playbackState,
      playbackController: this.playback,
      appClient: this.appClient
    });

    this.setMenuModel(this.buildMenuModel());

    this.workspaceView = new MediaWorkspaceView({
      workspaceState: this.workspaceState,
      workspaceController: this.workspace,
      playbackState: this.playbackState,
      playbackController: this.playback,
      queueController: this.queue,
      appClient: this.appClient,
      commands: this.applicationContract,
      onCommandError: error => this.log.warn("Media command failed", { code: error.code, message: error.message })
    });

    this.workspaceHost.appendChild(this.workspaceView.element);
    this.workspace.inspectView = input => this.workspaceView.contentHost.snapshot(input);
    this.workspace.refreshPlaylists = () => this.workspaceView.sidebar.refreshPlaylists();
    this.workspace.refreshView = async () => {
      this.workspaceView.contentHost.refresh();
      await this.workspace.refreshPlaylists();
    };
    this.workspace.getVisualizerMode = () => this.workspaceView.playbackBar.visualizerMode;
    this.workspace.waitForContent = options => this.workspaceView.contentHost.waitForContent(options);
    this.workspace.setVisualizerMode = mode => this.workspaceView.playbackBar._setVisualizerMode(mode);

    this.shortcuts.attach(window);
    this.sessionCoordinator.attach();

    // Restore previously saved session state (active tab, queue, filters, volume, tracks)
    this._restoreSessionState();

    // Subscribe to state changes for seamless automatic persistence
    this._mediaCleanups = [
      this.workspaceState.subscribe(() => { this.uiController?.setCurrentView(this.workspaceState.activeTab); this._saveSessionState(); }),
      this.queue.subscribe(() => this._saveSessionState()),
      this.playbackState.subscribeState(() => this._saveSessionState())
    ];
    this.uiController?.setCurrentView(this.workspaceState.activeTab);

    this._unsubClose = window.AppMageWindow?.onClose?.(() => this._handleWindowClose());
    this._beforeUnload = () => this._handleWindowClose();
    window.addEventListener("beforeunload", this._beforeUnload);

    // Songs and videos that came or went since: looked for now and when the window is used again.
    const lookForFiles = () => void this.workspace.scanLibrary({ ifOlderThanSeconds: 60 }).catch(error => this.log.warn("Media: the library could not be scanned", { error: error?.message }));
    window.addEventListener("focus", lookForFiles);
    this._mediaCleanups.push(() => window.removeEventListener("focus", lookForFiles));
    lookForFiles();

    // What the window was opened with
    const fileParam = this.launchIntent.file;
    const tabParam = this.launchParameter("tab");

    if (tabParam) {
      this.workspace.navigateToTab(tabParam);
    }

    if (fileParam) {
      Promise.resolve(this.playback.playTrack(fileParam)).then(() => this.showPlayingSection()).catch(() => {});
    }

    // A file opened in Media while this window is open (Files, "play it" when a render is done):
    // the desktop delivers it here instead of starting a new window.
    this.listenForOpenRequests(this.appClient?.rpcClient?.socket, this.launchParameter("windowInstanceId"));
  }

  /** The window shows the section of what is playing (Internet Radio, Music or Video Library: viewForTrack). */
  showPlayingSection() {
    const view = viewForTrack(this.playbackState?.currentTrack);
    if (view && this.workspaceState?.activeTab !== view) this.workspace?.navigateToTab?.(view);
  }

  /** A window started hidden (a background command) is shown: a video is playing in it. */
  showOwnWindow() {
    if (typeof document === "undefined" || document.visibilityState !== "hidden") return;
    const id = new URLSearchParams(globalThis.location?.search || "").get("windowInstanceId");
    const desktop = globalThis.window?.webkit?.messageHandlers?.desktop;
    if (id && desktop) desktop.postMessage(JSON.stringify({ action: "configure_window", id, properties: { visible: true } }));
  }

  /** Plays each file the desktop opens into this window ("app:open-tab"). */
  listenForOpenRequests(socket, windowInstanceId) {
    if (!socket?.on) return;
    this._openRequestHandler = (event) => {
      const file = openRequestFile(event, { windowInstanceId });
      if (!file) return;
      this.log.info("Media: playing a file opened in this window", { file });
      return Promise.resolve(this.playback.playTrack(file, { resume: false })).then(() => this.showPlayingSection()).catch((error) => this.log.warn("Media: could not play the opened file", { file, error: error?.message }));
    };
    socket.on("app:open-tab", this._openRequestHandler);
  }

  _saveSessionState() {
    try {
      const state = {
        activeTab: this.workspaceState?.activeTab || "home",
        activeMusicSubtab: this.workspaceState?.activeMusicSubtab || "songs",
        activeRadioSubtab: this.workspaceState?.activeRadioSubtab || "explore",
        searchQuery: this.workspaceState?.searchQuery || "",
        viewDetailContext: this.workspaceState?.viewDetailContext || null,
        queue: this.queue?.items || [],
        currentIndex: this.queue?.currentIndex ?? -1,
        waiting: Boolean(this.queue?.waiting),
        currentTrack: this.playbackState?.currentTrack || null,
        position: this.playbackState?.position || 0,
        status: this.playbackState?.status || "idle",
        repeatMode: this.playbackState?.repeatMode || "off",
        shuffle: this.playbackState?.shuffle || false
      };
      localStorage.setItem("appmage.media.session_state", JSON.stringify(state));
    } catch {}
  }

  _restoreSessionState() {
    try {
      const raw = localStorage.getItem("appmage.media.session_state");
      if (!raw) return;
      const state = JSON.parse(raw);
      if (!state) return;

      if (state.activeTab) {
        this.workspace?.navigateToTab(state.activeTab);
      }
      if (state.activeMusicSubtab) {
        this.workspaceState?.setMusicSubtab(state.activeMusicSubtab);
      }
      if (state.activeRadioSubtab) {
        this.workspaceState?.setRadioSubtab(state.activeRadioSubtab);
      }
      if (state.viewDetailContext) {
        this.workspaceState?.setViewDetail(state.viewDetailContext);
      }
      if (Array.isArray(state.queue) && state.queue.length > 0) {
        this.queue?.setQueue(state.queue, typeof state.currentIndex === "number" ? state.currentIndex : 0);
        if (state.waiting) this.queue?.waitForTurn();
      }
      // Volume and mute are the computer's own: the player reads them, and opening Media never sets them back.
      if (state.repeatMode) {
        this.playbackState?.setRepeatMode(state.repeatMode);
      }
      if (state.shuffle) {
        this.playbackState?.setShuffle(state.shuffle);
      }
      if (state.currentTrack) {
        // A local file that is gone (moved to the Trash, or a render not written yet) is not put back.
        this._checkRestoredTrack(state.currentTrack);
        this.playbackState?.setTrack(state.currentTrack);
        if (this.playback) {
          this.playback.activeBackend = state.currentTrack.kind === "video" ? this.playback.videoBackend : this.playback.audioBackend;
          if (this.playback.audioBackend) {
            this.playback.audioBackend.currentTrack = state.currentTrack;
            this.playback.audioBackend._loaded = false;
          }
        }
        if (typeof state.position === "number") {
          this.playbackState?.setPosition(state.position, state.currentTrack.duration || 0);
        }
        this.playbackState?.setStatus("paused");
      }
      this.workspaceView?.playbackBar?.update();
      this.workspaceView?.contentHost?.update();
      this.workspaceView?.sidebar?.update();
      this.workspaceView?.header?.update();
    } catch (err) {
      this.log.warn("Could not restore session state:", err);
    }
  }

  async _checkRestoredTrack(track) {
    const exists = (uri) => this.appClient.rpc("MediaRpc.resolveResource", { uri }).then(() => true, () => false);
    const kept = await keepRestoredTrack(track, exists);
    if (kept || this.playbackState?.currentTrack !== track || this.playbackState?.status === "playing") return;
    this.log.info("Media: the last played file is gone; not restoring it", { file: track.sourceUri || track.uri });
    this.playbackState.setTrack(null);
    this.playbackState.setStatus("idle");
    this.workspaceView?.playbackBar?.update();
  }

  buildMenuModel() {
    const menus = [
      {
        id: "media",
        label: this.t("Media"),
        items: [
          { id: "open-file", commandId: "workspace.file.open", label: this.t("Open File..."), icon: "folder2-open", shortcut: "Ctrl+O" },
          { id: "open-url", commandId: "workspace.url.open", label: this.t("Open Network Stream..."), icon: "link-45deg", shortcut: "Ctrl+U" },
          { id: "add-radio", commandId: "workspace.radio.open", label: this.t("Add Custom Radio Station..."), icon: "broadcast-pin" },
          { id: "new-playlist", commandId: "workspace.playlist.open", label: this.t("New Playlist..."), icon: "plus-square" },
          { type: "separator" },
          { id: "library-folders", commandId: "workspace.library.folders.open", label: this.t("Library Folders..."), icon: "folder2" },
          { id: "rescan", label: this.t("Rescan Library"), icon: "arrow-repeat", action: () => this.workspace.scanLibrary() },
          { type: "separator" },
          { id: "close", label: this.t("Close"), icon: "x-lg", shortcut: "Ctrl+Q", action: () => this.closeWindow() }
        ]
      },
      {
        id: "playback",
        label: this.t("Playback"),
        items: [
          { id: "toggle", commandId: "playback.toggle", label: this.t("Play / Pause"), icon: "play-pause-fill", shortcut: "Space" },
          { id: "next", commandId: "playback.next", label: this.t("Next Track"), icon: "skip-end-fill", shortcut: "N" },
          { id: "prev", commandId: "playback.previous", label: this.t("Previous Track"), icon: "skip-start-fill", shortcut: "P" },
          { type: "separator" },
          { id: "seek-fwd", commandId: "playback.seek.relative", commandInput: 5, label: this.t("Seek Forward 5s"), icon: "arrow-clockwise", shortcut: "Right" },
          { id: "seek-back", commandId: "playback.seek.relative", commandInput: -5, label: this.t("Seek Backward 5s"), icon: "arrow-counterclockwise", shortcut: "Left" },
          { type: "separator" },
          { id: "vol-up", commandId: "playback.volume.adjust", commandInput: 0.05, label: this.t("Volume Up"), icon: "volume-up-fill", shortcut: "Up" },
          { id: "vol-down", commandId: "playback.volume.adjust", commandInput: -0.05, label: this.t("Volume Down"), icon: "volume-down-fill", shortcut: "Down" },
          { id: "mute", commandId: "playback.muted.toggle", label: this.t("Mute / Unmute"), icon: "volume-mute-fill", shortcut: "M" },
          { type: "separator" },
          { id: "repeat", commandId: "playback.repeat.cycle", label: this.t("Toggle Repeat"), icon: "repeat" },
          { id: "shuffle", commandId: "playback.shuffle.toggle", label: this.t("Toggle Shuffle"), icon: "shuffle" }
        ]
      },
      {
        id: "view",
        label: this.t("View"),
        items: [
          { id: "nav-home", label: this.t("Home"), icon: "house-door-fill", action: () => this.workspace.navigateToTab("home") },
          { id: "nav-music", label: this.t("Music Library"), icon: "music-note-beamed", action: () => this.workspace.navigateToTab("music") },
          { id: "nav-video", label: this.t("Video Library"), icon: "film", action: () => this.workspace.navigateToTab("video") },
          { id: "nav-radio", label: this.t("Internet Radio"), icon: "broadcast", action: () => this.workspace.navigateToTab("radio") },
          { id: "nav-playlists", label: this.t("Playlists"), icon: "collection-play-fill", action: () => this.workspace.navigateToTab("playlists") },
          { id: "nav-queue", label: this.t("Play Queue"), icon: "music-note-list", action: () => this.workspace.navigateToTab("queue") },
          { type: "separator" },
          { id: "fullscreen", label: this.t("Toggle Fullscreen"), icon: "arrows-fullscreen", shortcut: "F", action: () => this.applicationContract.execute("workspace.fullscreen.set", !this.videoFullscreen?.isActive()).catch(error => this.log.warn("Media command failed", { code: error.code, message: error.message })) }
        ]
      }
    ];
    return menus;
  }

  async openNativeFileDialog() {
    try {
      const path = await this.showFileSelectorDialog("open-file", [...OPEN_EXTENSIONS]);
      if (path) await this.playback.playTrack(path);
    } catch (err) {
      this.log.error("Media file picker failed:", err);
    }
  }

  _handleWindowClose() {
    if (this._mediaClosed) return;
    this._mediaClosed = true;
    this._saveSessionState();
    this.sessionCoordinator?.detach(); // tells the OS this player is gone
    this.applicationContract?.destroy();
    this.workspaceView?.destroy();
    for (const cleanup of this._mediaCleanups || []) cleanup();
    this._unsubClose?.();
    window.removeEventListener("beforeunload", this._beforeUnload);
    this.playback?.destroy();
  }

  /** Where a film stopped is saved every ten seconds; a window that closes in between says it too. */
  async keepLastChanges(options) {
    await Promise.all([super.keepLastChanges(options), this.playback?.saveResumePoint()]);
  }

  destroy() {
    if (this._openRequestHandler) this.appClient?.rpcClient?.socket?.off?.("app:open-tab", this._openRequestHandler);
    this.shortcuts?.detach(window);
    this.videoFullscreen?.destroy();
    this.sessionCoordinator?.detach();
    this._handleWindowClose();
    super.destroy();
  }
}

export default OsMediaApp;
