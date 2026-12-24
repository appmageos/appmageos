import { Logger, readUserDirectories, childEnvironment } from "@appmage/app-sdk/server";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

// docs/usage.md S4: file names are arguments, never shell text.
const execFileAsync = promisify(execFile);

const AUDIO_EXTENSIONS = new Set([".mp3", ".m4a", ".aac", ".flac", ".wav", ".ogg", ".opus", ".webm"]);
const VIDEO_EXTENSIONS = new Set([".mp4", ".mkv", ".webm", ".mov", ".avi", ".ogv"]);
// statfs types of FUSE (rclone, sshfs, cloud drives) and network file systems, as the file index
// treats them (file-index/src/index.rs is_remote_fs): their files can vanish while a mount is away.
const REMOTE_FS_TYPES = new Set([0x65735546, 0x6969, 0x517b, 0xff534d42, 0xfe534d42, 0x01021997, 0x0187]);
// Where removable drives and cloud drives are mounted: never pruned, mounted or not.
const MOUNT_ROOTS = ["/run/", "/media/", "/mnt/"];
const PRUNE_INTERVAL_MS = 30000;
// A Studio project (~/Videos/<name>.amstudio) is a package: its renders cache and media store are
// working files with hash names, not videos to list (2026-12-10 default, s04b: the Video Library
// filled with ov-*.mkv and sha256-* files). The scan does not enter one; scan and open drop entries
// under one. A render saved outside the package is listed as usual.
const PACKAGE_DIR = /\.amstudio$/iu;
/** Whether a path is inside a package directory (a *.amstudio folder). */
export function inPackage(file) {
  return path.dirname(String(file || "")).split(path.sep).some((part) => PACKAGE_DIR.test(part));
}

export class MediaLibraryService {
  constructor(appServer, db) {
    this.appServer = appServer;
    this.db = db;
    this.isScanning = false;
    this.log = appServer?.log || Logger.getLogger("MediaLibraryService");
    this.pruneIntervalMs = PRUNE_INTERVAL_MS;
    this._pruning = null;
    this._prunedAt = 0;
  }

  /** Whether a path is on a FUSE (cloud drive, rclone, sshfs) or network file system. */
  async isRemoteFs(p) {
    const st = await fs.statfs(p).catch(() => null);
    return st ? REMOTE_FS_TYPES.has(Number(st.type)) : true; // unknown: treat as remote, keep its entries
  }

  /**
   * Drops library entries whose local file is gone (2026-12-10: a deleted Studio render stayed in
   * Media after a rescan). Only entries inside a library folder that is there now, on a local file
   * system, and not under a removable or cloud drive mount: a source that is offline or remote keeps
   * its entries, since its files come back when it does. Returns the number dropped.
   */
  async pruneMissing() {
    const folders = [];
    for (const row of (await this.db.all("SELECT path FROM media_folders")) || []) {
      const real = await fs.realpath(row.path).catch(() => null);
      const stat = real ? await fs.stat(real).catch(() => null) : null;
      if (!stat?.isDirectory() || MOUNT_ROOTS.some((r) => `${real}/`.startsWith(r)) || await this.isRemoteFs(real)) continue;
      folders.push(path.resolve(row.path));
    }
    let dropped = 0;
    for (const item of (await this.db.all("SELECT id, resource_path FROM media_items")) || []) {
      if (!inPackage(item.resource_path)) continue;
      await this.db.run("DELETE FROM media_items WHERE id = ?", [item.id]);
      dropped += 1;
    }
    if (!folders.length) return dropped;
    const inFolder = (p) => folders.find((f) => p.startsWith(`${f}${path.sep}`));
    for (const item of (await this.db.all("SELECT id, resource_path FROM media_items")) || []) {
      const file = String(item.resource_path || "");
      if (!path.isAbsolute(file)) continue;
      const root = inFolder(path.resolve(file));
      if (!root) continue;
      const err = await fs.stat(file).then(() => null, (e) => e);
      if (!err || !["ENOENT", "ENOTDIR"].includes(err.code)) continue;
      // The nearest folder still there must be local too: a cloud mount inside a library folder keeps its entries.
      let dir = path.dirname(file);
      while (dir.length > root.length && !(await fs.stat(dir).catch(() => null))) dir = path.dirname(dir);
      const real = await fs.realpath(dir).catch(() => null);
      if (!real || MOUNT_ROOTS.some((r) => `${real}/`.startsWith(r)) || await this.isRemoteFs(real)) continue;
      await this.db.run("DELETE FROM media_items WHERE id = ?", [item.id]);
      dropped += 1;
    }
    if (dropped) this.log.info?.(`[MediaLibraryService] dropped ${dropped} entries whose files are gone or inside a project package`);
    return dropped;
  }

