// Live contract of Media's jobs: `just test-media-live <instance> <uid> jobs` (or `person`), run as root on the machine.
// It plays files of its own at a very low level and a station of its own from this machine. The library folder, playlists and
// stations it makes are taken away again; the storage of Media and the sound settings are put back. The play history keeps
// its files' names, because Media has no way to take an entry out.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { exec, openOwnedWindow, pause, qualified, until } from "./live-contract-window.mjs";
import { HUMAN_SELECTORS, STORAGE_PREFIX, chooseTestVolume, planStorageRestore, preflightDecision, systemMatches } from "./media-live-contract.mjs";
import { asPerson, handsOf } from "./real-hands.mjs";

export const JOBS = Object.freeze(["open-media", "play", "pause", "stop", "next-title", "previous-title", "seek", "seek-relative", "set-volume", "mute", "set-speed", "set-repeat", "set-shuffle", "mini-window",
  "choose-subtitles", "set-visualizer", "show-media-info", "switch-view", "refresh-view", "browse-music", "browse-radio", "open-album", "open-artist", "open-playlist", "close-detail", "search", "scan-library",
  "show-library-folders", "add-library-folder", "remove-library-folder", "enter-address", "enter-station", "enter-playlist", "close-dialog", "toggle-sidebar", "add-to-queue", "play-next", "remove-from-queue", "move-in-queue",
  "play-from-queue", "clear-queue", "create-playlist", "rename-playlist", "delete-playlist", "add-to-playlist", "remove-from-playlist", "move-in-playlist", "export-playlist", "play-all", "shuffle-all", "show-in-files", "find-stations", "stations-of-a-kind",
  "add-favorite-station", "remove-favorite-station", "add-own-station", "play-pause-button", "volume-step", "mute-button", "repeat-button", "shuffle-button"]);
/** WebKit gives the full screen only after a person's key press, and the file dialog is another program's. */
export const PERSON_JOBS = Object.freeze(["fullscreen-video", "choose-file"]);

const uid = process.argv[2], mode = process.argv[3], APP = "org.appmage.Media";
assert.ok(["jobs", "person"].includes(mode), "Say jobs or person");
const app = await openOwnedWindow({ appId: APP, uid });
const system = async () => { const { volume, isMuted } = await app.rpc("SystemRpc.getSystemControls"); return { volume, isMuted }; };
const player = () => app.read("playback.state"), engine = () => app.rpc("AudioEngineRpc.getPlaybackState");
const near = (value, expected, within = 1.5) => Math.abs(value - expected) <= within;
const mark = `live-${crypto.randomUUID().slice(0, 8)}`;
const playlists = new Set(), stations = new Set(), played = new Set();
let folder = null, inLibrary = false, storage = null, sound = null, server = null, opened = false, touched = false, filesWindow = null;

/** Media's part of the browser storage, read and written in the desktop, which shares it and outlives the window. */
const storageNow = () => app.onDesktop(`return Object.fromEntries(Object.entries(localStorage).filter(([key]) => key.startsWith(${JSON.stringify(STORAGE_PREFIX)})));`);

async function makeFiles() {
  const [person, , , group, , home] = (await exec("getent", ["passwd", uid])).stdout.trim().split(":");
  folder = `${home}/appmage-${mark}`;
  await mkdir(folder);
  const make = (name, input, extra) => exec("ffmpeg", ["-v", "error", "-n", ...input, ...extra, `${folder}/${name}`], { timeout: 60_000 });
  for (const [index, title] of ["One", "Two", "Three"].entries()) {
    await make(`${title}.flac`, ["-f", "lavfi", "-i", `sine=frequency=${440 + index * 110}:duration=30`], ["-af", "volume=0.02", "-metadata", `title=${title} ${mark}`, "-metadata", `artist=Artist ${mark}`, "-metadata", `album=Album ${mark}`, "-metadata", `track=${index + 1}`]);
  }
  await make("Film.webm", ["-f", "lavfi", "-i", "testsrc=size=320x180:rate=15:duration=30"], ["-c:v", "libvpx", "-b:v", "200k"]);
  await writeFile(`${folder}/Film.en.srt`, "1\n00:00:00,000 --> 00:00:29,000\nLive check\n");
  await exec("chown", ["-R", `${person}:${group}`, folder]);
}

