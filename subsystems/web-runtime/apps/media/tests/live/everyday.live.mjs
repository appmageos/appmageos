// Media, every job as a person does it, with three quiet songs and one film that this run makes and takes away again.
// Playlists, stations and library folders it adds are its own. No station is played, and nothing of the person's.
// Run: just test-apps-live --instance <n> --app org.appmage.Media
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chown, lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { LiveApp } from "./live-app.mjs";

const exec = promisify(execFile);
const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Media", name: "Media" });
const word = `Live${Date.now().toString(36)}`;
const { home } = await app.rpc("FileManagerRpc.getUserDirectories"), owner = await lstat(home);
const folder = await mkdtemp(path.join(home, "appmage-live-media-"));
await chown(folder, owner.uid, owner.gid);
app.cleanup(() => rm(folder, { recursive: true, force: true }));
const at = (name) => path.join(folder, name), own = (file) => chown(file, owner.uid, owner.gid);
const make = async (name, ...args) => { await exec("ffmpeg", ["-v", "error", "-y", ...args, at(name)]); await own(at(name)); };
const song = (name, title, artist, album, hz) => make(name, "-f", "lavfi", "-i", `sine=f=${hz}:d=90`, "-af", "volume=0.01", "-metadata", `title=${title}`, "-metadata", `artist=${artist}`,
  "-metadata", `album=${album}`, "-metadata", `genre=${word}genre`, "-codec:a", "libvorbis");
const ONE = `${word} One`, TWO = `${word} Two`, THREE = `${word} Three`, ANNA = `${word} Anna`, FIRST = `${word} First`, FILM = `${word}film`;
await song("one.ogg", ONE, ANNA, FIRST, 300);
await song("two.ogg", TWO, ANNA, FIRST, 400);
await song("three.ogg", THREE, `${word} Bert`, `${word} Second`, 500);
await make(`${FILM}.webm`, "-f", "lavfi", "-i", "testsrc=s=640x360:d=60:r=15", "-f", "lavfi", "-i", "sine=f=200:d=60", "-af", "volume=0.01", "-c:v", "libvpx", "-c:a", "libvorbis");
await writeFile(at(`${FILM}.en.srt`), "1\n00:00:00,000 --> 00:00:50,000\nHello subtitle\n");
await own(at(`${FILM}.en.srt`));

const click = (selector, words, more) => ({ action: "click", selector, ...(words ? { words } : {}), ...more });
const wait = (selector, more) => ({ action: "wait", selector, ...more });
const ev = async (code) => (await app.person([{ action: "eval", code }]))[0];
const read = async (id, input) => { const now = await app.assistant("app.state.read", input ? { id, input } : { id }); return now.value ?? now; };
const play = () => read("playback.state"), space = () => read("workspace.state"), queue = () => read("queue.state", { limit: 50 });
const titles = async () => (await queue()).items.map((item) => item.title);
const until = (probe, what, ms) => app.until(probe, what, ms);
const is = (probe, key, value, what) => until(async () => (await probe())[key] === value, what ?? `${key} is not ${value}`);
const nav = (tab) => click(`.media-nav-item[data-tab="${tab}"]`);
const sub = (tab) => click(`.media-subtab[data-subtab="${tab}"]`);
const row = (title, inside = "") => `.media-table-row:has([title="${title}"]) ${inside}`.trim();
const listRow = (title) => ev(`return [...document.querySelectorAll(".media-table-row")].findIndex((row) => row.textContent.includes(${JSON.stringify(title)})) + 1;`);
const nth = (n, inside) => `.media-table-row:nth-of-type(${n}) ${inside}`;
const rowMenu = async (title, action) => { await app.person([click(row(title, ".media-btn-row-menu")), click(`.media-menu-item[data-action="${action}"]`)]); };
const menu = async (command) => {
  await app.person([click(".oas-menu-button")]);
  await app.overlay([click(".os-context-menu .menu-item-left", { "workspace.library.folders.open": "Library Folders...", "playback.seek.relative": "Seek Forward 5s", "playback.volume.adjust": "Volume Up", "workspace.file.open": "Open File...", "workspace.url.open": "Open Network Stream..." }[command])]);
};
const keys = (...steps) => app.hands.do(steps).then(() => { app.used.real += 1; });
const plays = (title) => until(async () => (await play()).status === "playing" && (await ev(`return document.querySelector(".media-playback-bar")?.textContent ?? "";`)).includes(title), `${title} does not play`);
// A click on Music while an album is open stays in the album; its arrow leads back to the list.
const songs = async () => { if (await ev('return Boolean(document.querySelector(".media-btn-back"));')) await app.person([click(".media-btn-back")]); await app.person([nav("music"), sub("songs"), wait(row(ONE))]); };
const lists = () => app.rpc("MediaRpc.getPlaylists", {});
const list = async (name) => (await lists()).find((item) => item.name === name);
const inList = async (name) => (await app.rpc("MediaRpc.getPlaylist", { id: (await list(name)).id })).items.map((item) => item.title);
const folders = async () => (await app.rpc("MediaRpc.getLibraryFolders")).map((item) => item.path);
const stations = async () => JSON.stringify((await app.rpc("MediaRpc.getRadioHome", {})).favorites ?? []);
const LIST = `${word} evening`, RENAMED = `${word} morning`;

