// The library drops entries whose local files are gone, on a scan and when it is opened, but never
// those of a source that is offline (its folder is missing) or on a cloud or network file system
// (2026-12-10 test VM: a deleted Studio render stayed in MediaRpc.getVideos after a rescan).
import { describe, it, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { MediaDatabase } from "../src/server/services/media/MediaDatabase.js";
import { MediaLibraryService } from "../src/server/services/media/MediaLibraryService.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const titles = (rows) => rows.map((r) => path.basename(r.resource_path)).sort();

describe("Media library drops entries for deleted files", () => {
  const tmp = path.join(os.tmpdir(), `media_prune_${process.pid}_${Date.now()}`);
  const videos = path.join(tmp, "Videos");
  const music = path.join(tmp, "Music");
  const offline = path.join(tmp, "Offline");
  const cloud = path.join(tmp, "Cloud");
  let db, library;

  before(async () => {
    for (const d of [videos, path.join(videos, "Trip"), music, offline, cloud]) await fs.mkdir(d, { recursive: true });
    for (const f of [path.join(videos, "keep.mp4"), path.join(videos, "gone.mp4"), path.join(videos, "Trip", "beach.mp4"),
      path.join(music, "song.mp3"), path.join(music, "deleted.mp3"), path.join(offline, "far.mp4"), path.join(cloud, "drive.mp4")]) await fs.writeFile(f, "x");
    db = new MediaDatabase({ baseDir: tmp });
    await db.init();
    library = new MediaLibraryService({ log: quiet }, db);
    library.resolveDefaultFolders = () => [];
    library.pruneIntervalMs = 0;
    // The cloud folder stands for an rclone / network mount: its file system is remote.
    library.isRemoteFs = async (p) => p === cloud || p.startsWith(`${cloud}${path.sep}`);
    for (const [dir, kind] of [[videos, "video"], [music, "music"], [offline, "video"], [cloud, "video"]]) await library.addLibraryFolder(dir, kind);
    await library.scanLibrary();
    assert.deepStrictEqual(titles(await library.getVideos()), ["beach.mp4", "drive.mp4", "far.mp4", "gone.mp4", "keep.mp4"]);
  });

  after(async () => {
    if (db) await db.close();
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  });

  it("a scan drops entries whose files were deleted", async () => {
    await fs.rm(path.join(videos, "gone.mp4"));
    await fs.rm(path.join(videos, "Trip"), { recursive: true });
    await library.scanLibrary();
    const rows = await db.all("SELECT resource_path FROM media_items WHERE kind = 'video'");
    assert.deepStrictEqual(titles(rows), ["drive.mp4", "far.mp4", "keep.mp4"]);
  });

  it("opening the library drops them without a scan", async () => {
    await fs.rm(path.join(music, "deleted.mp3"));
    assert.deepStrictEqual(titles(await library.getSongs()), ["song.mp3"]);
    await fs.rm(path.join(videos, "keep.mp4"));
    assert.deepStrictEqual(titles(await library.getVideos()), ["drive.mp4", "far.mp4"]);
  });

  it("an offline source (its folder is gone) and a cloud source keep their entries", async () => {
    await fs.rm(offline, { recursive: true });
    await fs.rm(path.join(cloud, "drive.mp4"));
    await library.scanLibrary();
    assert.deepStrictEqual(titles(await library.getVideos()), ["drive.mp4", "far.mp4"]);
  });
});
