// Playlists, the lists by keyboard and their words (docs/usage.md, "Playlists" P1 to P4, "By keyboard" K1 to K4).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { nextListIndex, MediaListKeys } from "../src/client/MediaListKeys.js";
import { MediaShortcutManager } from "../src/client/MediaShortcutManager.js";
import { MediaHomeView } from "../src/client/components/home/MediaHomeView.js";
import { MusicLibraryView } from "../src/client/components/music/MusicLibraryView.js";
import { PlaylistLibraryView } from "../src/client/components/playlists/PlaylistLibraryView.js";
import { MediaQueuePanel } from "../src/client/components/queue/MediaQueuePanel.js";
import { RadioHomeView } from "../src/client/components/radio/RadioHomeView.js";
import { MediaContextMenu } from "../src/client/components/shell/MediaContextMenu.js";
import { VideoLibraryView } from "../src/client/components/video/VideoLibraryView.js";
import { OpenNetworkStreamDialog, AddRadioStationDialog, CreatePlaylistDialog } from "../src/client/components/dialogs/OpenNetworkStreamDialog.js";
import { MediaDatabase } from "../src/server/services/media/MediaDatabase.js";
import { MediaPlaylistService } from "../src/server/services/media/MediaPlaylistService.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const LANGUAGES = ["en", "es", "ar", "hi", "ta"];

async function withPlaylists(run) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "media-lists-"));
  const db = new MediaDatabase({ baseDir: dir });
  await db.init();
  try { await run(new MediaPlaylistService({}, db)); }
  finally { await db.close(); await fs.rm(dir, { recursive: true, force: true }); }
}
const titles = (playlist) => playlist.items.map((item) => item.title);

test("P2: a playlist keeps the order it is given; a name is never empty; a song for a playlist that is gone is refused", () => withPlaylists(async (lists) => {
  const { id } = await lists.createPlaylist({ name: "Trip" });
  let list;
  for (const title of ["a", "b", "c"]) list = await lists.addItem({ playlistId: id, sourceUri: `/m/${title}.mp3`, title });
  const [a, , c] = list.items;
  assert.deepEqual(titles(await lists.moveItem({ playlistId: id, itemId: c.id, to: 0 })), ["c", "a", "b"]);
  assert.deepEqual(titles(await lists.moveItem({ playlistId: id, itemId: a.id, to: 99 })), ["c", "b", "a"]);
  assert.deepEqual(titles(await lists.addItem({ playlistId: id, sourceUri: "/m/d.mp3", title: "d" })), ["c", "b", "a", "d"]);
  await assert.rejects(lists.moveItem({ playlistId: id, itemId: "gone", to: 0 }));
  await assert.rejects(lists.updatePlaylist({ id, name: "  " }));
  assert.equal((await lists.updatePlaylist({ id, name: "Long trip" })).name, "Long trip");
  await assert.rejects(lists.addItem({ playlistId: "gone", sourceUri: "/m/a.mp3", title: "a" }), /not found/u);
  assert.equal((await lists.db.get("SELECT COUNT(*) AS n FROM playlist_items WHERE playlist_id = 'gone'")).n, 0);
}));

function openPlaylist({ rpc, dialogs }) {
  const status = { textContent: "" };
  const cleared = [];
  const view = Object.assign(Object.create(PlaylistLibraryView.prototype), {
    _log: quiet, element: { innerHTML: "", querySelector: (selector) => (selector === ".media-view-status" ? status : null), querySelectorAll: () => [] }, _bind() {},
    activePlaylist: { id: "p", name: "Trip", items: [] }, appClient: { rpc }, workspace: { dialogs },
    state: { searchQuery: "", viewDetailContext: { type: "playlist", id: "p" }, clearViewDetail: () => cleared.push(1) }
  });
  return { view, status, cleared };
}

test("P1: deleting a playlist asks first, and a failure is said and leaves it open", async () => {
  const calls = [];
  let sure = false;
  const { view, status, cleared } = openPlaylist({ rpc: async (method) => { calls.push(method); }, dialogs: { destructive: async () => sure } });
  await view.delete();
  assert.deepEqual([calls, cleared], [[], []]);
  sure = true;
  await view.delete();
  assert.deepEqual([calls, cleared.length], [["MediaRpc.deletePlaylist"], 1]);
  view.appClient.rpc = async () => { throw new Error("SQLITE_BUSY"); };
  await view.delete();
  assert.equal(cleared.length, 1);
  assert.match(status.textContent, /could not be deleted/u);
});