  /** pruneMissing when the library is opened: at most once per interval, one run at a time; never fails a read. */
  async _pruneOnOpen() {
    if (this._pruning) return this._pruning;
    if (Date.now() - this._prunedAt < this.pruneIntervalMs) return 0;
    this._pruning = this.pruneMissing()
      .catch((err) => { this.log.warn?.(`[MediaLibraryService] prune failed: ${err.message}`); return 0; })
      .finally(() => { this._prunedAt = Date.now(); this._pruning = null; });
    return this._pruning;
  }

  /** The person's Music and Videos folders from the shared resolver (user-home-persistence.md U2/U6), XDG-aware. */
  async resolveDefaultFolders() {
    const dirs = await readUserDirectories(process.env.HOME || os.homedir());
    return [
      { path: dirs.music, kind: "music" },
      { path: dirs.videos, kind: "video" }
    ];
  }

  async ensureDefaultFolders() {
    const defaultFolders = await this.resolveDefaultFolders();
    for (const f of defaultFolders) {
      try {
        const stat = await fs.stat(f.path).catch(() => null);
        if (stat && stat.isDirectory()) {
          await this.db.run(`
            INSERT OR IGNORE INTO media_folders (path, kind, last_scanned_at, item_count)
            VALUES (?, ?, NULL, 0)
          `, [f.path, f.kind]);
        }
      } catch {}
    }
  }

  async scanLibrary() {
    if (this.isScanning) return { scanning: true, message: "Scan already in progress" };
    this.isScanning = true;

    try {
      await this.ensureDefaultFolders();
      const folderRows = await this.db.all("SELECT * FROM media_folders") || [];

      let totalIndexed = 0;
      const now = new Date().toISOString();

      for (const folder of folderRows) {
        const stat = await fs.stat(folder.path).catch(() => null);
        if (!stat || !stat.isDirectory()) continue;

        const count = await this._scanDirectoryRecursive(folder.path, folder.kind, now);
        totalIndexed += count;

        await this.db.run(
          "UPDATE media_folders SET last_scanned_at = ?, item_count = ? WHERE path = ?",
          [now, count, folder.path]
        );
      }

      const removed = await this.pruneMissing();
      this._prunedAt = Date.now();
      return { success: true, totalIndexed, removed };
    } catch (err) {
      this.log.error?.(`[MediaLibraryService] Scan failed: ${err.message}`);
      throw err;
    } finally {
      this.isScanning = false;
    }
  }

  async _scanDirectoryRecursive(dirPath, expectedKind, timestamp) {
    let count = 0;
    try {
      const entries = await fs.readdir(dirPath, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        const fullPath = path.join(dirPath, entry.name);

        if (entry.isDirectory()) {
          if (PACKAGE_DIR.test(entry.name)) continue;
          count += await this._scanDirectoryRecursive(fullPath, expectedKind, timestamp);
        } else if (entry.isFile()) {
          const ext = path.extname(entry.name).toLowerCase();
          const isAudio = AUDIO_EXTENSIONS.has(ext);
          const isVideo = VIDEO_EXTENSIONS.has(ext);

          if (isAudio || isVideo) {
            const kind = isAudio ? "audio" : "video";
            await this._indexFile(fullPath, kind, timestamp);
            count++;
          }
        }
      }
    } catch (err) {
      this.log.warn?.(`[MediaLibraryService] Failed to read ${dirPath}: ${err.message}`);
    }
    return count;
  }

