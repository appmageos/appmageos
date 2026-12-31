// What plays next, playlists from files and stations that are really the person's
// (docs/usage.md, "What plays next" N1 to N4, "Playlists" P5 and P6, "Radio stations" R1 to R4).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { MediaPlaybackController } from "../src/client/MediaPlaybackController.js";
import { MediaPlaybackState } from "../src/client/MediaPlaybackState.js";
import { MediaQueueController } from "../src/client/MediaQueueController.js";
import { MediaSourceResolver } from "../src/client/MediaSourceResolver.js";
import { MediaWorkspaceController } from "../src/client/MediaWorkspaceController.js";
import { MediaWorkspaceState } from "../src/client/MediaWorkspaceState.js";
import { MediaContentHost } from "../src/client/components/shell/MediaContentHost.js";
import { RadioHomeView } from "../src/client/components/radio/RadioHomeView.js";
import { MediaPlaybackBar } from "../src/client/components/shell/MediaPlaybackBar.js";
import { MediaDatabase } from "../src/server/services/media/MediaDatabase.js";
import { MediaPlaylistService } from "../src/server/services/media/MediaPlaylistService.js";
import { MediaResourceService } from "../src/server/services/media/MediaResourceService.js";
import { RadioDirectoryService } from "../src/server/services/media/RadioDirectoryService.js";
import { failureKind } from "../src/client/PlaybackFailure.js";
import { VideoMediaBackend } from "../src/client/VideoMediaBackend.js";
import { mediaComponent, mediaContract } from "./helpers/media-component-fixture.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const song = (name) => ({ title: name, sourceUri: `/Music/${name}.mp3`, streamUrl: `/s/${name}`, kind: "audio", sourceType: "local" });

/** The real player with an engine that plays everything at once. */
function player() {
  globalThis.document ||= { createElement: () => ({ style: {}, addEventListener() {}, pause() {}, load() {} }) };
  const played = [], state = new MediaPlaybackState(), queue = new MediaQueueController();
  const rpc = async (method, params) => {
    if (method === "AudioEngineRpc.playTrack") { played.push(params.track.title); return { success: true, status: "playing", track: params.track, position: 0, duration: 100, playbackRate: 1 }; }
    if (method === "AudioEngineRpc.pauseTrack") return { success: true, status: "paused", position: 0, duration: 0 };
    return method === "AudioEngineRpc.resumeTrack" ? { success: true, status: "playing" } : null;
  };
  const controller = new MediaPlaybackController({ playbackState: state, queueController: queue, sourceResolver: { resolve: async (item) => ({ ...(typeof item === "string" ? song(item) : item) }) }, appClient: { rpc, socket: { on() {}, off() {} } } });
  return { controller, state, queue, played };
}

test("N1: what is added while something else plays comes after it, the first one too", async () => {
  for (const add of ["enqueueLast", "enqueueNext"]) {
    const { controller, queue, played } = player();
    await controller.playTrack(song("now"));
    queue[add]([song("a"), song("b")]);
    assert.equal(queue.playingIndex, -1, "nothing of the queue has its turn yet");
    await controller._handleTrackEnded();
    await controller._handleTrackEnded();
    await controller._handleTrackEnded();
    assert.deepEqual(played, ["now", "a", "b"], add);
  }
});

test("N1: an empty queue with nothing playing begins with its first item", async () => {
  const { controller, queue, played } = player();
  queue.enqueueLast([song("a"), song("b")]);
  assert.equal(queue.playingIndex, 0);
  await controller.togglePlayPause();
  await controller.next();
  assert.deepEqual(played, ["a", "b"]);
});

test("N2: taking out the title that plays leaves out no other", async () => {
  const { controller, queue, played } = player();
  await controller.playQueue(["a", "b", "c"].map(song), 0);
  queue.removeAt(0);
  await controller._handleTrackEnded();
  await controller._handleTrackEnded();
  assert.deepEqual(played, ["a", "b", "c"]);
  queue.removeAt(1); // the last one plays: nothing comes after it
  assert.equal(queue.hasNext("off", false), false);
});

