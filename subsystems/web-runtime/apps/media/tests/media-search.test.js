import test from "node:test";
import assert from "node:assert/strict";
import { MusicLibraryView } from "../src/client/components/music/MusicLibraryView.js";
import { RadioHomeView } from "../src/client/components/radio/RadioHomeView.js";
import { PlaylistLibraryView } from "../src/client/components/playlists/PlaylistLibraryView.js";
import { VideoLibraryView } from "../src/client/components/video/VideoLibraryView.js";
import { MediaContentHost } from "../src/client/components/shell/MediaContentHost.js";
import { filterMediaRecords, escapeMediaText, MEDIA_PAGE } from "../src/client/MediaSearch.js";

function view(Type, state, rpc) {
  return Object.assign(Object.create(Type.prototype), { state, appClient: { rpc }, _log: { warn() {} }, _render() {}, _bind() {}, _updateActiveRowHighlight() {} });
}

test("radio search takes precedence over every underlying tab", async () => {
  for (const activeRadioSubtab of ["explore", "favorites", "categories", "search"]) {
    const calls = [];
    const radio = view(RadioHomeView, { activeRadioSubtab, searchQuery: "Jazz" }, async (method, input) => { calls.push({ method, input }); return [{ name: "Jazz FM" }]; });
    await radio._fetchData();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "MediaRpc.searchRadio");
    assert.equal(calls[0].input.name, "Jazz");
    assert.equal(radio.radioData.searchResults[0].name, "Jazz FM");
  }
});

test("music search retains detail constraints and filters genre names", async () => {
  for (const type of ["album", "artist"]) {
    let input;
    const music = view(MusicLibraryView, { activeMusicSubtab: "songs", searchQuery: "Needle", viewDetailContext: { type, name: "Collection" } }, async (_method, value) => { input = value; return []; });
    await music._fetchActiveData();
    assert.deepEqual(input, { [type]: "Collection", sort: "album", search: "Needle", limit: MEDIA_PAGE, offset: 0 });
  }
  const genres = view(MusicLibraryView, { activeMusicSubtab: "genres", searchQuery: "jAzZ" }, async () => [{ name: "Jazz" }, { name: "Pop" }]);
  await genres._fetchActiveData();
  assert.deepEqual(genres.genres, [{ name: "Jazz" }]);
});

test("playlist search preserves full items and original row identity", async () => {
  const original = [{ id: "a", title: "Other" }, { id: "b", title: "Needle", artist: "Artist" }];
  const playlist = view(PlaylistLibraryView, { searchQuery: "Needle", viewDetailContext: { type: "playlist", id: "p" } }, async () => ({ id: "p", items: original }));
  await playlist._fetchData();
  assert.equal(playlist.activePlaylist.items, original);
  assert.deepEqual(playlist.visibleItems(), [original[1]]);
  playlist.element = { innerHTML: "" };
  playlist._renderPlaylistDetail();
  assert.match(playlist.element.innerHTML, /data-source-index="1"/);
  let click, selectedIndex;
  const row = { dataset: { sourceIndex: "1" }, addEventListener: (_event, handler) => { click = handler; } };
  playlist.element = { querySelector: () => null, querySelectorAll: selector => selector === ".media-table-row" ? [row] : [] };
  playlist.playback = { state: { subscribeState: () => () => {} }, playQueue: (items, index) => { assert.equal(items, original); selectedIndex = index; } };
  playlist._bind = PlaylistLibraryView.prototype._bind;
  playlist._bind();
  click({ target: { closest: () => false } });
  assert.equal(selectedIndex, 1);
  const list = view(PlaylistLibraryView, { searchQuery: "needle" }, async () => [{ id: "p", name: "Needle" }, { id: "q", name: "Other" }]);
  await list._fetchData();
  assert.deepEqual(list.playlists.map(item => item.id), ["p"]);
});

test("superseded and destroyed view results cannot replace newer data", async () => {
  let resolveOld;
  const video = view(VideoLibraryView, { searchQuery: "old" }, () => new Promise(resolve => { resolveOld = resolve; }));
  const old = video._fetchVideos();
  video.state.searchQuery = "new";
  video.appClient.rpc = async () => [{ title: "new" }];
  await video._fetchVideos();
  resolveOld([{ title: "old" }]);
  await old;
  assert.deepEqual(video.videos, [{ title: "new" }]);
  video._destroyed = true;
  video.appClient.rpc = async () => [{ title: "closed" }];
  await video._fetchVideos();
  assert.deepEqual(video.videos, [{ title: "new" }]);
});

test("content readiness rejects changed views and reports load failure", async () => {
  let resolve;
  const host = Object.create(MediaContentHost.prototype);
  host.currentViewType = "first";
  host.currentViewInstance = { ready: new Promise(done => { resolve = done; }) };
  const pending = host.waitForContent();
  host.currentViewType = "second";
  resolve();
  await assert.rejects(pending, { code: "STALE_VIEW" });
  host.currentViewInstance = { loadError: "offline" };
  await assert.rejects(host.waitForContent(), { code: "SEARCH_FAILED" });
  host.currentViewInstance = { ready: new Promise(() => {}) };
  const controller = new AbortController();
  const cancelled = host.waitForContent({ signal: controller.signal });
  controller.abort();
  await assert.rejects(cancelled, { code: "CANCELLED" });
});

test("literal filtering and HTML escaping treat query as data", () => {
  const records = [{ name: 'A "<x>"' }];
  assert.deepEqual(filterMediaRecords(records, ' "<x>" ', ["name"]), records);
  assert.equal(escapeMediaText('<img onerror="x">'), "&lt;img onerror=&quot;x&quot;&gt;");
});