  async _indexFile(filePath, kind, timestamp) {
    try {
      const stat = await fs.stat(filePath);
      const mtime = Math.floor(stat.mtimeMs);

      // Check if file is already indexed with same mtime and has artwork
      const existing = await this.db.get("SELECT id, mtime, artwork_uri FROM media_items WHERE resource_path = ?", [filePath]);
      if (existing && existing.mtime === mtime && (kind !== "video" || existing.artwork_uri)) {
        await this.db.run("UPDATE media_items SET last_seen_at = ? WHERE id = ?", [timestamp, existing.id]);
        return;
      }

      // Parse metadata
      const meta = await this._extractMetadata(filePath, kind);
      const id = existing ? existing.id : `media_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

      await this.db.run(`
        INSERT INTO media_items (
          id, resource_path, kind, title, artist, album, album_artist, genre,
          duration, track_number, disc_number, year, file_size, mtime, artwork_uri,
          added_at, updated_at, last_seen_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(resource_path) DO UPDATE SET
          title = excluded.title,
          artist = excluded.artist,
          album = excluded.album,
          album_artist = excluded.album_artist,
          genre = excluded.genre,
          duration = excluded.duration,
          track_number = excluded.track_number,
          disc_number = excluded.disc_number,
          year = excluded.year,
          file_size = excluded.file_size,
          mtime = excluded.mtime,
          artwork_uri = excluded.artwork_uri,
          updated_at = excluded.updated_at,
          last_seen_at = excluded.last_seen_at
      `, [
        id,
        filePath,
        kind,
        meta.title || path.basename(filePath, path.extname(filePath)),
        meta.artist || "Unknown Artist",
        meta.album || "Unknown Album",
        meta.albumArtist || meta.artist || "Unknown Artist",
        meta.genre || "General",
        meta.duration || 0,
        meta.trackNumber || null,
        meta.discNumber || null,
        meta.year || null,
        stat.size,
        mtime,
        meta.artworkUri || null,
        timestamp,
        timestamp,
        timestamp
      ]);
    } catch (err) {
      this.log.warn?.(`[MediaLibraryService] Failed to index ${filePath}: ${err.message}`);
    }
  }

  async _extractMetadata(filePath, kind) {
    const filename = path.basename(filePath, path.extname(filePath));
    const meta = {
      title: filename,
      artist: "Unknown Artist",
      album: "Unknown Album",
      albumArtist: "",
      genre: "General",
      duration: 0,
      trackNumber: null,
      discNumber: null,
      year: null,
      artworkUri: null
    };

    // Try ffprobe non-blocking if available
    try {
      const { stdout } = await execFileAsync(
        "ffprobe", ["-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", `file:${filePath}`],
        { env: childEnvironment(), timeout: 3000, maxBuffer: 4 * 1024 * 1024 }
      );
      const data = JSON.parse(stdout);
      // Ogg/Opus keep their tags on the audio stream, not the container.
      const streamTags = (data.streams || []).find(stream => stream?.codec_type === "audio" && stream.tags)?.tags || {};
      const tags = { ...streamTags, ...(data.format?.tags || {}) };

      meta.duration = parseFloat(data.format?.duration || 0);

      const titleTag = tags.title || tags.TITLE || tags.Title;
      const artistTag = tags.artist || tags.ARTIST || tags.Artist || tags.composer;
      const albumTag = tags.album || tags.ALBUM || tags.Album;
      const albumArtistTag = tags.album_artist || tags.ALBUM_ARTIST || tags["album artist"] || tags.ALBUMARTIST;
      const genreTag = tags.genre || tags.GENRE || tags.Genre;
      const trackTag = tags.track || tags.TRACK || tags.tracknumber;
      const dateTag = tags.date || tags.DATE || tags.year || tags.creation_time;

      if (titleTag) meta.title = String(titleTag).trim();
      if (artistTag) meta.artist = String(artistTag).trim();
      if (albumTag) meta.album = String(albumTag).trim();
      if (albumArtistTag) meta.albumArtist = String(albumArtistTag).trim();
      if (genreTag) meta.genre = String(genreTag).trim();
      if (trackTag) meta.trackNumber = parseInt(String(trackTag).split("/")[0], 10) || null;
      if (dateTag) meta.year = parseInt(String(dateTag).slice(0, 4), 10) || null;
    } catch {
      // Fallback: heuristic parsing from "Artist - Title" or "01 - Artist - Title" filename
      if (filename.includes(" - ")) {
        const parts = filename.split(" - ").map(p => p.trim());
        if (parts.length === 2) {
          meta.artist = parts[0];
          meta.title = parts[1];
        } else if (parts.length >= 3) {
          const firstNum = parseInt(parts[0], 10);
          if (!isNaN(firstNum)) {
            meta.trackNumber = firstNum;
            meta.artist = parts[1];
            meta.title = parts.slice(2).join(" - ");
          } else {
            meta.artist = parts[0];
            meta.album = parts[1];
            meta.title = parts.slice(2).join(" - ");
          }
        }
      }
    }

    if (kind === "video") {
      try {
        const homeDir = process.env.HOME || os.homedir();
        // The cache tier (XDG_CACHE_HOME from the user-dirs resolver), not the home.
        const thumbDir = path.join(process.env.XDG_CACHE_HOME || path.join(homeDir, ".cache"), "appmage", "thumbnails", "media");
        await fs.mkdir(thumbDir, { recursive: true });
        const hash = crypto.createHash("sha256").update(filePath).digest("hex").slice(0, 16);
        const thumbPath = path.join(thumbDir, `thumb_${hash}.jpg`);
        const exists = await fs.stat(thumbPath).catch(() => null);
        if (!exists) {
          const seekPos = Math.min(2, Math.max(0.5, (meta.duration || 10) * 0.1));
          await execFileAsync(
            "ffmpeg", ["-y", "-ss", String(seekPos), "-i", `file:${filePath}`, "-frames:v", "1", "-update", "1", "-q:v", "3", "-s", "480x270", thumbPath],
            { env: childEnvironment(), timeout: 6000 }
          ).catch((err) => {
            this.log.warn?.(`[MediaLibraryService] ffmpeg thumbnail failed: ${err.message}`);
          });
        }
        if (await fs.stat(thumbPath).catch(() => null)) {
          meta.artworkUri = `/api/files/stream?path=${encodeURIComponent(thumbPath)}`;
        }
      } catch (err) {
        // Ignore thumbnail failure
      }
    } else if (kind === "audio") {
      try {
        const dir = path.dirname(filePath);
        for (const cover of ["cover.jpg", "cover.png", "folder.jpg", "album.jpg", "artwork.jpg"]) {
          const cand = path.join(dir, cover);
          if (await fs.stat(cand).catch(() => null)) {
            meta.artworkUri = `/api/files/stream?path=${encodeURIComponent(cand)}`;
            break;
          }
        }
      } catch {}
    }

    return meta;
  }

  async getSongs({ artist, album, genre, search, limit = 100, offset = 0, sort = "title" } = {}) {
    if (!offset) await this._pruneOnOpen();
    let sql = "SELECT * FROM media_items WHERE kind = 'audio'";
    const params = [];

    if (artist) {
      sql += " AND (artist = ? OR album_artist = ?)";
      params.push(artist, artist);
    }
    if (album) {
      sql += " AND album = ?";
      params.push(album);
    }
    if (genre) {
      sql += " AND genre = ?";
      params.push(genre);
    }
    if (search) {
      sql += " AND (title LIKE ? OR artist LIKE ? OR album LIKE ?)";
      const pattern = `%${search}%`;
      params.push(pattern, pattern, pattern);
    }

    let sortCol = "title COLLATE NOCASE ASC";
    if (sort === "artist") sortCol = "artist COLLATE NOCASE ASC, album COLLATE NOCASE ASC, track_number ASC";
    else if (sort === "album") sortCol = "album COLLATE NOCASE ASC, track_number ASC";
    else if (sort === "recent") sortCol = "added_at DESC";
    else if (sort === "duration") sortCol = "duration DESC";

    sql += ` ORDER BY ${sortCol} LIMIT ? OFFSET ?`;
    params.push(limit, offset);

    return (await this.db.all(sql, params)) || [];
  }

  async getAlbums({ search, limit = 50, offset = 0 } = {}) {
    let sql = `
      SELECT album, album_artist as artist, COUNT(*) as track_count, SUM(duration) as total_duration,
             MAX(artwork_uri) as artwork_uri, MAX(year) as year, MIN(added_at) as added_at
      FROM media_items
      WHERE kind = 'audio'
    `;
    const params = [];
    if (search) {
      sql += " AND (album LIKE ? OR artist LIKE ?)";
      params.push(`%${search}%`, `%${search}%`);
    }
    sql += " GROUP BY album, album_artist ORDER BY album COLLATE NOCASE ASC LIMIT ? OFFSET ?";
    params.push(limit, offset);
    return (await this.db.all(sql, params)) || [];
  }

  async getArtists({ search, limit = 50, offset = 0 } = {}) {
    let sql = `
      SELECT COALESCE(NULLIF(album_artist, ''), artist) as name, COUNT(DISTINCT album) as album_count,
             COUNT(*) as track_count, SUM(duration) as total_duration
      FROM media_items
      WHERE kind = 'audio'
    `;
    const params = [];
    if (search) {
      sql += " AND (artist LIKE ? OR album_artist LIKE ?)";
      params.push(`%${search}%`, `%${search}%`);
    }
    sql += " GROUP BY name ORDER BY name COLLATE NOCASE ASC LIMIT ? OFFSET ?";
    params.push(limit, offset);
    return (await this.db.all(sql, params)) || [];
  }

  async getGenres() {
    const sql = `
      SELECT genre as name, COUNT(*) as track_count, SUM(duration) as total_duration
      FROM media_items
      WHERE kind = 'audio' AND genre IS NOT NULL AND genre != ''
      GROUP BY genre
      ORDER BY track_count DESC
    `;
    return (await this.db.all(sql)) || [];
  }

  async getVideos({ search, limit = 50, offset = 0 } = {}) {
    if (!offset) await this._pruneOnOpen();
    let sql = "SELECT * FROM media_items WHERE kind = 'video'";
    const params = [];
    if (search) {
      sql += " AND title LIKE ?";
      params.push(`%${search}%`);
    }
    sql += " ORDER BY added_at DESC LIMIT ? OFFSET ?";
    params.push(limit, offset);
    return (await this.db.all(sql, params)) || [];
  }

  async addLibraryFolder(folderPath, kind = "all") {
    const stat = await fs.stat(folderPath).catch(() => null);
    if (!stat || !stat.isDirectory()) throw new Error(`Folder not found: ${folderPath}`);

    await this.db.run(`
      INSERT INTO media_folders (path, kind, last_scanned_at, item_count)
      VALUES (?, ?, NULL, 0)
      ON CONFLICT(path) DO UPDATE SET kind = excluded.kind
    `, [folderPath, kind]);
    return true;
  }

  async getLibraryFolders() {
    return (await this.db.all("SELECT * FROM media_folders ORDER BY path ASC")) || [];
  }
}
