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
 * MailSqliteDatabase
 * Asynchronous SQLite database management for AppMageOS Unified Mail.
 * Built on top of AsyncSqliteDatabase (worker_threads) for 100% non-blocking
 * event loop execution -- migrated 2026-09-02 from a direct synchronous
 * bun:sqlite/node:sqlite wrapper (matching the pattern already proven by
 * ChatSqliteDatabase and ContactsSqliteDatabase) so a large mail sync
 * doesn't pin the session-server event loop and freeze every surface
 * (panel, dock, launcher, context menus) simultaneously until it finishes.
 */
export class MailSqliteDatabase {
  constructor(options = {}) {
    this.baseDir = options.baseDir || this._resolveUserBaseDir();
    this.dbPath = path.join(this.baseDir, "mail.db");
    this.blobsDir = path.join(this.baseDir, "blobs");
    this.attachmentsDir = path.join(this.blobsDir, "attachments");
    this.emlDir = path.join(this.blobsDir, "raw_eml");
    this.sqlite = null;
  }

  _resolveUserBaseDir() {
    const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
    return path.join(dataHome, "appmage", "mail");
  }

  async init() {
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      if (this.sqlite) return;

      if (!fs.existsSync(this.baseDir)) {
        fs.mkdirSync(this.baseDir, { recursive: true, mode: 0o700 });
      }
      if (!fs.existsSync(this.attachmentsDir)) {
        fs.mkdirSync(this.attachmentsDir, { recursive: true, mode: 0o700 });
      }
      if (!fs.existsSync(this.emlDir)) {
        fs.mkdirSync(this.emlDir, { recursive: true, mode: 0o700 });
      }

      this.sqlite = new AsyncSqliteDatabase(this.dbPath);
      await this.sqlite.init();
      await this.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL;");
      await this._migrateSchema();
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
  // can't translate to a worker/message-passing model. Callers build an
  // operations array (see MailStorage.js's batchSetFlags/batchDeleteMessages/
  // moveMessages/deleteFolder) instead of calling .prepare(sql).run(params)
  // in a loop inside a callback.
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
      CREATE TABLE IF NOT EXISTS mail_accounts (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        email TEXT NOT NULL,
        provider_type TEXT NOT NULL,
        sync_enabled INTEGER DEFAULT 1,
        sync_status TEXT DEFAULT 'idle',
        sync_cursor TEXT,
        last_sync_at TEXT,
        unread_count INTEGER DEFAULT 0,
        total_count INTEGER DEFAULT 0,
        config_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mail_folders (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        name TEXT NOT NULL,
        path TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'custom', -- inbox, sent, drafts, trash, archive, spam, starred, custom
        unread_count INTEGER DEFAULT 0,
        total_count INTEGER DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (account_id) REFERENCES mail_accounts(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS mail_messages (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        folder_id TEXT,
        thread_id TEXT NOT NULL,
        provider_message_id TEXT,
        message_id_header TEXT,
        from_name TEXT,
        from_email TEXT NOT NULL,
        to_json TEXT NOT NULL DEFAULT '[]',
        cc_json TEXT DEFAULT '[]',
        bcc_json TEXT DEFAULT '[]',
        reply_to_json TEXT DEFAULT '[]',
        subject TEXT NOT NULL DEFAULT '',
        snippet TEXT DEFAULT '',
        body_text TEXT DEFAULT '',
        body_html TEXT DEFAULT '',
        date TEXT NOT NULL,
        flags_json TEXT NOT NULL DEFAULT '{"unread":true}',
        is_unread INTEGER DEFAULT 1,
        is_starred INTEGER DEFAULT 0,
        is_draft INTEGER DEFAULT 0,
        is_trashed INTEGER DEFAULT 0,
        is_archived INTEGER DEFAULT 0,
        size_bytes INTEGER DEFAULT 0,
        has_attachments INTEGER DEFAULT 0,
        attachments_json TEXT DEFAULT '[]',
        raw_blob_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (account_id) REFERENCES mail_accounts(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_mail_messages_account ON mail_messages(account_id);
      CREATE INDEX IF NOT EXISTS idx_mail_messages_folder ON mail_messages(folder_id);
      CREATE INDEX IF NOT EXISTS idx_mail_messages_thread ON mail_messages(thread_id);
      CREATE INDEX IF NOT EXISTS idx_mail_messages_date ON mail_messages(date DESC);
      CREATE INDEX IF NOT EXISTS idx_mail_messages_flags ON mail_messages(is_unread, is_starred, is_draft, is_trashed, is_archived);

      CREATE TABLE IF NOT EXISTS mail_outbox (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        draft_json TEXT NOT NULL,
        retry_count INTEGER DEFAULT 0,
        last_error TEXT,
        status TEXT DEFAULT 'pending', -- pending, sending, failed
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (account_id) REFERENCES mail_accounts(id) ON DELETE CASCADE
      );

      -- FTS5 Full-Text Search Virtual Table
      CREATE VIRTUAL TABLE IF NOT EXISTS mail_messages_fts USING fts5(
        id UNINDEXED,
        subject,
        snippet,
        body_text,
        from_name,
        from_email
      );

      -- Triggers to maintain FTS5 Index automatically
      CREATE TRIGGER IF NOT EXISTS trg_mail_fts_insert AFTER INSERT ON mail_messages BEGIN
        INSERT INTO mail_messages_fts (id, subject, snippet, body_text, from_name, from_email)
        VALUES (new.id, new.subject, new.snippet, new.body_text, new.from_name, new.from_email);
      END;

      CREATE TRIGGER IF NOT EXISTS trg_mail_fts_update AFTER UPDATE ON mail_messages BEGIN
        DELETE FROM mail_messages_fts WHERE id = old.id;
        INSERT INTO mail_messages_fts (id, subject, snippet, body_text, from_name, from_email)
        VALUES (new.id, new.subject, new.snippet, new.body_text, new.from_name, new.from_email);
      END;

      CREATE TRIGGER IF NOT EXISTS trg_mail_fts_delete AFTER DELETE ON mail_messages BEGIN
        DELETE FROM mail_messages_fts WHERE id = old.id;
      END;
    `);
  }
}
