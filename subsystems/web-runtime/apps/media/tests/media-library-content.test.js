// What the library holds and in which order (docs/usage.md, "Your library", L5 to L10). Real files, made by ffmpeg.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { OPEN_EXTENSIONS, mediaKindOf } from "../src/client/MediaFileTypes.js";
import { MediaPlaybackController } from "../src/client/MediaPlaybackController.js";
import { MediaPlaybackState } from "../src/client/MediaPlaybackState.js";
import { MediaSourceResolver } from "../src/client/MediaSourceResolver.js";
import { MediaWorkspaceController } from "../src/client/MediaWorkspaceController.js";
import { MusicLibraryView } from "../src/client/components/music/MusicLibraryView.js";
import { MediaDatabase } from "../src/server/services/media/MediaDatabase.js";
import { MediaLibraryService } from "../src/server/services/media/MediaLibraryService.js";
import { MediaResourceService } from "../src/server/services/media/MediaResourceService.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {} };

describe("the media library", () => {
  const tmp = path.join(os.tmpdir(), `media_content_${process.pid}_${Date.now()}`);
  const music = path.join(tmp, "Music"), videos = path.join(tmp, "Videos"), disk = path.join(tmp, "Second disk");
  const cache = process.env.XDG_CACHE_HOME;
  let db, library;
  const ffmpeg = (...args) => execFileSync("ffmpeg", ["-y", "-v", "error", ...args], { stdio: "pipe" });
  const song = (file, tags = {}, dir = music) => ffmpeg("-f", "lavfi", "-i", "sine=duration=0.2", ...Object.entries(tags).flatMap(([key, value]) => ["-metadata", `${key}=${value}`]), path.join(dir, file));
  const names = async (query) => (await library.getSongs(query)).map((row) => row.title);

  before(async () => {
    process.env.XDG_CACHE_HOME = path.join(tmp, "cache");
    for (const dir of [music, videos, disk]) await fs.mkdir(dir, { recursive: true });
    const hits = (artist, disc, track, title) => ({ album: "Greatest Hits", artist, album_artist: artist, disc, track, title });
    song("1.mp3", hits("Ana", "1/2", "10/12", "A late one"));
    song("2.mp3", hits("Ana", "1/2", "2/12", "Zebra"));
    song("3.mp3", hits("Ana", "2/2", "1/3", "Bonus"));
    song("4.mp3", { ...hits("Ana", "1/2", "", "No number") });
    song("5.mp3", hits("Ben", "1", "1", "Ben's first"));
    db = new MediaDatabase({ baseDir: tmp });
    await db.init();
    library = new MediaLibraryService({ log: quiet }, db);
    library.resolveDefaultFolders = () => [{ path: music, kind: "music" }, { path: videos, kind: "video" }];
    library.isRemoteFs = async () => false;
    library.pruneIntervalMs = 0;
    await library.scanLibrary();
  });
  after(async () => {
    await db?.close(); await fs.rm(tmp, { recursive: true, force: true });
    if (cache === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = cache;
  });

  it("an album plays by disc and track, and another album of the same name is not in it", { timeout: 60_000 }, async () => {
    const view = Object.create(MusicLibraryView.prototype);
    assert.deepEqual(await names(view._songsOf({ type: "album", name: "Greatest Hits", artist: "Ana" })), ["Zebra", "A late one", "No number", "Bonus"]);
    assert.deepEqual(await names(view._songsOf({ type: "album", name: "Greatest Hits", artist: "Ben" })), ["Ben's first"]);
    let asked; const played = [];
    Object.assign(view, { appClient: { rpc: async (_method, input) => { asked = input; return library.getSongs(input); } }, playback: { playQueue: async (songs) => played.push(...songs) }, _log: quiet });
    await view._playAll(view._songsOf({ type: "album", name: "Greatest Hits", artist: "Ana" }));
    assert.deepEqual([asked.sort, played.length], ["album", 4]);
  });

  it("a new file is found without Rescan, a second look within the minute does nothing", { timeout: 60_000 }, async () => {
    song("new.mp3", { title: "New" });
    const recent = await library.scanLibrary({ ifOlderThanSeconds: 60 });
    assert.deepEqual([recent.recent, recent.added], [true, 0]);
    library._scannedAt -= 61_000;
    const [first, second] = await Promise.all([library.scanLibrary({ ifOlderThanSeconds: 60 }), library.scanLibrary()]);
    assert.deepEqual([first.added, first.updated, first.removed], [1, 0, 0]);
    assert.equal(second, first, "one scan at a time, both get its answer");
    let shown = 0;
    const workspace = new MediaWorkspaceController({ appClient: { rpc: async () => ({ added: 1 }) } });
    workspace.refreshView = async () => { shown += 1; };
    await workspace.scanLibrary({ ifOlderThanSeconds: 60 });
    workspace.appClient.rpc = async () => ({ added: 0, updated: 0, removed: 0 });
    await workspace.scanLibrary({ ifOlderThanSeconds: 60 });
    assert.equal(shown, 1, "the view is drawn again only when something changed");
  });

  it("a cloud folder is read by Rescan, not by itself again", { timeout: 60_000 }, async () => {
    library.isRemoteFs = async () => true;
    song("far.mp3", { title: "Far" });
    try {
      library._scannedAt -= 61_000;
      assert.equal((await library.scanLibrary({ ifOlderThanSeconds: 60 })).added, 0);
      assert.equal((await library.scanLibrary()).added, 1);
    } finally { library.isRemoteFs = async () => false; }
  });

  it("a folder can be added and taken out; Music stays out once removed, and no file is touched", { timeout: 60_000 }, async () => {
    song("disk.mp3", { title: "On the disk" }, disk);
    await library.addLibraryFolder(disk);
    await library.scanLibrary();
    assert.ok((await names()).includes("On the disk"));
    assert.equal((await library.removeLibraryFolder(disk)).removed, 1);
    await library.removeLibraryFolder(music);
    await library.scanLibrary();
    assert.deepEqual([await names(), (await library.getLibraryFolders()).map((folder) => folder.path)], [[], [videos]]);
    assert.ok(await fs.stat(path.join(disk, "disk.mp3")));
    await assert.rejects(library.removeLibraryFolder(disk), { code: "NOT_FOUND" });
    await library.addLibraryFolder(music);
    await library.scanLibrary();
    assert.ok((await names()).includes("Zebra"));
  });

  it("a song's own picture is its cover, one file for the same picture, and it comes back when the cache was emptied", { timeout: 60_000 }, async () => {
    const picture = path.join(tmp, "p.png");
    ffmpeg("-f", "lavfi", "-i", "color=red:s=900x900", "-frames:v", "1", picture);
    for (const name of ["c1", "c2"]) ffmpeg("-f", "lavfi", "-i", "sine=duration=0.2", "-i", picture, "-map", "0", "-map", "1", "-c:v", "png", "-disposition:v", "attached_pic", "-metadata", `title=${name}`, path.join(music, `${name}.mp3`));
    await library.scanLibrary();
    const covers = async () => (await library.getSongs({ search: "c" })).filter((row) => /^c\d$/u.test(row.title)).map((row) => row.artwork_uri);
    const [first, second] = await covers();
    assert.match(String(first), /covers%2Fcover_/u);
    assert.equal(first, second);
    const file = decodeURIComponent(first.split("path=")[1]);
    await fs.rm(file);
    await library.scanLibrary();
    assert.ok(await fs.stat(file));
    assert.equal((await fs.readdir(path.dirname(file))).length, 1, "nothing half-made is left");
  });

  it("the usual files are found, and sound in a video file is a song", { timeout: 60_000 }, async () => {
    for (const name of ["a.wma", "b.aiff"]) song(name, { title: name });
    for (const name of ["a.m4v", "b.mpg", "c.wmv", "d.flv"]) ffmpeg("-f", "lavfi", "-i", "color=red:s=64x64:d=1:r=25", path.join(videos, name));
    ffmpeg("-f", "lavfi", "-i", "color=red:s=64x64:d=1:r=25", "-f", "mpegts", path.join(videos, "e.ts"));
    await fs.writeFile(path.join(videos, "program.ts"), "export const a = 1;\n");
    ffmpeg("-f", "lavfi", "-i", "sine=duration=0.2", "-c:a", "libopus", path.join(videos, "sound.webm"));
    ffmpeg("-f", "lavfi", "-i", "color=red:s=64x64:d=1:r=25", "-c:v", "libvpx", path.join(videos, "picture.webm"));
    await library.scanLibrary();
    const files = (rows) => rows.map((row) => path.basename(row.resource_path)).sort();
    assert.deepEqual(files(await library.getVideos()), ["a.m4v", "b.mpg", "c.wmv", "d.flv", "e.ts", "picture.webm"]);
    const songs = files(await library.getSongs());
    for (const name of ["a.wma", "b.aiff", "sound.webm"]) assert.ok(songs.includes(name), name);
    for (const name of [".m4a", ".aac", ".wma", ".m4v", ".ts"]) assert.ok(OPEN_EXTENSIONS.includes(name), name);
    assert.deepEqual([mediaKindOf("/a/B.MP3"), mediaKindOf("x.MKV"), mediaKindOf("l.m3u"), mediaKindOf("constructor"), mediaKindOf("a.constructor")], ["audio", "video", "playlist", null, null]);
  });

  it("a song opened from Files shows its own title and artist", { timeout: 60_000 }, async () => {
    song("track07.mp3", { title: "Real title", artist: "Real artist", album: "Real album" }, disk);
    const resources = new MediaResourceService({}, library);
    const resolver = new MediaSourceResolver({ rpc: async (_method, { uri }) => resources.resolveResource(uri) });
    for (const file of [path.join(disk, "track07.mp3"), path.join(music, "2.mp3")]) {
      const track = await resolver.resolve(file);
      assert.deepEqual([track.title, track.artist], file.endsWith("2.mp3") ? ["Zebra", "Ana"] : ["Real title", "Real artist"]);
      assert.ok(track.duration > 0);
    }
  });

  it("a program text and a video without a picture are read once, not at every scan", { timeout: 60_000 }, async () => {
    const bin = path.join(tmp, "bin"), log = path.join(tmp, "calls"), searched = process.env.PATH;
    await fs.mkdir(bin);
    for (const tool of ["ffprobe", "ffmpeg"]) {
      const real = execFileSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).trim();
      await fs.writeFile(path.join(bin, tool), `#!/bin/sh\nfor last; do :; done\necho "${tool} $*" >> "${log}"\nexec "${real}" "$@"\n`, { mode: 0o755 });
    }
    const text = path.join(videos, "types.ts"), broken = path.join(videos, "broken.mp4"), short = path.join(videos, "short.mp4");
    ffmpeg("-f", "lavfi", "-i", "color=red:s=64x64:d=0.2:r=25", short);
    await fs.writeFile(text, "export type A = 1;\n");
    await fs.writeFile(broken, "not a film");
    const calls = async () => (await fs.readFile(log, "utf8").catch(() => "")).split("\n").filter((line) => /types\.ts|broken\.mp4|short\.mp4/u.test(line)).map((line) => line.split(" ")[0]).sort();
    process.env.PATH = `${bin}${path.delimiter}${searched}`;
    try {
      await library.scanLibrary();
      assert.deepEqual(await calls(), ["ffmpeg", "ffmpeg", "ffprobe", "ffprobe", "ffprobe"]);
      await library.scanLibrary();
      assert.deepEqual(await calls(), ["ffmpeg", "ffmpeg", "ffprobe", "ffprobe", "ffprobe"], "nothing changed, nothing is read");
      ffmpeg("-f", "lavfi", "-i", "color=red:s=64x64:d=1:r=25", "-f", "mpegts", text);
      await fs.utimes(text, new Date(), new Date(Date.now() + 5000));
      await library.scanLibrary();
      assert.ok((await library.getVideos()).some((row) => row.resource_path === text), "a changed file is looked at again");
    } finally { process.env.PATH = searched; await fs.rm(text, { force: true }); await fs.rm(broken, { force: true }); await fs.rm(short, { force: true }); }
  });

  it("a file on a slow disk plays before its tags are read, and the title follows", { timeout: 60_000 }, async () => {
    const file = path.join(disk, "slow.mp3");
    song("slow.mp3", { title: "Slow title", artist: "Slow artist" }, disk);
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    const read = library._extractMetadata;
    library._extractMetadata = async (...args) => { await held; return read.apply(library, args); };
    try {
      const resources = new MediaResourceService({}, library), asked = [];
      const appClient = { rpc: async (method, input) => {
        asked.push([method, input]);
        return method === "MediaRpc.resolveResource" ? resources.resolveResource(input.uri, input) : null;
      } };
      const track = await Promise.race([new MediaSourceResolver(appClient).resolve(file), new Promise((resolve) => setTimeout(() => resolve(null), 3000))]);
      assert.equal(track?.title, "slow", "the start does not wait for the tags");
      const state = new MediaPlaybackState();
      const playback = Object.assign(Object.create(MediaPlaybackController.prototype), { state, resolver: new MediaSourceResolver(appClient), appClient });
      state.setTrack(track);
      state.position = 7;
      const later = playback._addDetails(track);
      release();
      await later;
      assert.deepEqual([state.currentTrack.title, state.currentTrack.artist, state.position], ["Slow title", "Slow artist", 7]);
    } finally { release(); library._extractMetadata = read; }
  });

  it("files of an older library are read again", { timeout: 60_000 }, async () => {
    await db.run("UPDATE media_items SET disc_number = NULL, tags_version = 0 WHERE title = 'Bonus'");
    await library.scanLibrary();
    assert.equal((await library.getSongs({ search: "Bonus" }))[0].disc_number, 2);
  });
});