test("N3: with Repeat One a title that ended plays again, and Next goes on", async () => {
  const { controller, state, played } = player();
  await controller.playQueue(["a", "b"].map(song), 0);
  state.setRepeatMode("one");
  await controller._handleTrackEnded();
  assert.deepEqual(played, ["a"], "repeated, not left");
  await controller.next();
  await controller.next();
  assert.deepEqual(played, ["a", "b", "a"]);
});

test("N4: in shuffle a title chosen by hand comes in between, and every other one still has its turn", () => {
  const queue = new MediaQueueController();
  queue.setQueue(Array.from({ length: 6 }, (_, index) => song(String(index))), 0);
  const heard = [queue.getCurrent().title];
  heard.push(queue.advance("off", true).title);
  const chosen = ["1", "2", "3", "4", "5"].find((title) => !heard.includes(title));
  heard.push(queue.select(Number(chosen)).title);
  for (let item; (item = queue.advance("off", true));) heard.push(item.title);
  assert.deepEqual([...heard].sort(), ["0", "1", "2", "3", "4", "5"]);
});

test("queue.play and playback.next answer only when their own item plays", async () => {
  const { controller, state, queue, played } = player();
  const workspaceState = new MediaWorkspaceState();
  const contract = mediaContract({ playbackController: controller, workspaceController: new MediaWorkspaceController({ workspaceState, playbackController: controller }), workspaceState });
  queue.setQueue(["a", "b", "c"], 0);
  const { verification } = await contract.execute("queue.play", { index: 1, revision: queue.revision });
  assert.equal(verification.passed, true);
  await contract.execute("playback.next");
  assert.deepEqual(played, ["b", "c"]);
  assert.deepEqual(contract.read("queue.state").value.items.map(({ title, sourceUri }) => [title, sourceUri]), [["a", "a"], ["b", "b"], ["c", "c"]], "an address has a name in the list");
  // The player stays with what it played: that is not the item that was asked for.
  controller.playTrack = async () => { state.setStatus("playing"); };
  await assert.rejects(contract.execute("queue.play", { index: 0, revision: queue.revision }), { code: "VERIFICATION_FAILED" });
});

test("opening an album, artist or playlist that isn't there is refused and changes nothing", async () => {
  const { controller } = player();
  const workspaceState = new MediaWorkspaceState();
  workspaceState.setTab("video");
  const workspace = new MediaWorkspaceController({ workspaceState, playbackController: controller });
  const contract = mediaContract({ playbackController: controller, workspaceController: workspace, workspaceState });
  let total = 0;
  workspace.waitForContent = async () => ({ searchQuery: "", collections: [{ kind: "songs", total }] });
  for (const id of ["workspace.album.open", "workspace.artist.open"]) {
    await assert.rejects(contract.execute(id, "Nobody"), { code: "TARGET_NOT_FOUND" });
    assert.deepEqual([workspaceState.activeTab, workspaceState.viewDetailContext], ["video", null]);
  }
  total = 3;
  await contract.execute("workspace.album.open", "Trip");
  assert.equal(workspaceState.viewDetailContext.name, "Trip");
  workspace.waitForContent = async () => { throw Object.assign(new Error("Playlist not found"), { code: "SEARCH_FAILED" }); };
  await assert.rejects(contract.execute("workspace.playlist.select", "gone"), { code: "TARGET_NOT_FOUND" });
  assert.deepEqual([workspaceState.activeTab, workspaceState.viewDetailContext.name], ["music", "Trip"]);
});

test("opening Media never changes the computer's volume or mute", () => {
  const app = mediaComponent();
  const asked = [];
  app.playback = { setVolume: (value) => asked.push(["volume", value]), toggleMute: () => asked.push(["mute"]) };
  app.playbackState = new MediaPlaybackState();
  app.workspaceState = new MediaWorkspaceState();
  app.workspace = { navigateToTab: (tab) => app.workspaceState.setTab(tab) };
  const saved = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => JSON.stringify({ activeTab: "music", volume: 1, muted: true, repeatMode: "all" }), setItem() {} } });
  try { app._restoreSessionState(); }
  finally { if (saved) Object.defineProperty(globalThis, "localStorage", saved); else delete globalThis.localStorage; }
  assert.deepEqual([asked, app.playbackState.repeatMode, app.workspaceState.activeTab], [[], "all", "music"]);
  app.playback = null;
  app.destroy();
});

