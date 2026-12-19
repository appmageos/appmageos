// 2026-12-10 default, s04b: the Video Library filled with hash-named files from inside Studio projects
// (~/Videos/*.amstudio: renders/cache/ov-*.mkv, media/sha256-*). A project package's insides are its working
// files; the scan does not enter a *.amstudio directory, and scan / prune drop entries already under one.
// A finished render saved next to the project is still listed.
import { describe, it, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { MediaDatabase } from "../src/server/services/media/MediaDatabase.js";
import { MediaLibraryService } from "../src/server/services/media/MediaLibraryService.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const names = (rows) => rows.map((r) => path.basename(r.resource_path)).sort();

describe("Media library leaves Studio project packages alone", () => {
  const tmp = path.join(os.tmpdir(), `media_pkg_${process.pid}_${Date.now()}`);
  const videos = path.join(tmp, "Videos");
  const pkg = path.join(videos, "Studio", "showcase.amstudio");
  let db, library;

  before(async () => {
    for (const d of [path.join(pkg, "renders", "cache"), path.join(pkg, "media"), path.join(videos, "Studio")]) await fs.mkdir(d, { recursive: true });
    for (const f of [path.join(pkg, "renders", "cache", "ov-1a2b3c.mkv"), path.join(pkg, "media", "sha256-deadbeef.mp4"),
      path.join(pkg, "renders", "final.mp4"), path.join(videos, "Studio", "Showcase.mp4"), path.join(videos, "holiday.mp4")]) await fs.writeFile(f, "x");
    db = new MediaDatabase({ baseDir: tmp });
    await db.init();
    library = new MediaLibraryService({ log: quiet }, db);
    library.resolveDefaultFolders = () => [];
    library.pruneIntervalMs = 0;
    library.isRemoteFs = async () => false;
  });

  after(async () => {
    if (db) await db.close();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it("a scan does not list files inside a .amstudio package, and keeps renders saved outside it", async () => {
    await library.addLibraryFolder(videos, "video");
    await library.scanLibrary();
    assert.deepStrictEqual(names(await library.getVideos()), ["Showcase.mp4", "holiday.mp4"]);
  });

  it("entries already indexed from inside a package are dropped by the next scan and on open", async () => {
    // As an older scan left them: indexed from inside the package.
    for (const f of [path.join(pkg, "renders", "cache", "ov-1a2b3c.mkv"), path.join(pkg, "media", "sha256-deadbeef.mp4")]) await library._indexFile(f, "video", new Date().toISOString());
    assert.strictEqual((await db.all("SELECT id FROM media_items")).length, 4);
    assert.strictEqual(await library.pruneMissing(), 2);
    assert.deepStrictEqual(names(await library.getVideos()), ["Showcase.mp4", "holiday.mp4"]);
    // Opening the library drops them too (no scan needed).
    for (const f of [path.join(pkg, "media", "sha256-deadbeef.mp4")]) await library._indexFile(f, "video", new Date().toISOString());
    assert.deepStrictEqual(names(await library.getVideos()), ["Showcase.mp4", "holiday.mp4"]);
  });
});