test("P2: renaming changes the name only when a new one was given", async () => {
  const calls = [];
  let answer = null;
  const { view } = openPlaylist({ rpc: async (method, input) => { calls.push(input); return { ...view.activePlaylist, name: input.name }; }, dialogs: { prompt: async (_text, options) => { assert.equal(options.defaultValue, "Trip"); return answer; } } });
  for (answer of [null, "  ", "Trip"]) await view.rename();
  assert.deepEqual(calls, []);
  answer = " Long trip ";
  await view.rename();
  assert.deepEqual([calls, view.activePlaylist.name], [[{ id: "p", name: "Long trip" }], "Long trip"]);
});

/** Just enough of a page for the add dialog: elements found by class, clicks and the text they show. */
function fakePage() {
  const make = () => ({ dataset: {}, handlers: {}, textContent: "", value: "", isConnected: true, focus() {}, setAttribute() {}, remove() { this.isConnected = false; },
    addEventListener(type, handler) { this.handlers[type] = handler; }, found: {},
    querySelector(selector) { return (this.found[selector] ||= make()); },
    querySelectorAll(selector) { return selector === ".media-playlist-select-item" && this.innerHTML.includes("data-id") ? [this.querySelector(selector)] : []; } });
  const page = { activeElement: null, modal: null, createElement: make, body: { appendChild: (element) => { page.modal = element; } } };
  return page;
}

test("P3: adding a song says that it is in, or that it is not; it never looks done when it failed", async () => {
  const before = globalThis.document;
  const page = globalThis.document = fakePage();
  try {
    const calls = [];
    let broken = true;
    MediaContextMenu._log = quiet;
    await MediaContextMenu.showAddToPlaylistModal({ title: "Song", resource_path: "/m/s.mp3" }, { rpc: async (method, input) => {
      if (method === "MediaRpc.getPlaylists") return [];
      calls.push(method);
      if (method === "MediaRpc.createPlaylist") return { id: "new", name: input.name };
      if (broken) throw new Error("disk full");
      return {};
    } });
    const { modal } = page;
    const status = modal.querySelector(".media-add-status");
    modal.querySelector(".media-new-pl-input").value = "Mix";
    const press = async () => { modal.querySelector(".media-btn-create-add").handlers.click(); await new Promise((done) => setTimeout(done, 5)); };
    await press();
    assert.match(status.textContent, /could not be added/u);
    assert.ok(modal.isConnected, "it stays open, to try again");
    broken = false;
    await press();
    assert.match(status.textContent, /Added to/u);
    assert.deepEqual(calls, ["MediaRpc.createPlaylist", "MediaRpc.addPlaylistItem", "MediaRpc.addPlaylistItem"], "the second try uses the playlist that the first one made");
  } finally { globalThis.document = before; }
});

test("K1: the arrows go through rows and grids, also from right to left", () => {
  assert.deepEqual(["ArrowDown", "ArrowUp", "Home", "End", "ArrowLeft", "Enter"].map((key) => nextListIndex(key, 1, 3)), [2, 0, 0, 2, null, null]);
  assert.deepEqual([nextListIndex("ArrowDown", 2, 3), nextListIndex("ArrowUp", 0, 3)], [2, 0]);
  // 8 cards in 3 columns: down from the 6th goes to the last card.
  assert.deepEqual([nextListIndex("ArrowDown", 1, 8, 3), nextListIndex("ArrowDown", 5, 8, 3), nextListIndex("ArrowDown", 7, 8, 3), nextListIndex("ArrowUp", 1, 8, 3)], [4, 7, 7, 1]);
  assert.deepEqual([nextListIndex("ArrowRight", 1, 8, 3), nextListIndex("ArrowRight", 1, 8, 3, true)], [2, 0]);
});