test("two playlists with one name are two views", () => {
  const drawn = [];
  const host = Object.assign(Object.create(MediaContentHost.prototype), { element: { appendChild() {} }, currentViewType: null, currentViewInstance: null,
    state: Object.assign(new MediaWorkspaceState(), { activeTab: "none" }) });
  for (const id of ["p1", "p2"]) {
    host.state.viewDetailContext = { type: "playlist", id, name: "Trip" };
    host._mountView();
    drawn.push(host.currentViewType);
    host.currentViewInstance = {};
  }
  assert.notEqual(drawn[0], drawn[1]);
});

test("P5: a playlist file may be M3U or PLS, name places beside itself, and one from the network names no file of this computer", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "media-list-files-"));
  const resource = new MediaResourceService({});
  try {
    const m3u = path.join(dir, "trip.m3u"), pls = path.join(dir, "radio.pls");
    await fs.writeFile(m3u, "\uFEFF#EXTM3U\r\n#EXTINF:3,One\r\nsongs/one.mp3\r\n../two.mp3\r\n/abs/three.mp3\r\nfile:///abs/four%20.mp3\r\nhttps://r.example/s\r\n");
    assert.deepEqual((await resource.parsePlaylist(m3u)).map(({ uri }) => uri), [path.join(dir, "songs/one.mp3"), path.join(path.dirname(dir), "two.mp3"), "/abs/three.mp3", "/abs/four .mp3", "https://r.example/s"]);
    await fs.writeFile(pls, "[playlist]\nNumberOfEntries=2\nFile2=b.mp3\nFile1=https://r.example/live\nTitle1=Radio One\nLength1=-1\nVersion=2\n");
    assert.deepEqual(await resource.parsePlaylist(pls), [{ uri: "https://r.example/live", sourceType: "network", title: "Radio One" }, { uri: path.join(dir, "b.mp3"), sourceType: "local", title: "b.mp3" }]);
    const from = (entry) => resource._entryPlace(entry, "https://r.example/lists/a.m3u").uri;
    assert.deepEqual([from("live/1.mp3"), from("/etc/passwd"), from("file:///etc/passwd")], ["https://r.example/lists/live/1.mp3", "https://r.example/etc/passwd", ""]);
    const kinds = await Promise.all(["pls", "m3u", "m3u8", "mp3"].map(async (end) => Boolean((await resource.resolveResource(`https://r.example/a.${end}`)).isPlaylist)));
    assert.deepEqual(kinds, [true, true, false, false]);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("R4: a station whose address is a list plays the stream in it and keeps its own address", async () => {
  const asked = [];
  const resolver = new MediaSourceResolver({ rpc: async (method, input) => { asked.push([method, input.uri]); return [{ uri: "https://r.example/live" }]; } });
  const track = await resolver.resolve({ stationuuid: "s", name: "Radio", url: "https://r.example/listen.pls" });
  assert.deepEqual([track.sourceUri, track.streamUrl, asked], ["https://r.example/listen.pls", "https://r.example/live", [["MediaRpc.parsePlaylist", "https://r.example/listen.pls"]]]);
  assert.equal((await resolver.resolve({ stationuuid: "s", name: "Radio", url: "https://r.example/live" })).streamUrl, "https://r.example/live");
  assert.equal(asked.length, 1);
});

async function withServices(run) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "media-stations-"));
  const db = new MediaDatabase({ baseDir: dir });
  await db.init();
  const radio = new RadioDirectoryService({ log: quiet }, db);
  const offline = async () => { throw new Error("offline"); };
  radio.provider = { getPopularStations: offline, getTrendingStations: offline, getByCountry: offline, getByLanguage: offline, getByTag: offline, search: offline };
  try { await run({ db, radio }); }
  finally { await db.close(); await fs.rm(dir, { recursive: true, force: true }); }
}

