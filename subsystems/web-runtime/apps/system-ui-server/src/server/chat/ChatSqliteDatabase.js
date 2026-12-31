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
import { Logger } from "../../../../user-session-server/src/runtime-kit/index.js";
import { AsyncSqliteDatabase } from "../database/AsyncSqliteDatabase.js";
import { changeOnce } from "../database/changeOnce.js";
import { whyNotOpen } from "../database/opensByItself.js";
import { takeOverOperations } from "./ChatOutbox.js";

/** What this version's database has that 0.3.0's does not. 0.3.0 keeps working on it: it ignores the added columns. */
const VERSION = 1;
const ADDED_COLUMNS = Object.freeze({
  conversations: ["merged_into TEXT"],
  chat_drafts: ["revision INTEGER NOT NULL DEFAULT 1"],
  chat_outbox: ["attempt_id TEXT", "error_code TEXT", "error_detail TEXT"]
});

/**
 * ChatSqliteDatabase
 * Asynchronous SQLite database management for AppMageOS Unified Chat.
 * Built on top of AsyncSqliteDatabase (worker_threads) for 100% non-blocking event loop execution.
 */
export class ChatSqliteDatabase {
  constructor(options = {}) {
    this.baseDir = options.baseDir || this._resolveUserBaseDir();
    this.dbPath = path.join(this.baseDir, "chat.db");
    this.blobsDir = path.join(this.baseDir, "blobs");
    this.stagingDir = path.join(this.baseDir, "staging");
    this.sqlite = null;
    this.changeOptions = options.changeOptions || {};
  }

  get log() { return this._log || (this._log = Logger.getLogger("ChatSqliteDatabase")); }

  /** The one-time change: the new columns, and the messages 0.3.0 left in its queue, all in one step. */
  async _changes(db) {
    const steps = [];
    for (const [table, columns] of Object.entries(ADDED_COLUMNS)) {
      const there = new Set((await db.all(`PRAGMA table_info(${table})`)).map((c) => c.name));
      for (const column of columns) if (!there.has(column.split(" ")[0])) steps.push({ type: "exec", sql: `ALTER TABLE ${table} ADD COLUMN ${column}` });
    }
    steps.push({ type: "exec", sql: "CREATE INDEX IF NOT EXISTS idx_outbox_message ON chat_outbox (message_id); CREATE INDEX IF NOT EXISTS idx_messages_provider_id ON messages (provider_message_id);" });
    return [...steps, ...await takeOverOperations(db)];
  }

  _resolveUserBaseDir() {
    const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
    return path.join(dataHome, "appmage", "chat");
  }

