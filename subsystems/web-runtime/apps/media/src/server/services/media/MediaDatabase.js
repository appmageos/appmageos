import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { BaseClass, AsyncSqliteDatabase } from "@appmage/app-sdk/server";
import { DEFAULT_PREPOPULATED_STATIONS } from "./RadioDirectoryService.js";

/** What a new account finds among its radio favorites, once. Whoever takes them out never gets them back. */
const FIRST_FAVORITES = new Set(["dance-wave-online", "mangoradio-germany", "radio-paradise-main", "reyfm-original", "somafm-groove-salad", "classic-vinyl-hd"]);

export class MediaDatabase extends BaseClass {
  constructor(options = {}, appServer = null) {
    super(appServer);
    this.baseDir = options.baseDir || this._resolveUserBaseDir();
    this.dbPath = path.join(this.baseDir, "media.db");
    this.asyncDb = null;
  }

  _resolveUserBaseDir() {
    const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
    return path.join(dataHome, "appmage", "media");
  }

  async init() {
    if (this.asyncDb) return;

    await fs.mkdir(this.baseDir, { recursive: true, mode: 0o700 }).catch(() => {});

    this.asyncDb = new AsyncSqliteDatabase(this.dbPath);
    await this.asyncDb.init();
    await this._migrateSchema();
  }

  async exec(sql) {
    return this.asyncDb.exec(sql);
  }

  async all(sql, params = []) {
    return this.asyncDb.all(sql, params);
  }

  async get(sql, params = []) {
    return this.asyncDb.get(sql, params);
  }

  async run(sql, params = []) {
    return this.asyncDb.run(sql, params);
  }

  async batch(operations = []) {
    return this.asyncDb.batch(operations);
  }

  prepare(sql) {
    return {
      all: (params = []) => this.asyncDb.all(sql, params),
      get: (params = []) => this.asyncDb.get(sql, params),
      run: (params = []) => this.asyncDb.run(sql, params)
    };
  }

  async _migrateSchema() {
    const firstStart = !await this.asyncDb.get("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'radio_favorites'");
    await this.asyncDb.exec(`
      CREATE TABLE IF NOT EXISTS media_items (
        id TEXT PRIMARY KEY,
        resource_path TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL, -- 'audio' or 'video'
        title TEXT NOT NULL,
        artist TEXT,
        album TEXT,
        album_artist TEXT,
        genre TEXT,
        duration REAL DEFAULT 0,
        track_number INTEGER,
        disc_number INTEGER,
        year INTEGER,
        file_size INTEGER DEFAULT 0,
        mtime INTEGER DEFAULT 0,
        artwork_uri TEXT,
        added_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_media_items_kind ON media_items(kind);
      CREATE INDEX IF NOT EXISTS idx_media_items_artist ON media_items(artist);
      CREATE INDEX IF NOT EXISTS idx_media_items_album ON media_items(album);
      CREATE INDEX IF NOT EXISTS idx_media_items_genre ON media_items(genre);

      CREATE TABLE IF NOT EXISTS play_history (
        id TEXT PRIMARY KEY,
        media_id TEXT,
        source_uri TEXT NOT NULL,
        source_kind TEXT NOT NULL, -- 'local_audio', 'local_video', 'radio', 'network_audio', 'network_video'
        title TEXT NOT NULL,
        subtitle TEXT,
        played_at TEXT NOT NULL,
        position REAL DEFAULT 0,
        duration REAL DEFAULT 0,
        completed INTEGER DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_play_history_played_at ON play_history(played_at);

      CREATE TABLE IF NOT EXISTS resume_points (
        source_uri TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        kind TEXT NOT NULL,
        position REAL NOT NULL,
        duration REAL NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS radio_favorites (
        station_uuid TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        resolved_url TEXT,
        favicon TEXT,
        country TEXT,
        country_code TEXT,
        language TEXT,
        tags TEXT,
        codec TEXT,
        bitrate INTEGER,
        votes INTEGER DEFAULT 0,
        created_at TEXT NOT NULL,
        last_resolved_at TEXT
      );

      CREATE TABLE IF NOT EXISTS playlists (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        artwork_uri TEXT,
        item_count INTEGER DEFAULT 0,
        duration REAL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS playlist_items (
        id TEXT PRIMARY KEY,
        playlist_id TEXT NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        source_type TEXT NOT NULL, -- 'local', 'url', 'radio'
        source_uri TEXT NOT NULL,
        title TEXT NOT NULL,
        artist TEXT,
        album TEXT,
        duration REAL DEFAULT 0,
        artwork_uri TEXT,
        added_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_playlist_items_playlist ON playlist_items(playlist_id, position);

      CREATE TABLE IF NOT EXISTS media_folders (
        path TEXT PRIMARY KEY,
        kind TEXT NOT NULL, -- 'music', 'video', 'all'
        last_scanned_at TEXT,
        item_count INTEGER DEFAULT 0
      );

      -- Files that only have a media file's name (a program text ends in .ts too), read again when they change.
      CREATE TABLE IF NOT EXISTS media_refused (
        path TEXT PRIMARY KEY,
        mtime INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS radio_cache (
        cache_key TEXT PRIMARY KEY,
        data_json TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
    `);

    // Columns that came later.
    const addColumn = async (table, name, type) => {
      const columns = await this.asyncDb.all(`PRAGMA table_info(${table})`);
      if (!columns.some((column) => column.name === name)) await this.asyncDb.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    };
    await addColumn("media_items", "tags_version", "INTEGER DEFAULT 0"); // how the tags were read; an older one is read again
    await addColumn("media_folders", "removed", "INTEGER DEFAULT 0"); // a person took it out: Music and Videos do not come back by themselves

    if (firstStart) {
      const now = new Date().toISOString();
      for (const s of DEFAULT_PREPOPULATED_STATIONS.filter((station) => FIRST_FAVORITES.has(station.stationuuid))) {
        await this.asyncDb.run(`INSERT OR IGNORE INTO radio_favorites (station_uuid, name, url, resolved_url, favicon, country, country_code, language, tags, codec, bitrate, votes, created_at, last_resolved_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [s.stationuuid, s.name, s.url, s.url, s.favicon, s.country, s.countrycode, s.language, s.tags, s.codec, s.bitrate, s.votes, now, now]);
      }
    }
  }

  async close() {
    if (this.asyncDb) {
      await this.asyncDb.close();
      this.asyncDb = null;
    }
  }
}