test("R1: favorites are only the person's, and every list shows which stations those are", () => withServices(async ({ radio }) => {
  for (const { stationuuid } of await radio.getFavorites()) await radio.removeFavorite(stationuuid);
  assert.deepEqual((await radio.getRadioHome("de")).favorites, []);
  const [first, second] = (await radio.getRadioHome("en-US")).popular;
  await radio.addFavorite(first);
  const home = await radio.getRadioHome("en-US");
  assert.deepEqual(home.favorites.map(({ stationuuid }) => stationuuid), [first.stationuuid]);
  const heart = (list, { stationuuid }) => list.find((station) => station.stationuuid === stationuuid)?.isFavorite;
  assert.deepEqual([heart(home.popular, first), heart(home.popular, second)], [true, false]);
  assert.equal(heart(await radio.searchStations({ name: first.name }), first), true);
  await radio.removeFavorite(first.stationuuid);
  assert.deepEqual((await radio.getRadioHome("en-US")).favorites, []);
}));

test("R2: without a connection no other stations stand in for those that were asked for", () => withServices(async ({ radio }) => {
  assert.deepEqual(await radio.getStationsByLanguage("Tamil"), []);
  assert.deepEqual([...new Set((await radio.getStationsByLanguage("german")).map(({ language }) => language))], ["German"]);
  assert.deepEqual(await radio.searchStations({ country: "India" }), []);
  assert.deepEqual([...new Set((await radio.searchStations({ country: "Germany" })).map(({ country }) => country))], ["Germany"]);
  const home = await radio.getRadioHome("ta");
  assert.deepEqual([home.countryCode, home.local], ["IN", []]);
}));

test("R3: a station needs a name and an address of the web", () => withServices(async ({ radio }) => {
  for (const wrong of [{ name: " ", url: "https://r.example" }, { name: "x", url: "" }, { name: "x", url: "no address" }, { name: "x", url: "file:///etc/passwd" }]) await assert.rejects(radio.addManualStation(wrong), { code: "INVALID_STATION" });
  await assert.rejects(radio.addFavorite({ name: "without id" }), { code: "INVALID_STATION" });
  assert.equal((await radio.getFavorites()).length, 6, "only those of the first start");
  assert.equal((await radio.addManualStation({ name: " Jazz ", url: " https://r.example/s " })).name, "Jazz");
}));

test("P6: a name with a line break adds no entry to an exported playlist", () => withServices(async ({ db }) => {
  const lists = new MediaPlaylistService({}, db);
  const { id } = await lists.createPlaylist({ name: "Trip\n/etc/passwd" });
  await lists.addItem({ playlistId: id, sourceUri: "/m/a.mp3", title: "a\r\nhttps://evil.example/x" });
  assert.deepEqual((await lists.exportM3u(id)).split("\n").filter((line) => line && !line.startsWith("#")), ["/m/a.mp3"]);
}));

test("the stations of a genre that was left don't come back over the next one", async () => {
  const answers = new Map();
  const drawn = [];
  const view = Object.assign(Object.create(RadioHomeView.prototype), { _log: quiet, _render() { drawn.push([this.activeCategoryFilter?.value, this.categoryStations.length, this.isLoading]); }, _bind() {},
    appClient: { rpc: (_method, { value }) => new Promise((resolve) => answers.set(value, resolve)) } });
  const slow = view._openCategory({ type: "tag", name: "#rock", value: "rock" });
  const next = view._openCategory({ type: "tag", name: "#jazz", value: "jazz" });
  answers.get("jazz")([{ name: "Jazz" }]);
  await next;
  answers.get("rock")([{ name: "Rock" }, { name: "Rock 2" }]);
  await slow;
  assert.deepEqual([view.activeCategoryFilter.value, view.categoryStations, view.isLoading], ["jazz", [{ name: "Jazz" }], false]);
  assert.deepEqual(drawn.at(-1), ["jazz", 1, false]);
});