  async init() {
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      if (this.sqlite) return;

      if (!fs.existsSync(this.baseDir)) {
        fs.mkdirSync(this.baseDir, { recursive: true, mode: 0o700 });
      }
      if (!fs.existsSync(this.blobsDir)) {
        fs.mkdirSync(this.blobsDir, { recursive: true, mode: 0o700 });
      }
      if (!fs.existsSync(this.stagingDir)) {
        fs.mkdirSync(this.stagingDir, { recursive: true, mode: 0o700 });
      }

      this.sqlite = new AsyncSqliteDatabase(this.dbPath);
      await this.sqlite.init();
      await this._migrateSchema();
      await changeOnce({ db: this.sqlite, dbPath: this.dbPath, version: VERSION, build: (db) => this._changes(db), log: this.log, ...this.changeOptions });
    })().catch(async (error) => {
      // Nothing was changed. The next use tries again, for example once there is room on the disk.
      const opened = this.sqlite;
      this.sqlite = null; this.initPromise = null;
      await opened?.close().catch(() => {});
      throw await whyNotOpen({ app: "chat", dbPath: this.dbPath, error, freeBytes: this.changeOptions.freeBytes });
    });
    return this.initPromise;
  }

  async _ensure() {
    if (!this.sqlite) {
      await this.init();
    }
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

  async batch(operations) {
    await this._ensure();
    return this.sqlite.batch(operations);
  }

  /**
   * Runs the changes so that they are on the disk, not only in memory, when this returns: what a person wrote, and
   * the note that a message is being sent, must also survive a power cut. Everything else keeps the cheaper setting.
   */
  async durably(work) {
    this._durable = (this._durable || 0) + 1;
    try {
      await this.exec("PRAGMA synchronous = FULL;");
      return await work();
    } finally {
      this._durable -= 1;
      if (!this._durable) await this.exec("PRAGMA synchronous = NORMAL;").catch(() => {});
    }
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
      -- 1. Chat Sources / Accounts
      CREATE TABLE IF NOT EXISTS chat_sources (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        provider_type TEXT NOT NULL,
        provider_account_id TEXT,
        display_name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        paused INTEGER NOT NULL DEFAULT 0,
        connection_state TEXT NOT NULL DEFAULT 'disconnected',
        sync_state TEXT NOT NULL DEFAULT 'never',
        sync_mode TEXT NOT NULL DEFAULT 'realtime',
        capabilities_json TEXT NOT NULL DEFAULT '{}',
        last_connected_at TEXT,
        last_sync_at TEXT,
        last_success_at TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      -- 2. Conversations
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL,
        provider_conversation_id TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'direct',
        title TEXT,
        topic TEXT,
        avatar_blob_id TEXT,
        contact_id TEXT,
        created_by_identity_id TEXT,
        is_archived INTEGER NOT NULL DEFAULT 0,
        is_muted INTEGER NOT NULL DEFAULT 0,
        mute_until TEXT,
        is_pinned INTEGER NOT NULL DEFAULT 0,
        pinned_rank INTEGER,
        is_blocked INTEGER NOT NULL DEFAULT 0,
        local_hidden INTEGER NOT NULL DEFAULT 0,
        provider_archived INTEGER,
        provider_muted INTEGER,
        last_message_id TEXT,
        last_activity_at TEXT,
        last_message_preview TEXT,
        unread_count INTEGER NOT NULL DEFAULT 0,
        mention_count INTEGER NOT NULL DEFAULT 0,
        draft_exists INTEGER NOT NULL DEFAULT 0,
        security_mode TEXT NOT NULL DEFAULT 'unknown',
        disappearing_mode_json TEXT,
        capabilities_json TEXT NOT NULL DEFAULT '{}',
        provider_updated_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(source_id, provider_conversation_id)
      );

      CREATE INDEX IF NOT EXISTS idx_conversations_activity ON conversations (is_archived, last_activity_at DESC);
      CREATE INDEX IF NOT EXISTS idx_conversations_contact ON conversations (contact_id);

      -- 3. Conversation Participants
      CREATE TABLE IF NOT EXISTS conversation_participants (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        identity_id TEXT NOT NULL,
        contact_id TEXT,
        role TEXT NOT NULL DEFAULT 'member',
        state TEXT NOT NULL DEFAULT 'active',
        joined_at TEXT,
        left_at TEXT,
        provider_metadata_json TEXT,
        FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_participants_conv ON conversation_participants (conversation_id);

      -- 4. Chat Provider Identities
      CREATE TABLE IF NOT EXISTS chat_identities (
        id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL,
        provider_identity_id TEXT NOT NULL,
        display_name TEXT,
        phone TEXT,
        email TEXT,
        username TEXT,
        contact_id TEXT,
        avatar_blob_id TEXT,
        is_self INTEGER NOT NULL DEFAULT 0,
        provider_updated_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(source_id, provider_identity_id)
      );

      CREATE INDEX IF NOT EXISTS idx_identities_contact ON chat_identities (contact_id);
      CREATE INDEX IF NOT EXISTS idx_identities_phone ON chat_identities (phone);

      CREATE TABLE IF NOT EXISTS chat_identity_aliases (
        source_id TEXT NOT NULL,
        alias TEXT NOT NULL,
        identity_id TEXT NOT NULL,
        alias_kind TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (source_id, alias),
        FOREIGN KEY (identity_id) REFERENCES chat_identities(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_identity_alias_target ON chat_identity_aliases (identity_id);

      -- 5. Canonical Messages
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        provider_message_id TEXT,
        sender_identity_id TEXT,
        sender_contact_id TEXT,
        sender_name TEXT,
        is_from_self INTEGER NOT NULL DEFAULT 0,
        message_type TEXT NOT NULL DEFAULT 'normal',
        reply_to_message_id TEXT,
        thread_root_message_id TEXT,
        provider_reply_id TEXT,
        provider_thread_id TEXT,
        sent_at TEXT,
        received_at TEXT,
        provider_timestamp TEXT,
        edited_at TEXT,
        deleted_at TEXT,
        local_state TEXT NOT NULL DEFAULT 'received',
        failure_reason TEXT,
        is_forwarded INTEGER NOT NULL DEFAULT 0,
        is_starred INTEGER NOT NULL DEFAULT 0,
        mentions_self INTEGER NOT NULL DEFAULT 0,
        expires_at TEXT,
        view_once INTEGER NOT NULL DEFAULT 0,
        provider_sequence INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_messages_conv_date ON messages (conversation_id, sent_at DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages (thread_root_message_id);
      CREATE INDEX IF NOT EXISTS idx_messages_state ON messages (local_state);

      -- 6. Structured Message Parts
      CREATE TABLE IF NOT EXISTS message_parts (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL DEFAULT 0,
        kind TEXT NOT NULL DEFAULT 'text',
        text_content TEXT,
        blob_id TEXT,
        metadata_json TEXT,
        media_state TEXT,
        download_attempts INTEGER NOT NULL DEFAULT 0,
        last_error_code TEXT,
        last_error_class TEXT,
        next_retry_at TEXT,
        FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_parts_message ON message_parts (message_id);

      -- 7. Media and Attachments Blobs
      CREATE TABLE IF NOT EXISTS chat_blobs (
        id TEXT PRIMARY KEY,
        sha256 TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        original_filename TEXT,
        size INTEGER NOT NULL,
        storage_path TEXT,
        remote_reference_json TEXT,
        download_state TEXT NOT NULL DEFAULT 'remote',
        scan_state TEXT NOT NULL DEFAULT 'unknown',
        width INTEGER,
        height INTEGER,
        duration_ms INTEGER,
        created_at TEXT NOT NULL,
        last_access_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_blobs_sha256 ON chat_blobs (sha256);

      -- 8. Message Reactions
      CREATE TABLE IF NOT EXISTS message_reactions (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL,
        identity_id TEXT,
        contact_id TEXT,
        reaction TEXT NOT NULL,
        provider_reaction_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_reactions_message ON message_reactions (message_id);

      -- 9. Message Receipts
      CREATE TABLE IF NOT EXISTS message_receipts (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL,
        identity_id TEXT,
        state TEXT NOT NULL DEFAULT 'sent',
        timestamp TEXT NOT NULL,
        FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_receipts_message ON message_receipts (message_id);

      -- 10. Local Drafts
      CREATE TABLE IF NOT EXISTS chat_drafts (
        conversation_id TEXT PRIMARY KEY,
        text TEXT NOT NULL DEFAULT '',
        reply_to_message_id TEXT,
        attachment_drafts_json TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL,
        FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
      );

      -- 11. Outbox Mutations Queue
      CREATE TABLE IF NOT EXISTS chat_mutations (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        message_id TEXT,
        operation TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending',
        attempt_count INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TEXT,
        last_error TEXT,
        provider_correlation_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_mutations_queue ON chat_mutations (conversation_id, state, created_at ASC);

      -- 12. Full-Text Search Virtual Table
      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        message_id UNINDEXED,
        conversation_id UNINDEXED,
        conversation_title,
        sender_name,
        text_content,
        attachment_names,
        tokenize='unicode61'
      );

      -- 13. Durable Send Outbox
      CREATE TABLE IF NOT EXISTS chat_outbox (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        provider_send_id TEXT,
        payload_json TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'queued',
        attempts INTEGER NOT NULL DEFAULT 0,
        next_retry_at TEXT,
        last_error TEXT,
        idempotency_key TEXT UNIQUE,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_outbox_state ON chat_outbox (state, next_retry_at);

      -- 14. History Sync Progress Tracker
      CREATE TABLE IF NOT EXISTS whatsapp_history_sync_state (
        account_id TEXT NOT NULL,
        sync_type TEXT NOT NULL,
        chunk_order INTEGER NOT NULL DEFAULT 0,
        is_latest INTEGER NOT NULL DEFAULT 0,
        progress INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'syncing',
        last_event_at TEXT NOT NULL,
        PRIMARY KEY (account_id, sync_type)
      );

      -- 15. Pinned Messages (Active Chat Timeline)
      CREATE TABLE IF NOT EXISTS pinned_messages (
        conversation_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        provider_message_id TEXT,
        pinned_by_identity_id TEXT,
        pinned_at TEXT NOT NULL,
        expires_at TEXT,
        PRIMARY KEY (conversation_id, message_id),
        FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
        FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_pinned_messages_conv ON pinned_messages (conversation_id, pinned_at DESC);

      -- 16. Pending Pinned Messages (for out-of-order WhatsApp pin events before message ingestion)
      CREATE TABLE IF NOT EXISTS pending_pinned_messages (
        conversation_id TEXT NOT NULL,
        provider_message_id TEXT NOT NULL,
        pinned_by_identity_id TEXT,
        pinned_at TEXT NOT NULL,
        expires_at TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (conversation_id, provider_message_id)
      );
    `);

    // What a person deleted only for themselves (Chat usage.md D5, D7): a message by the provider's id for it, or, with
    // an empty id, everything of a chat up to a time. History that comes later doesn't bring it back.
    await this.exec(`
      CREATE TABLE IF NOT EXISTS chat_removed (
        conversation_id TEXT NOT NULL,
        provider_message_id TEXT NOT NULL DEFAULT '',
        sent_at TEXT NOT NULL,
        PRIMARY KEY (conversation_id, provider_message_id)
      );
    `);

    // Forward-only additive migration for databases created by previous builds.
    // Never rebuild or delete user message tables.
    const messageColumns = await this.all("PRAGMA table_info(messages)");
    if (!messageColumns.some(column => column.name === "sender_name")) {
      await this.exec("ALTER TABLE messages ADD COLUMN sender_name TEXT");
    }
    const conversationColumns = await this.all("PRAGMA table_info(conversations)");
    if (!conversationColumns.some(column => column.name === "is_blocked")) {
      await this.exec("ALTER TABLE conversations ADD COLUMN is_blocked INTEGER NOT NULL DEFAULT 0");
    }
    const partColumns = await this.all("PRAGMA table_info(message_parts)");
    if (!partColumns.some(c => c.name === "media_state")) {
      await this.exec("ALTER TABLE message_parts ADD COLUMN media_state TEXT DEFAULT 'available'");
    }
    if (!partColumns.some(c => c.name === "download_attempts")) {
      await this.exec("ALTER TABLE message_parts ADD COLUMN download_attempts INTEGER DEFAULT 0");
    }
    if (!partColumns.some(c => c.name === "last_error_code")) {
      await this.exec("ALTER TABLE message_parts ADD COLUMN last_error_code TEXT");
    }
    if (!partColumns.some(c => c.name === "last_error_class")) {
      await this.exec("ALTER TABLE message_parts ADD COLUMN last_error_class TEXT");
    }
    if (!partColumns.some(c => c.name === "next_retry_at")) {
      await this.exec("ALTER TABLE message_parts ADD COLUMN next_retry_at TEXT");
    }

    // Early bridge builds could race history and upsert events and insert the
    // same provider message twice. Repair only exact provider-ID duplicates.
    await this.exec(`
      UPDATE conversations
      SET last_message_id = (
        SELECT keep.id
        FROM messages old
        JOIN messages keep
          ON keep.conversation_id = old.conversation_id
         AND keep.provider_message_id = old.provider_message_id
        WHERE old.id = conversations.last_message_id
        ORDER BY keep.rowid ASC
        LIMIT 1
      )
      WHERE last_message_id IN (
        SELECT id FROM messages WHERE provider_message_id IS NOT NULL
      );
      DELETE FROM messages
      WHERE provider_message_id IS NOT NULL
        AND rowid NOT IN (
          SELECT MIN(rowid)
          FROM messages
          WHERE provider_message_id IS NOT NULL
          GROUP BY conversation_id, provider_message_id
        );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_provider_unique
        ON messages (conversation_id, provider_message_id)
        WHERE provider_message_id IS NOT NULL;
    `);
  }
}