app.cleanup(async () => { for (const item of await lists()) if (item.name.startsWith(word)) await app.rpc("MediaRpc.deletePlaylist", { id: item.id }); });
const foldersBefore = await folders();
// Also a folder the file window handed over by mistake.
app.cleanup(async () => { for (const item of await folders()) if (!foldersBefore.includes(item)) await app.rpc("MediaRpc.removeLibraryFolder", { path: item }); });

let byCommand = false; // seen while the film ran
try {
  const addFolder = async () => {
    await menu("workspace.library.folders.open");
    await app.person([click(".media-folder-add")]);
    await app.chooseFolder(folder);
    await until(async () => (await folders()).includes(folder), "The folder is not in the library");
    assert.deepEqual((await folders()).filter((item) => !foldersBefore.includes(item)), [folder], "another folder came into the library");
    await app.person([click(".media-modal-close"), click('[data-command="workspace.library.scan"]')]);
    await songs();
    for (const [tab, card] of [["albums", `.media-album-card[data-album="${FIRST}"]`], ["artists", `.media-artist-card[data-artist="${ANNA}"]`], ["genres", `.media-genre-card[data-genre="${word}genre"]`]]) await app.person([sub(tab), wait(card)]);
    for (const tab of ["home", "video", "radio", "playlists", "queue"]) { await app.person([nav(tab)]); await is(space, "view", tab); }
  };
  await app.test("Add a folder to the library, and its songs are there", { job: ["show-library-folders", "add-library-folder", "scan-library", "switch-view", "browse-music"], way: "person" }, async () => { await app.openFromLauncher(); await addFolder(); });
  await app.test("Play a song, pause it and go on", { job: ["play", "pause", "play-pause-button"], way: "person", again: true }, async () => {
    await songs();
    await app.person([click(row(ONE, ".media-btn-row-play"))]);
    await plays(ONE);
    await app.person([click(".media-btn-play-pause")]);
    await is(play, "status", "paused");
    await app.person([click(".media-btn-play-pause")]);
    await is(play, "status", "playing");
    await keys({ key: "Space" });
    await is(play, "status", "paused");
    await keys({ key: "Space" });
    await is(play, "status", "playing");
  });
  await app.test("Go to another place in the song", { job: ["seek", "seek-relative"], way: "person", again: true }, async () => {
    await app.person([click(".media-seek-slider", null, { at: [0.5, 0.5] })]);
    await until(async () => { const { position } = await play(); return position > 35 && position < 60; }, "The middle of the song is not played");
    await app.person([click(".media-btn-play-pause")]);
    await is(play, "status", "paused");
    const { position } = await play();
    await menu("playback.seek.relative");
    await until(async () => Math.abs((await play()).position - position - 5) < 1.5, "It did not go 5 seconds on");
    await app.person([click(".media-btn-play-pause")]);
  });
  const loud = await play();
  app.whileOpen(async () => { if (app.target) { await app.assistant("playback.volume.set", loud.volume); } });
  await app.test("Make it louder and quieter, and mute it", { job: ["set-volume", "volume-step", "mute", "mute-button"], way: "person", again: true }, async () => {
    // First to the quiet end: a click on the knob itself doesn't move it.
    for (const at of [0.08, 0.5]) await app.person([click(".media-volume-slider", null, { at: [at, 0.5] })]);
    await until(async () => Math.abs((await play()).volume - 0.5) < 0.12, "The volume is not about half");
    const { volume } = await play();
    await menu("playback.volume.adjust");
    await until(async () => (await play()).volume > volume + 0.03, "It did not get louder");
    await app.person([click(".media-btn-volume")]);
    await is(play, "muted", true);
    await app.person([click(".media-btn-volume")]);
    await is(play, "muted", false);
  });
  await app.test("Speed, repeat, shuffle and the moving picture", { job: ["set-speed", "set-repeat", "repeat-button", "set-shuffle", "shuffle-button", "set-visualizer"], way: "person", again: true }, async () => {
    const before = await play();
    await app.person([click(".media-btn-rate")]);
    await until(async () => (await play()).playbackRate !== before.playbackRate, "The speed is the same");
    await until(async () => { if ((await play()).playbackRate === 1) return true; await app.person([click(".media-btn-rate")]); return false; }, "The speed does not come back to 1");
    const seen = new Set();
    for (let turn = 0; turn < 3; turn++) { const { repeatMode } = await play(); seen.add(repeatMode); await app.person([click(".media-btn-repeat")]); await until(async () => (await play()).repeatMode !== repeatMode, "Repeat is the same"); }
    assert.deepEqual([...seen].sort(), ["all", "off", "one"].sort());
    assert.equal((await play()).repeatMode, before.repeatMode);
    for (const want of [!before.shuffle, before.shuffle]) { await app.person([click(".media-btn-shuffle")]); await is(play, "shuffle", want); }
    const { visualizerMode } = await space();
    for (let turn = 0; turn < 3; turn++) { const now = (await space()).visualizerMode; await app.person([click(".media-oscilloscope-container")]); await until(async () => (await space()).visualizerMode !== now, "The moving picture is the same"); }
    assert.equal((await space()).visualizerMode, visualizerMode);
  });
  await app.test("Play all of an album, next and back", { job: ["open-album", "play-all", "next-title", "previous-title", "close-detail"], way: "person", again: true }, async () => {
    await app.person([nav("music"), sub("albums"), click(`.media-album-card[data-album="${FIRST}"]`, null, { at: [0.5, 0.95] }), click(".media-btn-play-all")]);
    await until(async () => (await titles()).join() === [ONE, TWO].join(), "The album is not in the queue");
    await plays(ONE);
    await app.person([click(".media-btn-next")]);
    await plays(TWO);
    await app.person([click(".media-btn-prev")]);
    await plays(ONE);
    await app.person([click(".media-btn-back"), wait(`.media-album-card[data-album="${FIRST}"]`)]);
  });
  await app.test("Mix all of an artist", { job: ["open-artist", "shuffle-all"], way: "person", again: true }, async () => {
    await app.person([sub("artists"), click(`.media-artist-card[data-artist="${ANNA}"]`, null, { at: [0.5, 0.95] }), click(".media-btn-shuffle-all")]);
    await until(async () => (await titles()).sort().join() === [ONE, TWO].join(), "The artist's songs are not in the queue");
    await until(async () => (await play()).shuffle && (await play()).status === "playing", "It is not mixed");
    await app.person([click(".media-btn-back"), click(".media-btn-shuffle")]);
    await is(play, "shuffle", false);
  });
  await app.test("Put songs into the queue, change their order, take one out, play one, empty it", { job: ["add-to-queue", "play-next", "move-in-queue", "remove-from-queue", "play-from-queue", "clear-queue"], way: "person", again: true }, async () => {
    await app.person([nav("queue"), click(".media-btn-clear-queue")]);
    await until(async () => (await queue()).total === 0, "The queue is not empty");
    await songs();
    await app.person([click(row(ONE, ".media-btn-row-play"))]);
    await plays(ONE);
    await app.person([nav("queue")]);
    const whole = await titles();
    assert.ok(whole.includes(ONE));
    await songs();
    await rowMenu(THREE, "play-next");
    await until(async () => { const now = await queue(); return now.items[now.currentIndex + 1]?.title === THREE; }, "It is not the next one");
    await rowMenu(TWO, "add-queue");
    await until(async () => (await titles()).at(-1) === TWO, "It is not the last one");
    await app.person([nav("queue")]);
    const last = (await queue()).total;
    await app.person([click(nth(last, '.media-btn-queue-move[title="Move up"]'))]);
    await until(async () => (await titles())[last - 2] === TWO, "It did not move up");
    await app.person([click(nth(last - 1, ".media-btn-queue-remove"))]);
    await until(async () => (await queue()).total === last - 1, "It is still in the queue");
    const third = (await titles()).indexOf(THREE) + 1;
    await app.person([{ action: "hover", selector: nth(third, ".media-row-num"), optional: true }, click(nth(third, ".media-row-title"))]);
    await plays(THREE);
    await app.person([click(".media-btn-clear-queue")]);
    await until(async () => (await queue()).total === 0, "The queue is not empty");
  });
  await app.test("Stop it", { job: "stop", way: "person", again: true }, async () => {
    await songs();
    await app.person([click(row(ONE, ".media-btn-row-play"))]);
    await plays(ONE);
    await app.person([nav("queue"), click(".media-btn-clear-queue")]);
    await until(async () => ["idle", "stopped", "paused"].includes((await play()).status), "It still plays");
  });
  await app.test("Search", { job: "search", way: "person", again: true }, async () => {
    await songs();
    await app.person([click(".oas-tb-search-input")]);
    await keys({ text: TWO });
    await until(async () => (await listRow(TWO)) > 0 && (await listRow(ONE)) === 0, "Only the song looked for should be shown");
    await keys({ key: "Control+a" }, { key: "Backspace" });
    await until(async () => (await listRow(ONE)) > 0, "All songs do not come back");
  });
  await app.test("What a song is, and where its file is", { job: ["show-media-info", "close-dialog", "show-in-files"], way: "person", again: true }, async () => {
    await rowMenu(ONE, "info");
    await app.person([wait(".media-info-table")]);
    const text = await ev('return document.querySelector(".media-info-table").textContent;');
    for (const part of [ONE, ANNA, FIRST, "1:30", at("one.ogg")]) assert.ok(text.includes(part), `${part} is not named`);
    await app.person([click(".media-modal-ok"), wait(".media-info-table", { state: "absent" })]);
    const files = async () => (await app.rpc("DesktopWindowRpc.listWindows")).filter((item) => item.appId === "org.appmage.Files");
    const before = new Set((await files()).map((item) => item.id));
    await rowMenu(ONE, "reveal");
    const [opened] = await until(async () => { const now = (await files()).filter((item) => !before.has(item.id)); return now.length ? now : null; }, "Files did not open");
    await app.rpc("DesktopWindowRpc.performAction", { id: opened.id, action: "close" });
    await until(async () => (await files()).length === before.size, "Files did not close");
  });
  await app.test("Make a playlist, fill it, order it, rename it, save it as a file and delete it", { job: ["enter-playlist", "create-playlist", "add-to-playlist", "open-playlist", "move-in-playlist", "remove-from-playlist", "rename-playlist", "export-playlist", "delete-playlist"], way: "person", again: true }, async () => {
    await app.person([nav("playlists"), click(".media-btn-create-pl"), click(".media-input-pl-name")]);
    await keys({ text: LIST });
    await app.person([click(".media-modal-save")]);
    await until(() => list(LIST), "The playlist was not made");
    await songs();
    for (const title of [ONE, TWO, THREE]) {
      await rowMenu(title, "add-playlist");
      await app.person([click(`.media-playlist-select-item[data-name="${LIST}"]`)]);
      await until(async () => (await inList(LIST)).includes(title), `${title} is not in the playlist`);
      await app.person([click(".media-modal-close")]);
    }
    await app.person([nav("playlists"), click(`.media-playlist-card[data-name="${LIST}"]`, null, { at: [0.5, 0.95] }), click(nth(3, '.media-btn-pl-move[title="Move up"]'))]);
    await until(async () => (await inList(LIST)).join() === [ONE, THREE, TWO].join(), "The order did not change");
    await app.person([click(nth(1, ".media-btn-remove-pl-item"))]);
    await until(async () => (await inList(LIST)).join() === [THREE, TWO].join(), "The song is still in it");
    await app.person([click(".media-btn-pl-rename")]);
    await app.overlay([click(".oud-input")]);
    await keys({ key: "Control+a" }, { text: RENAMED });
    await app.overlay([click('.oud-actions [data-action="confirm"]')]);
    await until(() => list(RENAMED), "It has the old name");
    await app.person([click(".media-btn-pl-export")]);
    const written = path.join((await app.rpc("FileManagerRpc.getUserDirectories")).downloads, `${RENAMED}.m3u`);
    app.cleanup(() => rm(written, { force: true }));
    await until(async () => (await readFile(written, "utf8").catch(() => "")).includes("three.ogg"), "The file in Downloads does not name its songs");
    await app.person([click(".media-btn-pl-delete")]);
    await app.overlay([click('.oud-actions [data-action="cancel"]')]);
    assert.ok(await list(RENAMED), "it was deleted after Cancel");
    await app.person([click(".media-btn-pl-delete")]);
    await app.overlay([click('.oud-actions [data-action="confirm"]')]);
    await until(async () => !(await list(RENAMED)), "It is still there");
  });
  await app.test("Watch a film with subtitles, in a mini window and on the whole screen", { job: ["choose-subtitles", "fullscreen-video", "mini-window"], way: "person", again: true }, async () => {
    await app.person([nav("video"), click(`.media-video-card:has([title*="${FILM}"]) .media-play-overlay-btn`)]);
    await is(play, "status", "playing");
    await app.person([click(".media-btn-v-subtitles"), click(".media-subtitles-menu [role=menuitemradio]:nth-of-type(2)")]);
    await until(async () => (await ev('return document.querySelector(".media-subtitles-menu [aria-checked=true]")?.dataset.track ?? "";')).length > 0, "No subtitle is chosen");
    await keys({ key: "f" });
    await is(space, "fullscreen", true);
    await keys({ key: "f" });
    await is(space, "fullscreen", false);
    // The engine gives the whole screen to a command only shortly after a key or click in the player.
    await keys({ key: "f" }); await is(space, "fullscreen", true); await app.assistant("workspace.fullscreen.set", false); await is(space, "fullscreen", false); byCommand = true;
    await app.person([click(".media-btn-v-pip")]);
    await until(async () => ev('return Boolean(document.querySelector(".media-mini-window, .oas-root.is-mini, [data-mini-window=true]")) || window.innerWidth < 560;'), "No mini window");
    await app.person([click(".oas-mini-button, .media-btn-v-pip")]);
    await until(async () => ev("return window.innerWidth > 560;"), "The window does not come back");
    await app.person([click(".media-btn-video-close")]);
  });
  await app.test("Open a file and an address", { job: ["choose-file", "enter-address", "open-media"], way: "person", again: true }, async () => {
    await menu("workspace.file.open");
    await app.chooseFile(at("two.ogg"));
    await plays(TWO);
    await menu("workspace.url.open");
    await app.person([click(".media-input-stream-url")]);
    await keys({ text: "https://127.0.0.1:9/nothing.mp3" });
    await app.person([click(".media-modal-play")]);
    await until(async () => (await play()).lastFailure || (await play()).error, "An address that doesn't answer is not named", 40_000);
  });
  await app.test("Stations: look for one, look at a kind, keep one, add an own one", { job: ["browse-radio", "find-stations", "stations-of-a-kind", "add-favorite-station", "remove-favorite-station", "enter-station", "add-own-station"], way: "person", again: true }, async () => {
    await app.person([nav("radio"), sub("categories"), wait(".media-tag-pill", { retries: 20 })]);
    await app.person([click('.media-tag-pill[data-type="tag"]'), wait(".media-btn-cat-back"), wait(".media-radio-card", { retries: 20 }), click(".media-btn-cat-back"), sub("explore"), wait(".media-radio-card .media-btn-fav", { retries: 20 })]);
    const id = await ev('return document.querySelector(".media-radio-card .media-btn-fav").dataset.uuid;'), had = (await stations()).includes(id);
    for (const want of [!had, had]) { await app.person([click(`.media-btn-fav[data-uuid="${id}"]`)]); await until(async () => (await stations()).includes(id) === want, want ? "It is not kept" : "It is still kept"); }
    await app.person([click(".oas-tb-search-input")]);
    await keys({ text: "jazz" });
    await app.person([wait(".media-radio-card", { retries: 20 })]);
    await keys({ key: "Control+a" }, { key: "Backspace" });
    await app.person([click(".media-btn-add-custom-station"), click(".media-input-radio-name")]);
    await keys({ text: `${word} station` });
    await app.person([click(".media-input-radio-url")]);
    await keys({ text: "https://127.0.0.1:9/live.mp3" });
    await app.person([click(".media-modal-save"), sub("favorites"), wait(".media-radio-card .media-card-title", { words: `${word} station` })]);
    const card = `.media-radio-card:has([title="${word} station"]) .media-btn-fav`;
    await app.person([click(card)]);
    await until(async () => !(await stations()).includes(`${word} station`), "The own station is still there");
  });
  await app.test("Hide and show the side bar, read the view again", { job: ["toggle-sidebar", "refresh-view"], way: "person", again: true }, async () => {
    const { sidebarCollapsed } = await space();
    for (const want of [!sidebarCollapsed, sidebarCollapsed]) { await app.person([click('[data-command="workspace.sidebar.toggle"]')]); await is(space, "sidebarCollapsed", want); }
    await songs();
    await app.person([click('[data-command="workspace.library.scan"]'), wait(row(ONE))]);
  });

  await app.test("Closed and opened again, the library, the queue and the controls are there", { job: ["play", "pause", "next-title", "previous-title", "switch-view", "browse-music", "open-album", "play-all", "search", "clear-queue", "play-pause-button", "set-repeat", "repeat-button", "stop"], way: "reopen" }, async () => {
    await app.person([nav("music"), sub("albums"), click(`.media-album-card[data-album="${FIRST}"]`, null, { at: [0.5, 0.95] }), click(".media-btn-play-all")]);
    await plays(ONE);
    const { repeatMode } = await play();
    await app.person([click(".media-btn-repeat")]);
    await until(async () => (await play()).repeatMode !== repeatMode, "Repeat is the same");
    const kept = (await play()).repeatMode;
    await app.close();
    await app.openFromLauncher();
    await until(async () => (await titles()).join() === [ONE, TWO].join(), "The queue is not kept");
    await is(play, "repeatMode", kept);
    await until(async () => { if ((await play()).repeatMode === repeatMode) return true; await app.person([click(".media-btn-repeat")]); return false; }, "Repeat does not change");
    await songs();
    await app.person([click(row(ONE, ".media-btn-row-play"))]);
    await plays(ONE);
    await app.person([click(".media-btn-next")]);
    await until(async () => (await play()).status === "playing" && (await queue()).currentIndex > 0, "The next one does not play");
    await app.person([click(".media-btn-prev")]);
    await plays(ONE);
    await app.person([click(".media-btn-play-pause")]);
    await is(play, "status", "paused");
    await app.person([click(".oas-tb-search-input")]);
    await keys({ text: TWO });
    await until(async () => (await listRow(TWO)) > 0 && (await listRow(ONE)) === 0, "The search does not work");
    await keys({ key: "Control+a" }, { key: "Backspace" });
    await app.person([nav("queue"), click(".media-btn-clear-queue")]);
    await until(async () => (await queue()).total === 0, "The queue is not empty");
  });
  await app.test("What isn't there is refused, and nothing changes", { job: ["add-to-queue", "play-next", "clear-queue", "show-in-files", "find-stations", "add-favorite-station"], way: "failure" }, async () => {
    const all = async () => JSON.stringify([(await queue()).items.map((item) => item.title), await stations(), (await app.windows()).length]), before = await all();
    for (const [command, input] of [["queue.append", [" "]], ["queue.play-next", [" "]], ["queue.clear", { more: 1 }]]) await assert.rejects(app.assistant(command, input), `${command} was done`);
    const none = await app.rpc("MediaRpc.searchRadio", { name: `zz${word}zz` }); assert.equal((none?.stations ?? none ?? []).length, 0, "a station was found for a word that is no name");
    await assert.rejects(app.rpc("MediaRpc.addRadioFavorite", { station: "none" }), "no station became a favourite");
    await assert.rejects(app.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.None", params: { path: "/none" } }), "an app that isn't there was opened");
    assert.equal(await all(), before);
  });
  await app.again();
  await app.test("The Assistant ends the whole screen", { job: "fullscreen-video", way: "assistant" }, async () => { assert.ok(byCommand, "the film did not leave the whole screen by command"); });
  app.notRun("The buttons that turn a thing over", { job: ["play-pause-button", "volume-step", "mute-button", "repeat-button", "shuffle-button", "choose-file"], way: "assistant" }, "Only for keys and buttons: the Assistant has a command that says what it shall be, or takes the file itself");
  const takeOut = async () => {
    await menu("workspace.library.folders.open");
    const index = (await folders()).indexOf(folder);
    await app.person([click(`.media-folder-remove[data-index="${index}"]`)]);
    if ((await folders()).includes(folder)) await app.overlay([click('.oud-actions [data-action="confirm"]', null, { optional: true })]).catch(() => {});
    await until(async () => !(await folders()).includes(folder), "The folder is still in the library");
    await app.person([click(".media-modal-close")]);
  };
  await app.test("Take the folder out of the library", { job: ["show-library-folders", "remove-library-folder"], way: "person" }, takeOut);
  await app.test("Closed and opened again, the folder comes in and goes out once more", { job: ["show-library-folders", "add-library-folder", "scan-library", "remove-library-folder"], way: "reopen" }, async () => {
    await app.close(); await app.openFromLauncher(); await addFolder(); await takeOut();
  });
} finally { await app.finish(); }