test("R1: a new account finds six stations among its favorites, once; taken out, they stay out", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "media-favorites-"));
  const counts = [];
  try {
    for (let start = 0; start < 3; start++) {
      const db = new MediaDatabase({ baseDir: dir });
      await db.init();
      counts.push((await db.get("SELECT COUNT(*) AS n FROM radio_favorites")).n);
      if (start === 1) await db.run("DELETE FROM radio_favorites");
      await db.close();
    }
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
  assert.deepEqual(counts, [6, 6, 0]);
});

test("R5: a genre on Home opens its stations in Radio", async () => {
  const saved = globalThis.document;
  const asked = [];
  globalThis.document = { createElement: () => ({ querySelector: () => null, querySelectorAll: () => [] }) };
  try {
    const state = new MediaWorkspaceState();
    const workspace = new MediaWorkspaceController({ workspaceState: state });
    workspace.viewStationsOf("jazz");
    assert.equal(state.activeTab, "radio");
    const view = new RadioHomeView({ workspaceState: state, workspaceController: workspace, playbackController: { state: new MediaPlaybackState() }, appClient: { rpc: async (method, input) => { asked.push([method, input.value]); return [{ name: "Jazz" }]; } } });
    await view.ready;
    assert.deepEqual([asked, view.categoryStations, state.radioCategory], [[["MediaRpc.getRadioStations", "jazz"]], [{ name: "Jazz" }], null]);
    view.destroy();
  } finally { globalThis.document = saved; }
});

test("while a station plays, Next is there for a title that waits in the queue", () => {
  const queue = new MediaQueueController();
  const bar = Object.assign(Object.create(MediaPlaybackBar.prototype), { playback: { queue }, playbackState: { repeatMode: "off", shuffle: false } });
  assert.deepEqual(bar._navDisabled(true), { disablePrevious: true, disableNext: true });
  queue.playsOutside = () => true; // the station
  queue.enqueueLast([song("a")]);
  assert.equal(bar._navDisabled(true).disableNext, false);
  assert.deepEqual(bar._navDisabled(false), { disablePrevious: false, disableNext: false });
});

test("F7: a video is as loud as the computer's volume says, and no quieter", async () => {
  const saved = globalThis.document, video = { style: {}, volume: 1, muted: false, addEventListener() {}, setAttribute() {}, pause() {}, load() {}, remove() {} };
  globalThis.document = { createElement: () => video };
  try {
    const asked = [];
    const controller = Object.assign(Object.create(MediaPlaybackController.prototype), { state: new MediaPlaybackState(), videoBackend: new VideoMediaBackend({}),
      audioBackend: { setVolume: (value) => asked.push(value), setMuted: (value) => asked.push(value) } });
    controller.setVolume(0.5); controller.toggleMute();
    assert.deepEqual([asked, video.volume, video.muted], [[0.5, true], 1, false]);
  } finally { globalThis.document = saved; }
});

test("F6: a sound that can't be measured gets a light that is the same for all, no invented wave", () => {
  const points = [];
  const ctx = new Proxy({}, { get: (_target, name) => (name === "createLinearGradient" ? () => ({ addColorStop() {} }) : (...input) => { if (/lineTo|fillRect/u.test(name)) points.push([name, ...input]); }), set: () => true });
  const bar = (analyser, mode) => Object.assign(Object.create(MediaPlaybackBar.prototype), { visualizerMode: mode, playback: { getAnalyser: () => analyser }, playbackState: { status: "playing", currentTrack: { sourceType: "radio" }, volume: 1 },
    element: { querySelector: () => ({ width: 64, height: 20, getContext: () => ctx }) } });
  for (const mode of ["oscilloscope", "spectrum"]) {
    points.length = 0;
    bar(null, mode)._drawVisualizer(700);
    assert.deepEqual(points.map(([name, , y]) => [name, y]), [["lineTo", 10], ["lineTo", 10]], mode);
  }
  points.length = 0;
  bar({ getByteTimeDomainData: (data) => data.fill(192) }, "oscilloscope")._drawVisualizer(700);
  assert.equal(points.length, 63, "what is measured is drawn");
  assert.equal(points[0][2], 15);
});