/** Rows in a list with the few things of an element that MediaListKeys uses. */
function fakeList(count) {
  const doc = { body: {}, activeElement: null };
  const list = { children: [], closest: () => null };
  const row = (index) => {
    const attributes = {};
    const item = { nodeType: 1, tagName: "TR", className: "media-table-row", parentElement: list, isConnected: true, index, clicks: 0, menus: 0,
      matches: () => true, closest: () => item, hasAttribute: (name) => name in attributes, getAttribute: (name) => attributes[name] ?? null,
      setAttribute: (name, value) => { attributes[name] = value; }, removeAttribute: (name) => { delete attributes[name]; },
      querySelector: () => ({ click: () => { item.menus += 1; } }), querySelectorAll: () => [], click: () => { item.clicks += 1; },
      scrollIntoView() {}, focus: () => { doc.activeElement = item; keys._focusin({ target: item }); } };
    return item;
  };
  const draw = (size) => {
    for (const old of list.children) old.isConnected = false;
    if (doc.activeElement && !doc.activeElement.isConnected) doc.activeElement = doc.body;
    list.children = Array.from({ length: size }, (_, index) => row(index));
    keys.changed(list.children.map((item) => ({ addedNodes: [item] })));
  };
  const observer = globalThis.MutationObserver;
  globalThis.MutationObserver = class { observe() {} disconnect() {} };
  const keys = new MediaListKeys({ ownerDocument: doc, addEventListener() {}, removeEventListener() {}, querySelectorAll: () => list.children });
  globalThis.MutationObserver = observer;
  draw(count);
  const press = (key, extra = {}) => { const event = { key, target: doc.activeElement, preventDefault() { this.defaultPrevented = true; }, ...extra }; keys.onKey(event); return event; };
  return { doc, list, draw, press, stops: () => list.children.filter((item) => item.getAttribute("tabindex") === "0").map((item) => item.index) };
}

test("K1, K2, K3: one Tab stop a list, Enter plays, the Menu key opens the menu, and the place is kept", () => {
  const previous = globalThis.getComputedStyle;
  globalThis.getComputedStyle = () => ({ direction: "ltr" });
  try {
    const { doc, list, draw, press, stops } = fakeList(3);
    assert.deepEqual(stops(), [0]);
    list.children[0].focus();
    assert.equal(press("ArrowDown").defaultPrevented, true, "the arrow is not the volume here");
    assert.deepEqual([doc.activeElement.index, stops()], [1, [1]]);
    press("Enter");
    press("ContextMenu");
    press("F10", { shiftKey: true });
    assert.deepEqual([doc.activeElement.clicks, doc.activeElement.menus], [1, 2]);
    assert.equal(press("m").defaultPrevented, undefined, "other keys stay the app's");
    press("End");
    draw(2); // the last row was taken out
    assert.deepEqual([doc.activeElement.index, stops()], [1, [1]]);
    doc.activeElement = { isConnected: true };
    draw(2);
    assert.deepEqual(doc.activeElement, { isConnected: true }, "a focus elsewhere is left alone");
  } finally { globalThis.getComputedStyle = previous; }
});

test("K4: in a dialog or a menu the keys are not playback keys", () => {
  const sent = [];
  const keys = new MediaShortcutManager({ execute: async (id) => { sent.push(id); } });
  const press = (closest) => keys._onKeyDown({ code: "Space", target: { tagName: "BUTTON", closest }, preventDefault() {} });
  press(() => ({}));
  assert.deepEqual(sent, []);
  press(() => null);
  assert.deepEqual(sent, ["playback.toggle"]);
});

const pseudo = (key, values = {}) => `«${String(key).replace(/\{(\w+)\}/gu, (_, name) => values[name] ?? `{${name}}`)}»`;

