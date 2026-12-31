import fs from "node:fs";
import { access, mkdir } from "node:fs/promises";

async function fileExistsSafe(targetPath) {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}
import path from "path";
import os from "os";
import { AsyncSqliteDatabase } from "../database/AsyncSqliteDatabase.js";

/**
 * ContactsSqliteDatabase
 * Asynchronous SQLite database management for AppMageOS Unified Contacts.
 * Built on top of AsyncSqliteDatabase (worker_threads) for 100% non-blocking
 * event loop execution -- migrated 2026-09-02 from a direct synchronous
 * bun:sqlite wrapper (matching the pattern already proven by
 * ChatSqliteDatabase) after live profiling confirmed a large contactData
 * flush (e.g. a ~1700-contact WhatsApp account) pinned the session-server
 * event loop at ~100% CPU for multiple seconds, freezing every surface
 * (panel, dock, launcher, context menus) simultaneously until it finished.
 */
export class ContactsSqliteDatabase {
  constructor(options = {}) {
    this.baseDir = options.baseDir || this._resolveUserBaseDir();
    this.dbPath = path.join(this.baseDir, "contacts.db");
    this.blobsDir = path.join(this.baseDir, "blobs");
    this.photosDir = path.join(this.blobsDir, "photos");
    this.thumbnailsDir = path.join(this.blobsDir, "thumbnails");
    this.sqlite = null;
  }

  _resolveUserBaseDir() {
    const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
    return path.join(dataHome, "appmage", "contacts");
  }

