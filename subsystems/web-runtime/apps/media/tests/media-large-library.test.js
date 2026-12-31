// A library of any size is shown and played completely (docs/usage.md "A large library"). Songs stopped at the 200th
// (100 drawn), albums, artists and videos at the 50th, and an album, artist or genre played its first 100 songs.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { MediaDatabase } from "../src/server/services/media/MediaDatabase.js";
import { MediaLibraryService } from "../src/server/services/media/MediaLibraryService.js";
import { MusicLibraryView } from "../src/client/components/music/MusicLibraryView.js";
import { VideoLibraryView } from "../src/client/components/video/VideoLibraryView.js";
import { MediaIncrementalList, LIST_STEP } from "../src/client/components/shell/MediaIncrementalList.js";
import { readAllMedia } from "../src/client/MediaSearch.js";

const SONGS = 1205, ALBUMS = 603, VIDEOS = 510;
const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const unique = (rows, key) => new Set(rows.map((row) => row[key])).size;

/** The parts of an element the views touch when they draw and fill in. */
function fakeElement() {
  return { innerHTML: "", className: "", classList: { add() {}, toggle() {}, contains: () => false }, querySelector: () => null, querySelectorAll: () => [], addEventListener() {} };
}

describe("a large media library", () => {
  const tmp = path.join(os.tmpdir(), `media_large_${process.pid}_${Date.now()}`);
  let db, library, rpc;

  before(async () => {
    await fs.mkdir(tmp, { recursive: true });
    db = new MediaDatabase({ baseDir: tmp });
    await db.init();
    library = new MediaLibraryService({ log: quiet }, db);
    library._pruneOnOpen = async () => {};
    const insert = (id, kind, title, album, artist) => db.run(
      `INSERT INTO media_items (id, resource_path, kind, title, artist, album, album_artist, genre, added_at, updated_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'Jazz', 'same', 'same', 'same')`, [id, `/m/${id}`, kind, title, artist, album, artist]);
    await db.run("BEGIN");
    // Equal titles and dates: only a stable order keeps the pages apart.
    for (let i = 0; i < SONGS; i++) await insert(`s${(i * 7919) % SONGS}`, "audio", "Same title", `Album ${i % ALBUMS}`, `Artist ${i % ALBUMS}`);
    for (let i = 0; i < VIDEOS; i++) await insert(`v${(i * 7919) % VIDEOS}`, "video", "Same title", null, null);
    await db.run("COMMIT");
    rpc = async (method, params) => library[method.split(".")[1]](params);
  });
  after(async () => { await db?.close(); await fs.rm(tmp, { recursive: true, force: true }); });

  function music(state, playback = {}) {
    return Object.assign(Object.create(MusicLibraryView.prototype), {
      state: { activeMusicSubtab: "songs", ...state }, appClient: { rpc }, _log: quiet, element: fakeElement(),
      songs: [], albums: [], artists: [], genres: [],
      playback: { state: { currentTrack: null, status: "idle", setShuffle() {} }, ...playback }
    });
  }

  it("pages of the library neither repeat nor leave out a record", async () => {
    for (const [method, count, key] of [["getSongs", SONGS, "id"], ["getAlbums", ALBUMS, "album"], ["getArtists", ALBUMS, "name"], ["getVideos", VIDEOS, "id"]]) {
      const rows = [];
      for (let offset = 0; ; offset += 70) {
        const page = await library[method]({ limit: 70, offset });
        rows.push(...page);
        if (page.length < 70) break;
      }
      assert.equal(rows.length, count, method);
      assert.equal(unique(rows, key), count, method);
    }
  });

  it("songs, albums and artists are all there, and the first part is drawn with the true number", async () => {
    const songs = music({});
    await songs._fetchActiveData();
    assert.equal(unique(songs.songs, "id"), SONGS);
    songs._render();
    assert.equal((songs.element.innerHTML.match(/class="media-table-row/gu) || []).length, LIST_STEP);
    assert.match(songs.element.innerHTML, /media-btn-show-more/u);
    for (const [subtab, key] of [["albums", "album"], ["artists", "name"]]) {
      const view = music({ activeMusicSubtab: subtab });
      await view._fetchActiveData();
      assert.equal(unique(view[subtab], key), ALBUMS, subtab);
    }
  });

  it("the first part is shown before the last page has arrived", async () => {
    let release, drawn = 0;
    const view = music({});
    view.appClient.rpc = async (method, params) => { if (params.offset) await new Promise((resolve) => { release = resolve; }); return params.offset > 500 ? [] : rpc(method, params); };
    const show = view._show.bind(view);
    view._show = () => { drawn += 1; show(); };
    const loading = view._fetchActiveData();
    while (!release) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(drawn, 1);
    assert.equal(view.isLoading, false);
    release(); release = null;
    while (!release) await new Promise((resolve) => setTimeout(resolve, 5));
    release();
    await loading;
    assert.equal(drawn, 1, "what is on screen keeps its scroll place");
  });

  it("a genre, and a row of the list, queue every song", async () => {
    const queued = [];
    const view = music({}, { playQueue: async (items, index) => queued.push([items.length, index]) });
    await view._playAll({ genre: "Jazz" });
    void view._fetchActiveData();
    await view._playList(3);
    assert.deepEqual(queued, [[SONGS, 0], [SONGS, 3]]);
  });

  it("videos are all there", async () => {
    const view = Object.assign(Object.create(VideoLibraryView.prototype), {
      state: { searchQuery: "" }, appClient: { rpc }, _log: quiet, element: fakeElement(), videos: [], playback: { state: {} }, _render() {}, _bind() {}
    });
    await view._fetchVideos();
    assert.equal(unique(view.videos, "id"), VIDEOS);
    assert.equal((view._catalogHtml().match(/class="media-video-card"/gu) || []).length, LIST_STEP);
  });

  it("a source that repeats full pages does not keep the reader asking", async () => {
    let calls = 0;
    const page = Array.from({ length: 500 }, (_, id) => ({ id }));
    assert.equal((await readAllMedia(async () => { calls += 1; return page; }, "x")).length, 500);
    assert.equal(calls, 2);
  });
});

// ---- a page that does not arrive --------------------------------------------------------------

const words = (key, values = {}) => key.replace(/\{(\w+)\}/gu, (_, name) => values[name]);

/** The parts below a list, as the views draw them. */
function fakeListRoot() {
  const button = () => ({ disabled: false, addEventListener(_type, handler) { this.press = () => handler({ currentTarget: this }); } });
  const parts = { ".media-show-more": { hidden: true }, ".media-list-problem": { hidden: true }, ".media-show-more-count": {}, ".media-list-problem-text": {}, ".media-btn-show-more": button(), ".media-btn-list-retry": button() };
  const querySelector = (selector) => parts[selector] || null;
  parts[".media-show-more"].querySelector = parts[".media-list-problem"].querySelector = querySelector;
  return { parts, root: { ...fakeElement(), querySelector } };
}

for (const [name, View, load, collection] of [["songs", MusicLibraryView, "_fetchActiveData", "songs"], ["videos", VideoLibraryView, "_fetchVideos", "videos"]]) {
  const open = (failing) => {
    const { parts, root } = fakeListRoot();
    const asked = [];
    const view = Object.assign(Object.create(View.prototype), {
      state: { activeMusicSubtab: "songs", searchQuery: "" }, _log: quiet, element: root, songs: [], albums: [], artists: [], genres: [], videos: [],
      playback: { state: { currentTrack: null } }, _render() { this.renders = (this.renders || 0) + 1; }, _bindItems() {}, _bindCards() {},
      appClient: { rpc: async (_method, { offset }) => {
        asked.push(offset);
        if (failing(offset)) throw new Error("SQLITE_IOERR: disk I/O error");
        return Array.from({ length: offset < 1000 ? 500 : 7 }, (_, i) => ({ id: offset + i }));
      } },
    });
    view.t = words;
    return { view, parts, asked };
  };

  it(`${name}: a later page that fails is said in the list; Try again goes on with that page`, async () => {
    let broken = true;
    const { view, parts, asked } = open((offset) => broken && offset === 500);
    await view[load]();
    const drawn = view.renders;
    assert.equal(parts[".media-list-problem"].hidden, false);
    assert.equal(parts[".media-list-problem-text"].textContent, "Only the first 500 could be loaded.");
    assert.ok(view.loadError, "the Assistant's snapshot has it too");
    parts[".media-btn-list-retry"].press();
    assert.equal(parts[".media-btn-list-retry"].disabled, true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(parts[".media-list-problem"].hidden, false, "failed again");
    assert.equal(parts[".media-btn-list-retry"].disabled, false);
    broken = false;
    parts[".media-btn-list-retry"].press();
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(parts[".media-list-problem"].hidden, true);
    assert.equal(view.loadError, null);
    assert.equal(unique(view[collection], "id"), 1007);
    assert.deepEqual(asked, [0, 500, 500, 500, 1000]);
    assert.equal(view.renders, drawn, "the list keeps its scroll place");
  });

  it(`${name}: when nothing could be loaded the list does not claim to be empty`, async () => {
    const { view } = open(() => true);
    await view[load]();
    const html = name === "songs" ? view._renderSongs() : view._catalogHtml();
    assert.match(html, /This list could not be loaded\.[^]*Try again/u);
    assert.doesNotMatch(html, /found|SQLITE/u);
  });
}

it("Show more draws the next part, goes away at the end and comes back when more arrives", () => {
  const list = new MediaIncrementalList({ t: words });
  let total = LIST_STEP * 2 + 5;
  assert.match(list.footerHtml(LIST_STEP), /class="media-show-more"[^>]* hidden>/u);
  assert.doesNotMatch(list.footerHtml(total), /class="media-show-more"[^>]* hidden>/u);
  assert.match(list.footerHtml(total), new RegExp(`Showing ${LIST_STEP} of ${total}`, "u"));
  const { parts, root } = fakeListRoot();
  const drawn = [];
  list.attach(root, { total: () => total, append: (from, to) => drawn.push([from, to]) });
  const press = () => parts[".media-btn-show-more"].press();
  press();
  assert.equal(parts[".media-show-more-count"].textContent, `Showing ${LIST_STEP * 2} of ${total}`);
  press(); press();
  assert.deepEqual(drawn, [[LIST_STEP, LIST_STEP * 2], [LIST_STEP * 2, total]]);
  assert.equal(parts[".media-show-more"].hidden, true);
  total += 500; // the next page arrives after the person reached the end
  list.update(root);
  assert.equal(parts[".media-show-more"].hidden, false);
  press();
  assert.equal(drawn.length, 3);
});