/** What of `html` a person would read or hear that is neither translated nor data ("~"). */
function plainWords(html) {
  const found = [];
  const words = (text) => { let left = String(text).replace(/&[#\w]+;/gu, " "); while (left !== (left = left.replace(/«[^«»]*»/gu, ""))); return left.match(/\p{L}{2,}/gu); };
  for (const [, tag, rest, text] of html.matchAll(/<([a-z][\w-]*|\/[a-z][\w-]*)((?:\s+[\w-]+(?:="[^"]*")?)*)\s*>([^<]*)/gu)) {
    const attributes = Object.fromEntries([...rest.matchAll(/([\w-]+)="([^"]*)"/gu)].map(([, name, value]) => [name, value]));
    if (!attributes["data-i18n"] && words(text)) found.push(`${tag}: ${text.trim()}`);
    for (const name of ["title", "placeholder", "aria-label", "alt"]) if (attributes[name] && !attributes[`data-i18n-${name}`] && !/^https?:/u.test(attributes[name]) && words(attributes[name])) found.push(`${name}: ${attributes[name]}`);
  }
  return found;
}

test("the words of every Media view are translated, in five languages", async () => {
  const saved = { document: globalThis.document, window: globalThis.window, manager: globalThis.translationManager };
  const used = new Set();
  const manager = { t: (key, values) => { used.add(key); return pseudo(key, values); } };
  globalThis.translationManager = manager;
  globalThis.window = { translationManager: manager };
  const page = globalThis.document = fakePage();
  const html = {};
  try {
    const element = () => ({ innerHTML: "", dataset: {}, classList: { add() {}, contains: () => false }, querySelector: () => null, querySelectorAll: () => [], setAttribute() {}, addEventListener() {} });
    const render = (name, Type, fields, call = "_render") => {
      const view = Object.assign(Object.create(Type.prototype), { element: element(), _bind() {}, _log: quiet, playback: { state: { currentTrack: null, status: "idle" } },
        state: { searchQuery: "", activeMusicSubtab: "songs", activeRadioSubtab: "explore", ...fields.state } }, { ...fields, state: { searchQuery: "", activeMusicSubtab: "songs", activeRadioSubtab: "explore", ...fields.state } });
      html[name] = view[call]() ?? view.element.innerHTML;
    };
    const unknown = { id: "1", title: "7", artist: "Unknown Artist", album: "Unknown Album", artwork_uri: "", duration: 60, resource_path: "/1" };
    render("songs", MusicLibraryView, { songs: [unknown, { ...unknown, artist: "", album: "" }] });
    render("no songs", MusicLibraryView, { songs: [] });
    render("albums", MusicLibraryView, { albums: [{ album: "Unknown Album", artist: "", track_count: 2 }], state: { activeMusicSubtab: "albums" } });
    render("artists", MusicLibraryView, { artists: [{ name: "Unknown Artist" }], state: { activeMusicSubtab: "artists" } });
    render("genres", MusicLibraryView, { genres: [{ name: "General", track_count: 1 }], state: { activeMusicSubtab: "genres" } });
    for (const type of ["album", "artist"]) render(type, MusicLibraryView, { songs: [unknown], state: { viewDetailContext: { type, name: "7" } } });
    render("videos", VideoLibraryView, { videos: [{ id: "1", title: "7" }, { id: "2", title: "8", file_size: 5e6 }] }, "_catalogHtml");
    render("no videos", VideoLibraryView, { videos: [] }, "_catalogHtml");
    render("playlists", PlaylistLibraryView, { playlists: [{ id: "1", name: "7", itemCount: 1 }] });
    render("no playlists", PlaylistLibraryView, { playlists: [] });
    render("no found playlists", PlaylistLibraryView, { playlists: [], state: { searchQuery: "7" } });
    render("failed playlists", PlaylistLibraryView, { playlists: [], loadError: "SQLITE_BUSY" });
    render("playlist", PlaylistLibraryView, { activePlaylist: { id: "1", name: "7", items: [unknown] }, state: { viewDetailContext: { type: "playlist" } } });
    render("empty playlist", PlaylistLibraryView, { activePlaylist: { id: "1", name: "7", items: [] }, state: { viewDetailContext: { type: "playlist" } } });
    render("queue", MediaQueuePanel, { queue: { items: [unknown, unknown], currentIndex: 0 } });
    render("empty queue", MediaQueuePanel, { queue: { items: [], currentIndex: -1 } });
    const station = { name: "7", stationuuid: "1", codec: "7" };
    render("radio", RadioHomeView, { radioData: { popular: [station], trending: [station], local: [station], favorites: [] } });
    render("found radio", RadioHomeView, { radioData: { searchResults: [station] }, state: { searchQuery: "7" } });
    render("favourites", RadioHomeView, { radioData: { favorites: [station] }, state: { activeRadioSubtab: "favorites" } });
    render("catalog", RadioHomeView, { categories: { tags: [], countries: [] }, state: { activeRadioSubtab: "categories" } });
    render("category", RadioHomeView, { activeCategoryFilter: { name: "7" }, categoryStations: [station], state: { activeRadioSubtab: "categories" } });
    render("failed radio", RadioHomeView, { radioData: {}, loadError: "fetch failed" });
    for (const [name, radio] of [["home", { radioFavorites: [station] }], ["home, region", { radioLocal: [station] }], ["home, popular", { radioPopular: [station] }]]) render(name, MediaHomeView, { data: { ...radio, continueWatching: [{ title: "7", sourceUri: "/1" }], recentAlbums: [{ album: "7" }, { album: "Unknown Album" }], recentSongs: [unknown] } });
    for (const Type of [OpenNetworkStreamDialog, AddRadioStationDialog, CreatePlaylistDialog]) html[Type.name] = new Type({}).element.innerHTML;
    for (const item of [unknown, { kind: "video", title: "", file_size: 5e6, genre: "7" }]) { MediaContextMenu.showMediaInfoModal(item); html[`info ${item.kind}`] = page.modal.innerHTML; }
    for (const lists of [[], [{ id: "1", name: "7" }]]) { await MediaContextMenu.showAddToPlaylistModal({}, { rpc: async () => lists }); html[`add ${lists.length}`] = page.modal.innerHTML; }
  } finally { Object.assign(globalThis, { document: saved.document, window: saved.window, translationManager: saved.manager }); }

  for (const [name, text] of Object.entries(html)) {
    assert.ok(text.length > 100, `${name} is drawn`);
    assert.deepEqual(plainWords(text), [], name);
    assert.doesNotMatch(text, /SQLITE_BUSY|fetch failed/u, name);
    for (const [, key] of text.matchAll(/data-i18n(?:-[a-z-]+)?="([^"]+)"/gu)) used.add(key.replaceAll("&amp;", "&").replaceAll("&rarr;", "→"));
  }
  const source = await Promise.all(["playlists/PlaylistLibraryView.js", "shell/MediaContextMenu.js", "dialogs/OpenNetworkStreamDialog.js"].map((file) => fs.readFile(new URL(`../src/client/components/${file}`, import.meta.url), "utf8")));
  for (const [, key] of source.join("\n").matchAll(/\bt\("([^"]+)"/gu)) used.add(key);
  for (const [, key] of source.join("\n").matchAll(/"(The [^"]+ could not be [^"]+)"/gu)) used.add(key);
  const missing = {};
  for (const language of LANGUAGES) {
    const words = JSON.parse(await fs.readFile(new URL(`../../system-ui-server/src/client/i18n/${language}.json`, import.meta.url), "utf8"));
    missing[language] = [...used].filter((key) => !words[key]);
  }
  assert.deepEqual(missing, Object.fromEntries(LANGUAGES.map((language) => [language, []])));
});

test("Home: a recent album and a quick song open", () => {
  const opened = [];
  const handlers = {};
  const item = (data) => ({ getAttribute: (name) => data[name], addEventListener: (_type, handler) => { handlers[data.kind] = handler; } });
  const view = Object.assign(Object.create(MediaHomeView.prototype), { element: { querySelector: () => null, querySelectorAll: (selector) => ({ ".media-album-card": [item({ kind: "album", "data-album": "Hits", "data-artist": "Ana" })] }[selector] || []) },
    controller: { viewAlbum: (...input) => opened.push(input) } });
  view._playAlbum = (...input) => opened.push(["play", ...input]);
  view._bind();
  handlers.album({ target: { closest: () => null } });
  handlers.album({ target: { closest: (selector) => (selector === ".media-play-overlay-btn" ? {} : null) } });
  assert.deepEqual(opened, [["Hits", "Ana"], ["play", "Hits", "Ana"]]);
  view.element = { innerHTML: "" };
  view.data = { recentSongs: [{ title: "S", resource_path: "/m/s.mp3" }] };
  view._render();
  assert.match(view.element.innerHTML, /data-path="\/m\/s\.mp3"/u);
});

test("the queue is reordered with the buttons of a row", async () => {
  const items = ["a", "b", "c"].map((id) => ({ id, title: id, artist: "", duration: 1 })), asked = [], bound = {};
  const button = { dataset: { index: "1", to: "0" }, addEventListener: (_name, run) => { bound.click = run; } };
  let focused = null;
  const rows = items.map((_item, at) => ({ addEventListener() {}, querySelector: () => null, getAttribute: () => String(at), focus: () => { focused = at; } }));
  const element = { innerHTML: "", querySelector: () => null, querySelectorAll: (what) => (what === ".media-btn-queue-move" ? [button] : what === ".media-table-row" ? rows : []) };
  const panel = Object.assign(Object.create(MediaQueuePanel.prototype), { element, playback: { state: { status: "idle" }, log: { warn() {} } },
    queue: { items, playingIndex: -1, revision: 7 }, workspace: { commands: { execute: async (...what) => { asked.push(what); } } } });
  panel._render();
  const moves = [...element.innerHTML.matchAll(/media-btn-queue-move" data-index="(\d)" data-to="(-?\d)"[^>]*?(disabled)?>/gu)].map((found) => [Number(found[1]), Number(found[2]), Boolean(found[3])]);
  assert.deepEqual(moves, [[0, -1, true], [0, 1, false], [1, 0, false], [1, 2, false], [2, 1, false], [2, 3, true]], "the first cannot go up, the last cannot go down");
  panel._bind();
  let stopped = false;
  bound.click({ stopPropagation: () => { stopped = true; } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(asked, [["queue.move", { index: 1, to: 0, revision: 7 }]]);
  assert.ok(stopped, "the row under the button must not play");
  assert.equal(focused, 0, "the keyboard follows the title");
});
