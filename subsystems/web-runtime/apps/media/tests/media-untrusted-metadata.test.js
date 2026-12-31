// Spec: docs/usage.md "Untrusted text and pictures" S1-S3.
import test from "node:test";
import assert from "node:assert/strict";
import { MediaHomeView } from "../src/client/components/home/MediaHomeView.js";
import { RadioHomeView } from "../src/client/components/radio/RadioHomeView.js";
import { MusicLibraryView } from "../src/client/components/music/MusicLibraryView.js";
import { VideoLibraryView } from "../src/client/components/video/VideoLibraryView.js";
import { PlaylistLibraryView } from "../src/client/components/playlists/PlaylistLibraryView.js";
import { MediaQueuePanel } from "../src/client/components/queue/MediaQueuePanel.js";
import { MediaPlaybackBar } from "../src/client/components/shell/MediaPlaybackBar.js";
import { safeMediaImageUrl, mediaImageHtml } from "../src/client/MediaSearch.js";

const EVIL = `"><img src=x onerror=alert(1)><script>alert(2)</script>'`;
const EVIL_URL = `https://cdn.test/a.png" onerror="alert(3)`;

function stubElement() {
  const element = { html: "", classList: { add() {}, remove() {}, toggle() {} }, style: {},
    set innerHTML(v) { this.html += v; }, get innerHTML() { return this.html; },
    querySelector() { return null; }, querySelectorAll() { return []; }, addEventListener() {}, appendChild() {}, replaceChildren() {} };
  return element;
}
function render(Type, fields) {
  const element = stubElement();
  const view = Object.assign(Object.create(Type.prototype), {
    element, _log: { warn() {}, info() {}, debug() {} }, _bind() {}, appClient: { rpc: async () => [] },
    state: { searchQuery: "", activeMusicSubtab: "songs", activeRadioSubtab: "explore" },
    playbackState: { currentTrack: null, status: "idle", repeatMode: "off", playbackRate: 1, volume: 1, duration: 0 },
    workspaceState: { activeTab: "home" }, playback: { state: { currentTrack: null }, queue: { items: [] } }
  }, fields);
  view._render();
  return element.html;
}
function assertInert(html, label) {
  assert.doesNotMatch(html, /<img src=x/u, `${label}: injected element`);
  assert.doesNotMatch(html, /<script>/u, `${label}: injected script`);
  assert.doesNotMatch(html, /onerror="alert/u, `${label}: attribute breakout`);
}
const station = { name: EVIL, country: EVIL, codec: EVIL, countrycode: EVIL, favicon: EVIL_URL, stationuuid: EVIL, url: "https://s.test/live" };
const song = { id: EVIL, title: EVIL, artist: EVIL, album: EVIL, resource_path: EVIL, file_path: EVIL, duration: 10 };

test("S1/S3: home view renders station, album, song and video metadata as text", () => {
  const html = render(MediaHomeView, { data: { continueWatching: [{ title: EVIL, sourceUri: EVIL, progressPercent: EVIL }], radioPopular: [station], recentAlbums: [{ album: EVIL, artist: EVIL, artwork_uri: EVIL_URL }], recentSongs: [song] } });
  assertInert(html, "home");
  assert.match(html, /&lt;script&gt;/u);
});

test("S1/S3: radio grid and category names render as text", () => {
  const view = Object.create(RadioHomeView.prototype);
  Object.assign(view, { playback: { state: { currentTrack: null } }, playbackState: { currentTrack: null }, state: {} });
  const html = view._renderStationGrid([station]);
  assertInert(html, "radio");
});

test("S1/S3: music songs, albums, artists, genres and detail render as text", () => {
  const html = render(MusicLibraryView, { songs: [song], albums: [{ album: EVIL, artist: EVIL, artwork_uri: EVIL_URL, track_count: EVIL }], artists: [{ name: EVIL }], genres: [{ name: EVIL }], isLoading: false });
  assertInert(html, "music");
  for (const sub of ["_renderAlbums", "_renderArtists", "_renderGenres"]) {
    const view = Object.assign(Object.create(MusicLibraryView.prototype), { albums: [{ album: EVIL, artist: EVIL, artwork_uri: EVIL_URL }], artists: [{ name: EVIL }], genres: [{ name: EVIL }], state: { searchQuery: "" } });
    if (typeof view[sub] === "function") assertInert(String(view[sub]()), sub);
  }
});

test("S1/S3: video cards render titles and covers safely", () => {
  const html = render(VideoLibraryView, { videos: [{ title: EVIL, artwork_uri: EVIL_URL, duration: 5 }], isLoading: false });
  assertInert(html, "video");
});

test("S1/S3: playlist cards, detail and rows render as text", () => {
  const pl = { id: EVIL, name: EVIL, description: EVIL, artworkUri: EVIL_URL, itemCount: 1, duration: 60, items: [{ id: EVIL, title: EVIL, artist: EVIL, duration: 3 }] };
  assertInert(render(PlaylistLibraryView, { playlists: [pl], isLoading: false, activePlaylist: null }), "playlists");
  assertInert(render(PlaylistLibraryView, { playlists: [pl], isLoading: false, activePlaylist: pl }), "playlist detail");
});

test("S1/S3: queue rows and the playback bar render as text", () => {
  const queue = { items: [{ id: EVIL, title: EVIL, artist: EVIL, duration: 3 }], currentIndex: 0 };
  assertInert(render(MediaQueuePanel, { queueController: queue, queue, playback: { state: { currentTrack: null }, queue } }), "queue");
  const track = { title: EVIL, artist: EVIL, artworkUri: EVIL_URL, kind: "audio" };
  assertInert(render(MediaPlaybackBar, { playbackState: { currentTrack: track, status: "playing", repeatMode: "off", playbackRate: 1, volume: 1, duration: 0 } }), "bar");
});

test("S2: only web, OS file-stream and raster data pictures load, without a referrer", () => {
  assert.equal(safeMediaImageUrl("javascript:alert(1)"), "");
  assert.equal(safeMediaImageUrl("file:///etc/passwd"), "");
  assert.equal(safeMediaImageUrl("data:image/svg+xml;base64,PHN2Zz4="), "");
  assert.equal(safeMediaImageUrl("data:text/html;base64,PGI+"), "");
  assert.equal(safeMediaImageUrl("data:image/png;base64,iVBORw0KGgo="), "data:image/png;base64,iVBORw0KGgo=");
  assert.equal(safeMediaImageUrl("/api/files/stream?path=%2Fhome%2Fa.jpg"), "/api/files/stream?path=%2Fhome%2Fa.jpg");
  assert.equal(safeMediaImageUrl("https://radio.test/logo.png"), "https://radio.test/logo.png");
  assert.equal(mediaImageHtml("javascript:alert(1)"), "");
  const img = mediaImageHtml(EVIL_URL, { alt: EVIL });
  assert.match(img, /referrerpolicy="no-referrer"/u);
  assert.doesNotMatch(img, /" onerror="alert/u);
});

test("S1/S3: the add-to-playlist and media-info dialogs render names as text", async () => {
  const { MediaContextMenu } = await import("../src/client/components/shell/MediaContextMenu.js");
  const made = [];
  const saved = globalThis.document;
  const node = () => ({ addEventListener() {}, remove() {}, focus() {}, style: {} });
  globalThis.document = { body: { appendChild() {} }, createElement() { const el = stubElement(); el.querySelector = node; made.push(el); return el; } };
  try {
    await MediaContextMenu.showAddToPlaylistModal({ title: EVIL }, { rpc: async () => [{ id: EVIL, name: EVIL, itemCount: 1 }] });
    MediaContextMenu.showMediaInfoModal({ ...song, genre: EVIL, kind: EVIL });
  } finally { globalThis.document = saved; }
  assert.equal(made.length, 2);
  for (const el of made) assertInert(el.html, "dialog");
});