/** A station of our own: this machine sends the sound to itself. */
async function startStation() {
  const tone = await readFile(`${folder}/One.flac`);
  server = createServer((request, response) => {
    if (request.headers.host !== `127.0.0.1:${server.address().port}`) return void response.writeHead(403).end();
    if (request.url === "/live.flac") {   // with parts, as file servers do: Stop goes back to the start
      const from = Number(/^bytes=(\d+)-$/u.exec(request.headers.range || "")?.[1] ?? 0), part = tone.subarray(from);
      return void response.writeHead(from ? 206 : 200, { "content-type": "audio/flac", "accept-ranges": "bytes", "content-length": part.length, ...(from ? { "content-range": `bytes ${from}-${tone.length - 1}/${tone.length}` } : {}) }).end(part);
    }
    response.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${server.address().port}/live.flac`;
}

async function open(file) {
  played.add(file);
  touched = true;
  await app.command("playback.open", file);
  assert.equal((await player()).track.sourceUri, file);
}

async function work(done) {
  sound = await system().catch(() => null);
  const windows = await app.rpc("DesktopWindowRpc.listWindows");
  const { safe, problems } = preflightDecision({ daemon: await engine().catch(() => null), controls: sound, mediaWindows: windows.filter(item => item.appId === APP), mediaControllers: [] });
  assert.ok(safe, `UNSAFE_TO_MUTATE: ${problems.join("; ")}`);
  storage = await storageNow();
  await makeFiles();
  const [one, two, three] = ["One", "Two", "Three"].map(name => `${folder}/${name}.flac`), film = `${folder}/Film.webm`;
  opened = true;
  await app.open();
  assert.ok(systemMatches(sound, await system(), 0), "opening Media must not change the computer's volume or mute");
  if (mode === "person") return withPerson(done, film);

  // ---- the player, checked against the sound engine itself
  await open(one);
  assert.equal((await engine()).status, "playing"); done("open-media");
  await app.command("playback.pause");
  assert.equal((await engine()).status, "paused"); done("pause");
  await app.command("playback.seek", 10);
  assert.ok(near((await engine()).position, 10)); done("seek");
  await app.command("playback.seek.relative", 5);
  await until(async () => near((await engine()).position, 15), "the engine to be 5 s further"); done("seek-relative");
  await app.command("playback.play");
  assert.equal((await engine()).status, "playing"); done("play");
  await app.command("playback.rate.set", 1.25);
  assert.equal((await engine()).playbackRate, 1.25);
  await app.command("playback.rate.set", 1); done("set-speed");
  const quieter = chooseTestVolume(sound.volume / 100);
  assert.notEqual(quieter, null, "the computer's volume is too low to try a lower one; set it to 20 % or more");
  await app.command("playback.volume.set", quieter);
  await until(async () => near((await system()).volume, quieter * 100, 1), "the computer's volume to follow"); done("set-volume");
  await app.command("playback.muted.set", !sound.isMuted);
  await until(async () => (await system()).isMuted === !sound.isMuted, "mute to follow");
  await app.command("playback.muted.set", sound.isMuted); done("mute");
  for (const value of ["all", "one", "off"]) { await app.command("playback.repeat.set", value); assert.equal((await player()).repeatMode, value); } done("set-repeat");
  for (const value of [true, false]) { await app.command("playback.shuffle.set", value); assert.equal((await player()).shuffle, value); } done("set-shuffle");
  // The buttons and the arrow key, as a person uses them.
  const click = selector => app.inWindow(`document.querySelector(${JSON.stringify(selector)}).click(); return true;`);
  const button = async (job, selector, field, changed) => {
    await click(selector);
    await until(async () => changed((await player())[field]), `${job} to work`);
    done(job);
  };
  await button("play-pause-button", HUMAN_SELECTORS.playPause, "status", value => value === "paused");
  await click(HUMAN_SELECTORS.playPause);
  await until(async () => (await engine()).status === "playing", "the sound to go on");
  await button("mute-button", HUMAN_SELECTORS.mute, "muted", value => value === !sound.isMuted);
  await click(HUMAN_SELECTORS.mute);
  await until(async () => (await system()).isMuted === sound.isMuted, "mute to be as before");
  await button("repeat-button", HUMAN_SELECTORS.repeat, "repeatMode", value => value !== "off");
  await app.command("playback.repeat.set", "off");
  await button("shuffle-button", HUMAN_SELECTORS.shuffle, "shuffle", value => value === true);
  await app.command("playback.shuffle.set", false);
  await app.inWindow(`document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", code: "ArrowDown", bubbles: true })); return true;`);
  await until(async () => (await player()).volume < quieter - 0.01, "the arrow key to lower the volume"); done("volume-step");

  await app.command("workspace.visualizer.set", "spectrum");
  assert.equal((await app.read("workspace.state")).visualizerMode, "spectrum"); done("set-visualizer");
  await app.command("workspace.media-info.open");
  assert.equal((await app.read("workspace.state")).modal, "media_info");
  await app.command("workspace.media-info.open", { source: two });
  assert.ok(await app.inWindow(`return document.querySelector(".media-modal")?.textContent.includes(${JSON.stringify(`Two ${mark}`)});`)); done("show-media-info");
  await app.refused("workspace.media-info.open", { source: `${folder}/none.flac` }, "TARGET_NOT_FOUND");
  await app.command("workspace.modal.close");
  assert.equal((await app.read("workspace.state")).modal, null); done("close-dialog");
  const width = () => app.inWindow("return window.innerWidth;"), before = await width();
  await app.command("playback.pip.toggle");
  await until(async () => (await width()) < before, "the window to become small");
  await app.command("playback.pip.toggle");
  await until(async () => (await width()) === before, "the window to have its size again"); done("mini-window");
  await app.command("playback.stop");
  assert.ok((await player()).position < 1); done("stop");

  // ---- the queue: what is added while something else plays has its turn, the first one too
  if ((await app.read("queue.state")).total) await app.command("queue.clear");   // the person's own is in the storage that is put back
  await open(three);
  await app.command("queue.append", [one, two]);
  let queue = await app.read("queue.state");
  assert.deepEqual([queue.total, queue.currentIndex], [2, -1]); done("add-to-queue");
  await app.command("playback.next");
  assert.equal((await player()).track.sourceUri, one); done("next-title");
  await app.command("playback.next");
  assert.equal((await player()).track.sourceUri, two);
  await app.command("playback.previous");
  await until(async () => (await player()).track?.sourceUri === one, "the title before to play"); done("previous-title");
  queue = await app.read("queue.state");
  await app.command("queue.play-next", [three]);
  queue = await app.read("queue.state");
  assert.deepEqual(queue.items.map(item => item.sourceUri), [one, three, two]); done("play-next");
  await app.command("queue.remove", { index: 1, revision: queue.revision });
  queue = await app.read("queue.state");
  await app.command("queue.move", { index: 0, to: 1, revision: queue.revision });
  await app.refused("queue.remove", { index: 0, revision: queue.revision }, "STALE_QUEUE");
  queue = await app.read("queue.state");
  assert.deepEqual(queue.items.map(item => item.sourceUri), [two, one]); done("move-in-queue");
  await app.command("queue.play", { index: 0, revision: queue.revision });
  assert.equal((await player()).track.sourceUri, two); done("play-from-queue");
  await app.command("queue.remove", { index: 1, revision: (await app.read("queue.state")).revision });
  assert.deepEqual((await app.read("queue.state")).items.map(item => item.sourceUri), [two]); done("remove-from-queue");
  await app.command("queue.clear");
  assert.equal((await app.read("queue.state")).total, 0); done("clear-queue");
  for (const file of [one, two, three]) played.add(file);

  // ---- a film with the subtitles beside it
  await open(film);
  const track = await until(async () => (await player()).subtitleTracks[0], "the subtitles beside the film");
  await app.command("playback.subtitle.select", track.id);
  assert.equal((await player()).activeSubtitleTrack, track.id); done("choose-subtitles");
  await app.refused("playback.subtitle.select", "none-such", "INVALID_COMMAND_INPUT");
  await app.command("playback.stop");

  // ---- the library
  await app.rpc("MediaRpc.addLibraryFolder", { path: folder, kind: "all" }); inLibrary = true;
  assert.ok((await app.rpc("MediaRpc.getLibraryFolders")).some(item => item.path === folder)); done("add-library-folder");
  await app.command("workspace.library.scan");
  const songs = await until(async () => { const found = await app.rpc("MediaRpc.getSongs", { album: `Album ${mark}`, sort: "album" }); return found.length === 3 && found; }, "the three songs in the library", { timeout: 60_000 });
  assert.deepEqual(songs.map(item => item.title), ["One", "Two", "Three"].map(title => `${title} ${mark}`)); done("scan-library");
  for (const value of ["songs", "albums", "artists", "genres"]) { await app.command("workspace.music.select", value); assert.equal((await app.read("workspace.state")).musicSubview, value); } done("browse-music");
  await app.command("playback.collection.play", { kind: "album", name: `Album ${mark}` });
  assert.deepEqual([(await app.read("queue.state")).total, (await player()).track.sourceUri], [3, one]); done("play-all");
  await app.command("playback.collection.play", { kind: "artist", name: `Artist ${mark}`, shuffle: true });
  assert.deepEqual([(await app.read("queue.state")).total, (await player()).shuffle], [3, true]); done("shuffle-all");
  await app.command("playback.shuffle.set", false);
  await app.refused("playback.collection.play", { kind: "album", name: `No ${mark}` }, "TARGET_NOT_FOUND");
  await app.command("playback.stop");
  await app.command("workspace.album.open", `Album ${mark}`);
  await showInFiles(`One ${mark}`); done("show-in-files");
  assert.equal((await app.read("workspace.content")).collections.find(item => item.kind === "songs").total, 3); done("open-album");
  await app.command("workspace.detail.close");
  assert.equal((await app.read("workspace.state")).selectedRecord, null); done("close-detail");
  await app.command("workspace.artist.open", `Artist ${mark}`);
  assert.equal((await app.read("workspace.content")).collections.find(item => item.kind === "songs").total, 3); done("open-artist");
  await app.refused("workspace.album.open", `No ${mark}`, "TARGET_NOT_FOUND");
  await app.command("workspace.detail.close");
  await app.command("workspace.music.select", "songs");
  await app.command("workspace.search.set", `Two ${mark}`);
  assert.equal((await app.read("workspace.content")).collections.find(item => item.kind === "songs").total, 1); done("search");
  await app.command("workspace.search.set", "");
  for (const view of ["home", "video", "playlists", "queue", "radio", "music"]) { await app.command("workspace.view.select", view); assert.equal((await app.read("workspace.state")).view, view); } done("switch-view");
  await app.command("workspace.refresh"); done("refresh-view");
  const { sidebarCollapsed } = await app.read("workspace.state");
  for (const value of [!sidebarCollapsed, sidebarCollapsed]) { await app.command("workspace.sidebar.toggle"); assert.equal((await app.read("workspace.state")).sidebarCollapsed, value); } done("toggle-sidebar");
  for (const [command, modal, job] of [["workspace.library.folders.open", "library_folders", "show-library-folders"], ["workspace.url.open", "open_url", "enter-address"], ["workspace.radio.open", "add_radio", "enter-station"], ["workspace.playlist.open", "create_playlist", "enter-playlist"]]) {
    await app.command(command);
    assert.equal((await app.read("workspace.state")).modal, modal);
    await app.command("workspace.modal.close"); done(job);
  }

  // ---- playlists
  const { id } = await app.rpc("MediaRpc.createPlaylist", { name: mark }); playlists.add(id);
  const list = () => app.rpc("MediaRpc.getPlaylist", { id }), names = async () => (await list()).items.map(item => item.title);
  assert.equal((await list()).name, mark); done("create-playlist");
  for (const [title, sourceUri] of [["a", one], ["b", two], ["c", three]]) await app.rpc("MediaRpc.addPlaylistItem", { playlistId: id, sourceUri, title });
  assert.deepEqual(await names(), ["a", "b", "c"]); done("add-to-playlist");
  await app.rpc("MediaRpc.movePlaylistItem", { playlistId: id, itemId: (await list()).items[2].id, to: 0 });
  assert.deepEqual(await names(), ["c", "a", "b"]); done("move-in-playlist");
  await app.rpc("MediaRpc.removePlaylistItem", { playlistId: id, itemId: (await list()).items[1].id });
  assert.deepEqual(await names(), ["c", "b"]); done("remove-from-playlist");
  await app.rpc("MediaRpc.updatePlaylist", { id, name: `${mark} renamed` });
  assert.equal((await list()).name, `${mark} renamed`); done("rename-playlist");
  const entries = String(await app.rpc("MediaRpc.exportPlaylistM3u", { id })).split("\n").filter(line => line && !line.startsWith("#"));
  assert.deepEqual(entries, [three, two]); done("export-playlist");
  await app.command("workspace.playlist.select", id);
  assert.equal((await app.read("workspace.state")).selectedRecord.id, id); done("open-playlist");
  await app.command("workspace.detail.close");
  await app.rpc("MediaRpc.deletePlaylist", { id });
  assert.ok(!(await app.rpc("MediaRpc.listPlaylists")).some(item => item.id === id)); playlists.delete(id); done("delete-playlist");
  await app.refused("workspace.playlist.select", id, "TARGET_NOT_FOUND");

  // ---- stations: only our own is played
  for (const value of ["explore", "favorites", "search", "categories"]) { await app.command("workspace.radio.select", value); assert.equal((await app.read("workspace.state")).radioSubview, value); } done("browse-radio");
  const favorites = async () => (await app.rpc("MediaRpc.getRadioHome", {})).favorites.map(item => item.stationuuid), kept = await favorites();
  const own = await app.rpc("MediaRpc.addManualStation", { name: mark, url: await startStation() }); stations.add(own.stationuuid);
  assert.ok((await favorites()).includes(own.stationuuid));
  await open(own.url); done("add-own-station");
  await app.command("playback.stop");
  await assert.rejects(app.rpc("MediaRpc.addManualStation", { name: mark, url: "no address" }));
  await app.rpc("MediaRpc.removeRadioFavorite", { stationuuid: own.stationuuid });
  assert.deepEqual((await favorites()).sort(), [...kept].sort()); stations.delete(own.stationuuid); done("remove-favorite-station");
  const found = await app.rpc("MediaRpc.getRadioStations", { type: "tag", value: "jazz", limit: 20 });
  assert.ok(found.length > 0); done("stations-of-a-kind");
  const candidate = found.find(item => !kept.includes(item.stationuuid));
  assert.ok(candidate, "a station that is no favorite yet"); stations.add(candidate.stationuuid);
  await app.rpc("MediaRpc.addRadioFavorite", { station: candidate });
  assert.ok((await favorites()).includes(candidate.stationuuid)); done("add-favorite-station");
  assert.ok((await app.rpc("MediaRpc.searchRadio", { name: candidate.name, limit: 40 })).some(item => item.name === candidate.name)); done("find-stations");

  await app.staleRefused("playback.pause");
  await app.rpc("MediaRpc.removeLibraryFolder", { path: folder }); inLibrary = false;
  assert.equal((await app.rpc("MediaRpc.getSongs", { album: `Album ${mark}` })).length, 0); done("remove-library-folder");
}

/** The menu of a song, as a person opens it with the right button. Only the Files window that comes of it is closed. */
async function showInFiles(title) {
  const windows = async () => (await app.rpc("DesktopWindowRpc.listWindows")).filter(item => item.appId === "org.appmage.Files");
  const before = new Set((await windows()).map(item => item.id));
  assert.equal(before.size, 0, "close Files first: the script opens a window of its own");
  await app.inWindow(`const row = [...document.querySelectorAll(".media-table-row")].find(item => item.textContent.includes(${JSON.stringify(title)}));
    row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 200, clientY: 200 }));
    document.querySelector('.media-context-menu [data-action="reveal"]').click(); return true;`);
  const shown = await until(async () => (await windows())[0], "Files to open");
  filesWindow = shown.id;
  await until(() => app.inOnly("org.appmage.Files", `return document.body.textContent.includes(${JSON.stringify(`appmage-${mark}`)}) && document.body.textContent.includes("One.flac");`), "Files to show the folder of the song");
  await closeFiles();
}

async function closeFiles() {
  if (!filesWindow) return;
  await app.rpc("DesktopWindowRpc.performAction", { id: filesWindow, action: "close" });
  await until(async () => !(await app.rpc("DesktopWindowRpc.listWindows")).some(item => item.id === filesWindow), "Files to close");
  filesWindow = null;
}

async function withPerson(done, film) {
  const waits = (check, what) => until(check, what, { timeout: 180_000, every: 500 });
  await open(film);
  await app.refused("workspace.fullscreen.set", true, "USER_ACTIVATION_REQUIRED");
  const hand = handsOf(uid);
  for (const [value, text, act] of [[true, "Press F in the Media window now.", () => hand.click(app.target, "video", { key: "f" })], [false, "Press F again.", () => hand.key("f")]]) {
    await asPerson(text, act);
    await waits(async () => (await app.read("workspace.state")).fullscreen === value, `fullscreen ${value}`);
  }
  done("fullscreen-video");
  const file = `${folder}/Two.flac`;
  played.add(file);
  await asPerson(`Choose Media, Open File in the menu now (or press Ctrl+O) and take ${file}.`, async () => { await hand.key("Control+o"); await hand.chooseFile(file); });
  await waits(async () => (await player()).track?.sourceUri === file, "the chosen file to play");
  done("choose-file");
}

await qualified({
  app: "media", work,
  cleanup: [
    ["sound stopped", async () => { if (touched) await app.rpc("AudioEngineRpc.stopTrack"); }],
    ["playlists", async () => { for (const id of playlists) await app.rpc("MediaRpc.deletePlaylist", { id }); }],
    ["stations", async () => { for (const stationuuid of stations) await app.rpc("MediaRpc.removeRadioFavorite", { stationuuid }); }],
    ["library folder", async () => { if (inLibrary) await app.rpc("MediaRpc.removeLibraryFolder", { path: folder }); }],
    ["Files window", closeFiles],
    ["window", () => app.close()],
    ["resume points", async () => { for (const sourceUri of played) await app.rpc("MediaRpc.clearResumePoint", { sourceUri }); }],
    ["storage", async () => {
      if (!opened) return;
      await pause(1000);   // the window saves its session while it closes
      const { set, remove } = planStorageRestore(storage, await storageNow());
      await app.onDesktop(`for (const key of ${JSON.stringify(remove)}) localStorage.removeItem(key);
        for (const [key, value] of Object.entries(${JSON.stringify(set)})) localStorage.setItem(key, value);
        return true;`);
      assert.deepEqual(await storageNow(), storage);
    }],
    ["volume and mute", async () => {
      if (!sound || !opened) return;
      const now = await system();
      if (now.volume !== sound.volume) await app.rpc("SystemRpc.setSystemControl", { type: "volume", value: sound.volume });
      if (now.isMuted !== sound.isMuted) await app.rpc("SystemRpc.setSystemControl", { type: "mute", value: sound.isMuted });
      await until(async () => systemMatches(sound, await system()), "the sound settings of before");
    }],
    ["station server", async () => { server?.closeAllConnections(); server?.close(); }],
    ["files", async () => { if (folder) await rm(folder, { recursive: true, force: true }); }]
  ]
});