  async init() {
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      if (this.sqlite) return;

      if (!fs.existsSync(this.baseDir)) {
        fs.mkdirSync(this.baseDir, { recursive: true, mode: 0o700 });
      }
      if (!fs.existsSync(this.photosDir)) {
        fs.mkdirSync(this.photosDir, { recursive: true, mode: 0o700 });
      }
      if (!fs.existsSync(this.thumbnailsDir)) {
        fs.mkdirSync(this.thumbnailsDir, { recursive: true, mode: 0o700 });
      }

      this.sqlite = new AsyncSqliteDatabase(this.dbPath);
      await this.sqlite.init();
      await this.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL;");
      await this._migrateSchema();
      await this._ensureDefaultLocalSource();
    })();
    return this.initPromise;
  }

  async _ensure() {
    if (!this.sqlite) await this.init();
  }

  async exec(sql) {
    await this._ensure();
    return this.sqlite.exec(sql);
  }

  async all(sql, params) {
    await this._ensure();
    return this.sqlite.all(sql, params);
  }

  async get(sql, params) {
    await this._ensure();
    return this.sqlite.get(sql, params);
  }

  async run(sql, params) {
    await this._ensure();
    return this.sqlite.run(sql, params);
  }

  // Runs every operation in one worker-side transaction -- the replacement
  // for the old synchronous db.transaction(fn) callback pattern, which
  // can't translate to a worker/message-passing model (the callback ran
  // arbitrary synchronous statements on the caller's own thread). Callers
  // build an operations array (see ContactsStorage.flushToSqlite()) instead
  // of calling .prepare(sql).run(params) in a loop.
  async batch(operations) {
    await this._ensure();
    return this.sqlite.batch(operations);
  }

  prepare(sql) {
    return {
      all: async (params) => { await this._ensure(); return this.sqlite.all(sql, params); },
      get: async (params) => { await this._ensure(); return this.sqlite.get(sql, params); },
      run: async (params) => { await this._ensure(); return this.sqlite.run(sql, params); }
    };
  }

  async close() {
    if (this.sqlite) {
      await this.sqlite.close();
      this.sqlite = null;
    }
  }

  async _migrateSchema() {
    await this.exec(`
      CREATE TABLE IF NOT EXISTS contact_sources (
        id TEXT PRIMARY KEY,
        account_id TEXT,
        provider_type TEXT NOT NULL,
        provider_source_id TEXT,
        display_name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        paused INTEGER NOT NULL DEFAULT 0,
        capabilities_json TEXT,
        sync_status TEXT NOT NULL DEFAULT 'never',
        stable_sync_cursor TEXT,
        last_sync_at TEXT,
        last_success_at TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS raw_contacts (
        id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL REFERENCES contact_sources(id) ON DELETE CASCADE,
        provider_contact_id TEXT NOT NULL,
        provider_etag TEXT,
        provider_updated_at TEXT,
        sync_generation INTEGER DEFAULT 0,
        payload_hash TEXT,
        deleted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(source_id, provider_contact_id)
      );

      CREATE TABLE IF NOT EXISTS contact_data (
        id TEXT PRIMARY KEY,
        raw_contact_id TEXT NOT NULL REFERENCES raw_contacts(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        label TEXT,
        value_text TEXT NOT NULL,
        value_normalized TEXT,
        value_json TEXT,
        is_primary INTEGER NOT NULL DEFAULT 0,
        ordinal INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_contact_data_normalized ON contact_data(kind, value_normalized);
      CREATE INDEX IF NOT EXISTS idx_contact_data_raw ON contact_data(raw_contact_id);

      CREATE TABLE IF NOT EXISTS contacts (
        id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        sort_name TEXT NOT NULL,
        photo_blob_id TEXT,
        starred INTEGER NOT NULL DEFAULT 0,
        favorite_rank INTEGER DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active',
        last_interaction_at TEXT,
        interaction_count INTEGER DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS contact_members (
        contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
        raw_contact_id TEXT NOT NULL REFERENCES raw_contacts(id) ON DELETE CASCADE,
        link_type TEXT NOT NULL DEFAULT 'automatic',
        confidence REAL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(contact_id, raw_contact_id)
      );
      -- Without these, removing one row reads the whole other table: a save of n contacts takes n * n steps.
      CREATE INDEX IF NOT EXISTS idx_contact_members_raw ON contact_members(raw_contact_id);

      CREATE TABLE IF NOT EXISTS aggregation_rules (
        raw_contact_a TEXT NOT NULL,
        raw_contact_b TEXT NOT NULL,
        rule TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(raw_contact_a, raw_contact_b)
      );

      CREATE TABLE IF NOT EXISTS contact_redirects (
        old_contact_id TEXT PRIMARY KEY,
        new_contact_id TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      -- Changes that still have to reach the account (ContactOutbox)
      CREATE TABLE IF NOT EXISTS contact_changes (
        raw_contact_id TEXT PRIMARY KEY,
        change_json TEXT NOT NULL
      );

      -- Whose account a source is, and what a person has still to answer about it (ContactLossGuard)
      CREATE TABLE IF NOT EXISTS contact_source_state (
        source_id TEXT PRIMARY KEY,
        state_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS contact_lists (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        icon TEXT NOT NULL DEFAULT 'bi bi-tag-fill',
        color TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS contact_list_members (
        list_id TEXT NOT NULL REFERENCES contact_lists(id) ON DELETE CASCADE,
        contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        PRIMARY KEY(list_id, contact_id)
      );
      CREATE INDEX IF NOT EXISTS idx_contact_list_members_contact ON contact_list_members(contact_id);
    `);

    // Create FTS5 table if supported
    try {
      await this.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS contacts_fts USING fts5(
          contact_id UNINDEXED,
          display_name,
          phones,
          emails,
          organizations,
          notes,
          tokenize = 'unicode61 remove_diacritics 2'
        );
      `);
    } catch {}
  }

  async _ensureDefaultLocalSource() {
    const existing = await this.prepare("SELECT id FROM contact_sources WHERE id = ?").get(["source_local"]);
    if (!existing) {
      const now = new Date().toISOString();
      await this.prepare(`
        INSERT INTO contact_sources (id, account_id, provider_type, provider_source_id, display_name, enabled, paused, sync_status, last_sync_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 1, 0, 'healthy', ?, ?, ?)
      `).run(["source_local", null, "local", "local_contacts", "AppMageOS Local Contacts", now, now, now]);
    }
  }
}
