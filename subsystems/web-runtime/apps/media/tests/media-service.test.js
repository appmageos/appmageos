import { describe, it, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

import { MediaDatabase } from "../src/server/services/media/MediaDatabase.js";
import { RadioDirectoryService } from "../src/server/services/media/RadioDirectoryService.js";
import { MediaLibraryService } from "../src/server/services/media/MediaLibraryService.js";
import { MediaResourceService } from "../src/server/services/media/MediaResourceService.js";
import { MediaPlaylistService } from "../src/server/services/media/MediaPlaylistService.js";
import { MediaHistoryService } from "../src/server/services/media/MediaHistoryService.js";
import { MediaQueueController } from "../src/client/MediaQueueController.js";
import { MediaPlaybackState } from "../src/client/MediaPlaybackState.js";
import { AudioMediaBackend } from "../src/client/AudioMediaBackend.js";

describe("AppMageOS Media Subsystem Suite", () => {
  const tmpDir = path.join(os.tmpdir(), `test_media_${Date.now()}`);
  const musicDir = path.join(tmpDir, "Music");
  const videoDir = path.join(tmpDir, "Videos");

  let db;
  let radio;
  let library;
  let resource;
  let playlists;
  let history;

  before(async () => {
    await fs.mkdir(tmpDir, { recursive: true });
    await fs.mkdir(musicDir, { recursive: true });
    await fs.mkdir(videoDir, { recursive: true });

    // Create dummy sample media files
    await fs.writeFile(path.join(musicDir, "01 - Test Artist - Ambient Dreams.mp3"), "dummy-audio-content");
    await fs.writeFile(path.join(musicDir, "02 - Test Artist - Neon Nights.flac"), "dummy-flac-content");
    await fs.writeFile(path.join(videoDir, "AppMageOS-Demo.mp4"), "dummy-video-content");

    db = new MediaDatabase({ baseDir: tmpDir });
    await db.init();

    radio = new RadioDirectoryService({ log: console }, db);
    library = new MediaLibraryService({ log: console }, db);
    library.resolveDefaultFolders = () => [];
    resource = new MediaResourceService({});
    playlists = new MediaPlaylistService({}, db);
    history = new MediaHistoryService({}, db);
  });

  after(async () => {
    if (db) await db.close();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  it("initializes SQLite database asynchronously and creates all tables", async () => {
    const tables = await db.all("SELECT name FROM sqlite_master WHERE type='table'");
    const names = tables.map(t => t.name);

    assert.ok(names.includes("media_items"));
    assert.ok(names.includes("play_history"));
    assert.ok(names.includes("resume_points"));
    assert.ok(names.includes("radio_favorites"));
    assert.ok(names.includes("playlists"));
    assert.ok(names.includes("playlist_items"));
    assert.ok(names.includes("media_folders"));
    assert.ok(names.includes("radio_cache"));
  });

  it("scans and indexes local music and video files non-blockingly", async () => {
    await library.addLibraryFolder(musicDir, "music");
    await library.addLibraryFolder(videoDir, "video");

    const scanRes = await library.scanLibrary();
    assert.strictEqual(scanRes.success, true);
    assert.strictEqual(scanRes.totalIndexed, 3);

    const songs = await library.getSongs();
    assert.strictEqual(songs.length, 2);

    const videos = await library.getVideos();
    assert.strictEqual(videos.length, 1);
    assert.strictEqual(videos[0].title, "AppMageOS-Demo");

    const albums = await library.getAlbums();
    assert.ok(albums.length >= 1);

    const artists = await library.getArtists();
    assert.ok(artists.length >= 1);
  });

  it("resolves local files and network URLs correctly", async () => {
    const testAudioPath = path.join(musicDir, "01 - Test Artist - Ambient Dreams.mp3");
    const resolved = await resource.resolveResource(testAudioPath);

    assert.strictEqual(resolved.sourceType, "local");
    assert.strictEqual(resolved.kind, "audio");
    assert.strictEqual(resolved.mimeType, "audio/mpeg");
    assert.ok(resolved.streamUrl.startsWith("/api/files/stream?path="));

    const netResolved = await resource.resolveResource("https://example.com/stream.m3u8");
    assert.strictEqual(netResolved.sourceType, "network");
    assert.strictEqual(netResolved.isAdaptive, true);
  });

  it("handles user playlists and M3U export", async () => {
    const pl = await playlists.createPlaylist({ name: "Chill Vibes", description: "Evening relaxation" });
    assert.ok(pl.id);
    assert.strictEqual(pl.name, "Chill Vibes");

    const updated = await playlists.addItem({
      playlistId: pl.id,
      sourceUri: "/path/to/song1.mp3",
      title: "Song One",
      artist: "Chill Artist",
      duration: 180
    });

    assert.strictEqual(updated.itemCount, 1);
    assert.strictEqual(updated.items.length, 1);
    assert.strictEqual(updated.items[0].title, "Song One");

    const m3u = await playlists.exportM3u(pl.id);
    assert.ok(m3u.includes("#PLAYLIST:Chill Vibes"));
    assert.ok(m3u.includes("Chill Artist - Song One"));
    assert.ok(m3u.includes("/path/to/song1.mp3"));

    await playlists.deletePlaylist(pl.id);
    const list = await playlists.listPlaylists();
    assert.strictEqual(list.some(p => p.id === pl.id), false);
  });

  it("manages radio favorites and custom radio stations", async () => {
    const custom = await radio.addManualStation({
      name: "Custom Jazz FM",
      url: "https://jazz.example.com/stream.mp3",
      genre: "Jazz"
    });

    assert.ok(custom.stationuuid);
    assert.strictEqual(custom.name, "Custom Jazz FM");

    const isFav = await radio.isFavorite(custom.stationuuid);
    assert.strictEqual(isFav, true);

    const favorites = await radio.getFavorites();
    assert.ok(favorites.some(f => f.stationuuid === custom.stationuuid));

    await radio.removeFavorite(custom.stationuuid);
    const isFavAfter = await radio.isFavorite(custom.stationuuid);
    assert.strictEqual(isFavAfter, false);
  });

  it("manages playback history and video resume points", async () => {
    await history.recordPlay({
      sourceUri: "/home/user/Videos/Movie.mp4",
      sourceKind: "local_video",
      title: "Movie Title",
      position: 120,
      duration: 3600
    });

    const recent = await history.getRecentHistory({ limit: 5 });
    assert.ok(recent.length >= 1);
    assert.strictEqual(recent[0].title, "Movie Title");

    await history.saveResumePoint({
      sourceUri: "/home/user/Videos/Movie.mp4",
      title: "Movie Title",
      kind: "video",
      position: 1450,
      duration: 3600
    });

    const point = await history.getResumePoint("/home/user/Videos/Movie.mp4");
    assert.ok(point);
    assert.strictEqual(point.position, 1450);

    const watching = await history.getContinueWatching();
    assert.ok(watching.length >= 1);
    assert.strictEqual(watching[0].title, "Movie Title");

    // Saving near end (>95%) clears resume point
    await history.saveResumePoint({
      sourceUri: "/home/user/Videos/Movie.mp4",
      title: "Movie Title",
      kind: "video",
      position: 3500,
      duration: 3600
    });

    const pointCleared = await history.getResumePoint("/home/user/Videos/Movie.mp4");
    assert.strictEqual(pointCleared, null);
  });

  it("manages media queue navigation, shuffle and repeat", () => {
    const queue = new MediaQueueController();
    const tracks = [
      { id: "1", title: "Track 1" },
      { id: "2", title: "Track 2" },
      { id: "3", title: "Track 3" }
    ];

    queue.setQueue(tracks, 0);
    assert.strictEqual(queue.getCurrent().title, "Track 1");

    const next = queue.advance("off", false);
    assert.strictEqual(next.title, "Track 2");

    const next2 = queue.advance("off", false);
    assert.strictEqual(next2.title, "Track 3");

    const end = queue.advance("off", false);
    assert.strictEqual(end, null);

    const prev = queue.rewind("off", false);
    assert.strictEqual(prev.title, "Track 2");

    queue.enqueueNext({ id: "1.5", title: "Track 1.5" });
    assert.strictEqual(queue.items[2].title, "Track 1.5");
  });

  it("handles AudioMediaBackend transitions when changing radio stations while playing", () => {
    let playingFired = 0;
    let pausedFired = 0;
    let timeFired = 0;

    const callbacks = {
      onPlaying: () => { playingFired++; },
      onPause: () => { pausedFired++; },
      onTimeUpdate: () => { timeFired++; }
    };

    const backend = new AudioMediaBackend(callbacks);

    // Initial station 1 playing broadcast
    backend._handleDaemonState({
      type: "state",
      status: "playing",
      position: 12,
      duration: 0,
      track: { sourceType: "radio", title: "Radio Swiss Jazz", stationuuid: "uuid-1" }
    });

    assert.strictEqual(playingFired, 1);
    assert.strictEqual(backend.paused, false);
    assert.strictEqual(backend.currentTrack.title, "Radio Swiss Jazz");

    // Change to station 2 (which immediately starts playing in daemon and broadcasts state: "playing")
    backend._handleDaemonState({
      type: "state",
      status: "playing",
      position: 0,
      duration: 0,
      track: { sourceType: "radio", title: "Radio Paradise", stationuuid: "uuid-2" }
    });

    // onPlaying must be called for station 2 as well (not suppressed by prevStatus !== 'playing')
    assert.strictEqual(playingFired, 2);
    assert.strictEqual(backend.paused, false);
    assert.strictEqual(backend.currentTrack.title, "Radio Paradise");

    // Pause station 2
    backend._handleDaemonState({
      type: "state",
      status: "paused",
      position: 5,
      track: { sourceType: "radio", title: "Radio Paradise", stationuuid: "uuid-2" }
    });

    assert.strictEqual(pausedFired, 1);
    assert.strictEqual(backend.paused, true);

    backend.destroy();
  });

  it("updates MediaPlaybackState correctly on status transitions", () => {
    const state = new MediaPlaybackState();
    let listenerCalls = 0;
    state.subscribeState(() => { listenerCalls++; });

    const track1 = { id: "radio_1", sourceType: "radio", title: "Station 1", isLive: true };
    state.setTrack(track1);
    state.setStatus("loading");
    assert.strictEqual(state.status, "loading");

    // Status transitions to playing
    state.setStatus("playing");
    assert.strictEqual(state.status, "playing");

    // When changing station, status temporarily becomes loading then playing
    const track2 = { id: "radio_2", sourceType: "radio", title: "Station 2", isLive: true };
    state.setTrack(track2);
    state.setStatus("loading");
    assert.strictEqual(state.status, "loading");

    state.setStatus("playing");
    assert.strictEqual(state.status, "playing");
    assert.strictEqual(state.currentTrack.title, "Station 2");
  });
});