/** What still plays, in its order, after "now" outside the queue ended. */
async function rest({ controller, played }) {
  for (let count = 0; count < 8; count += 1) await controller._handleTrackEnded();
  return played.slice(1).join("");
}

test("N1 and N2: moving titles while one waits leaves out none", async () => {
  for (const [from, to, order] of [[1, 0, "bac"], [0, 2, "bca"], [2, 0, "cab"], [0, 1, "bac"]]) {
    const it = player();
    await it.controller.playTrack(song("now"));
    it.queue.enqueueLast(["a", "b", "c"].map(song));
    it.queue.move(from, to);
    assert.equal(await rest(it), order, `${from} to ${to}`);
  }
  const it = player();
  await it.controller.playQueue(["a", "b", "c", "d"].map(song), 0);
  it.queue.removeAt(0);
  it.queue.move(1, 0);
  assert.equal(await rest(it), "cbd");
  const later = player(); // b plays and is taken out: a is over, and c and d wait behind the gap
  await later.controller.playQueue(["a", "b", "c", "d"].map(song), 1);
  later.queue.removeAt(1);
  later.queue.move(2, 1);
  assert.equal(await rest(later), "dc");
});

test("N4: in shuffle nothing comes twice and nothing is left out while the queue is changed", async () => {
  for (let round = 0; round < 40; round += 1) {
    const it = player();
    it.state.setShuffle(true);
    await it.controller.playQueue(["a", "b", "c", "d", "e"].map(song), 0);
    await it.controller.next();
    const [, second] = it.played;
    it.queue.enqueueLast(song("f"));
    it.queue.move(0, 5);
    it.queue.enqueueNext(song("n"));
    await it.controller.next();
    assert.equal(it.played[2], "n", "Play Next is next in shuffle too");
    it.queue.removeAt(it.queue.items.findIndex(({ title }) => title === "n"));
    await rest(it);
    assert.deepEqual([...it.played].sort(), ["a", "b", "c", "d", "e", "f", "n"], `second was ${second}`);
  }
  const it = player();
  it.state.setShuffle(true);
  await it.controller.playTrack(song("now"));
  it.queue.enqueueLast(["a", "b", "c"].map(song));
  assert.equal([...await rest(it)].sort().join(""), "abc");
});

test("N1: what waits in the queue goes on when the title outside it can't be played", async () => {
  const it = player(), resolve = it.controller.resolver.resolve;
  it.controller.resolver.resolve = async (item) => { if (item.title === "broken") throw Object.assign(new Error("gone"), { code: "TARGET_NOT_FOUND" }); return resolve(item); };
  it.queue.playsOutside = () => true;
  it.queue.enqueueLast(song("a"));
  await it.controller.playTrack(song("broken"));
  assert.deepEqual(it.played, ["a"]);
});

test("P7: playlists that name each other are read once, a station's own list plays its stream, an empty one says so", async () => {
  const lists = { "https://r.example/a.m3u": ["https://r.example/b.m3u"], "https://r.example/b.m3u": ["https://r.example/a.m3u"], "/m/self.m3u": ["/m/self.m3u", "/m/song.mp3"],
    "https://r.example/all.m3u": ["https://r.example/one.pls"], "https://r.example/one.pls": ["https://r.example/live"], "/m/empty.m3u": [] };
  for (const [source, plays, kind, most] of [["https://r.example/a.m3u", [], "nested", 2], ["/m/self.m3u", ["/m/song.mp3"], null, 1], ["https://r.example/all.m3u", ["https://r.example/live"], null, 2], ["/m/empty.m3u", [], "empty", 1]]) {
    const it = player(), reads = [], streams = [];
    const placed = (uri) => ({ uri, sourceType: uri.startsWith("http") ? "network" : "local", title: uri });
    const rpc = it.controller.appClient.rpc;
    it.controller.audioBackend.load = async (stream) => { streams.push(stream); };
    it.controller.resolver = new MediaSourceResolver({ rpc: async (method, input) => {
      if (method === "MediaRpc.parsePlaylist") { assert.ok(reads.push(input.uri) < 10, "read again and again"); return lists[input.uri].map(placed); }
      if (method === "MediaRpc.resolveResource") return { ...placed(input.uri), streamUrl: input.uri, kind: "audio", isPlaylist: input.uri in lists };
      return rpc(method, input);
    } });
    await it.controller.playTrack(source);
    assert.deepEqual([streams, it.state.notice?.kind ?? null, reads.length], [plays, kind ?? (source === "/m/self.m3u" ? "nested" : null), most], source);
  }
  assert.equal(failureKind({ code: "PLAYLIST_EMPTY" }, "/m/a.m3u"), "empty");
});

test("P7: a list that never ends is not read to its end", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "media-long-list-"));
  try {
    const file = path.join(dir, "long.m3u");
    await fs.writeFile(file, "#\n".repeat(600_000));
    await assert.rejects(new MediaResourceService({}).parsePlaylist(file), /too large/u);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("an agent plays an album, a playlist or all songs, puts a title next, and sees the details of any title", async () => {
  const { controller, state, queue, played } = player();
  const workspaceState = new MediaWorkspaceState(), asked = [];
  const component = mediaComponent();
  const contract = mediaContract({ playbackController: controller, workspaceController: new MediaWorkspaceController({ workspaceState, playbackController: controller }), workspaceState }, component);
  component.appClient = { rpc: async (method, input) => {
    asked.push([method, input]);
    if (method === "MediaRpc.getPlaylist") { if (input.id !== "p1") throw new Error("Playlist not found"); return { items: [song("x"), song("y")] }; }
    if (method === "MediaRpc.resolveResource") { if (input.uri === "/none.mp3") throw new Error("File not found: /none.mp3"); return { uri: input.uri, title: "Else", artist: "Ana" }; }
    return input.album === "None" ? [] : ["a", "b", "c"].map((name) => ({ id: name, ...song(name) }));
  } };
  await contract.execute("playback.collection.play", { kind: "album", name: "Trip", artist: "Ana" });
  assert.deepEqual([asked[0][1].album, asked[0][1].artist, played, state.shuffle], ["Trip", "Ana", ["a"], false]);
  await contract.execute("queue.play-next", ["/Music/n.mp3"]);
  assert.deepEqual(queue.items.map((item) => item.title ?? item), ["a", "/Music/n.mp3", "b", "c"]);
  const random = Math.random;
  Math.random = () => 0.9;
  try { await contract.execute("playback.collection.play", { kind: "playlist", name: "p1", shuffle: true }); }
  finally { Math.random = random; }
  assert.deepEqual([queue.items.length, queue.currentIndex, state.shuffle], [2, 1, true], "shuffled, any title may be the first");
  await contract.execute("playback.collection.play", { kind: "playlist", name: "p1", shuffle: false });
  assert.deepEqual([played.at(-1), state.shuffle], ["x", false], "in its order, also after an earlier shuffle");
  await contract.execute("playback.collection.play", { kind: "songs" });
  assert.equal(queue.items.length, 3);
  for (const [input, code] of [[{ kind: "album", name: "None" }, "TARGET_NOT_FOUND"], [{ kind: "playlist", name: "gone" }, "TARGET_NOT_FOUND"], [{ kind: "album" }, "INVALID_COMMAND_INPUT"], [{ kind: "songs", name: "x" }, "INVALID_COMMAND_INPUT"]]) await assert.rejects(contract.execute("playback.collection.play", input), { code });
  assert.equal(queue.items.length, 3, "what was refused changed nothing");
  await contract.execute("workspace.media-info.open", { source: "/Music/else.mp3" });
  assert.deepEqual([workspaceState.activeModal, workspaceState.modalData.title, workspaceState.modalData.sourceUri], ["media_info", "Else", "/Music/else.mp3"]);
  await assert.rejects(contract.execute("workspace.media-info.open", { source: "/none.mp3" }), { code: "TARGET_NOT_FOUND" });
});
