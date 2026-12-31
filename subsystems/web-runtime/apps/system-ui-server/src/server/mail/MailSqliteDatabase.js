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
import { changeOnce } from "../database/changeOnce.js";
import { WAITS_TO_OPEN } from "../../client/components/OsWaitingToOpen.js";
import { whyNotOpen } from "../database/opensByItself.js";

const NEW_COLUMNS = {
  // A draft keeps what it answers and how often it was saved (draft_revision tells two windows apart); a sent copy keeps which draft it came from.
  mail_messages: { in_reply_to: "TEXT", references_header: "TEXT", draft_revision: "INTEGER DEFAULT 0", sent_draft_id: "TEXT",
    // Version 2. fetched: this version read the mail whole (0.3.0 left out files, Cc and Reply-To). conversation_id: the server's
    // conversation; 0.3.0 joins mails with the same subject in thread_id at every start, and this puts them right again.
    fetched: "INTEGER DEFAULT 0", conversation_id: "TEXT",
    // Version 3. server_copy: a sent mail the server's Sent folder doesn't have yet (1, and one more for each refusal); 0 is nothing to do.
    server_copy: "INTEGER DEFAULT 0",
    // Version 5. unsubscribe_json: how to leave the mail's list (listUnsubscribe.js); unsubscribed_at: when the person did.
    unsubscribe_json: "TEXT", unsubscribed_at: "TEXT",
    // Version 5. 1: new in the inbox, and not yet looked at for blocked senders and rules.
    arrived: "INTEGER DEFAULT 0",
    // Version 5. snoozed_until: out of the inbox until then (0.3.0 shows it there); back_at: when it came back, for its place in the list.
    snoozed_until: "TEXT", back_at: "TEXT" },
  // What an attempt to send left behind: which one it was (attempt_id), why it failed, when the next one is due.
  mail_outbox: { draft_id: "TEXT", message_id_header: "TEXT", error_code: "TEXT", error_detail: "TEXT", next_attempt_at: "TEXT", attempt_id: "TEXT" }
};

/** Versions 2 to 5, for receiving and sending mail. 0.3.0 neither reads nor writes these tables; everything here can be run again. */
const RECEIVING = [
  // How far each account was read. 0.3.0 has its own mark in mail_accounts.sync_cursor.
  "CREATE TABLE IF NOT EXISTS mail_sync (account_id TEXT PRIMARY KEY, state_json TEXT NOT NULL, updated_at TEXT NOT NULL, FOREIGN KEY (account_id) REFERENCES mail_accounts(id) ON DELETE CASCADE)",
  // Version 3. The Gmail labels of a mail (rows of mail_folders with the role 'label'): it can have several, and be in the inbox too.
  "CREATE TABLE IF NOT EXISTS mail_message_folders (message_id TEXT NOT NULL, folder_id TEXT NOT NULL, PRIMARY KEY (folder_id, message_id), FOREIGN KEY (message_id) REFERENCES mail_messages(id) ON DELETE CASCADE, FOREIGN KEY (folder_id) REFERENCES mail_folders(id) ON DELETE CASCADE)",
  "CREATE INDEX IF NOT EXISTS idx_mail_message_folders_message ON mail_message_folders(message_id)",
  "CREATE INDEX IF NOT EXISTS idx_mail_messages_server_copy ON mail_messages(account_id) WHERE server_copy > 0",
  "CREATE INDEX IF NOT EXISTS idx_mail_messages_arrived ON mail_messages(account_id) WHERE arrived = 1",
  "CREATE INDEX IF NOT EXISTS idx_mail_messages_snoozed ON mail_messages(snoozed_until) WHERE snoozed_until IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS idx_mail_messages_back ON mail_messages(back_at) WHERE back_at IS NOT NULL",
  // Version 5. What the person's rules did (MailRules.js), the newest 500. No link to the mail: the list outlives it.
  "CREATE TABLE IF NOT EXISTS mail_rule_done (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, rule_id TEXT NOT NULL, rule_name TEXT NOT NULL, message_id TEXT NOT NULL, subject TEXT NOT NULL, sender TEXT NOT NULL, did_json TEXT NOT NULL)",
  // Version 3. What a person chose for Mail: signatures by account, and general settings with the account ''.
  "CREATE TABLE IF NOT EXISTS mail_settings (account_id TEXT NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (account_id, name))",
  // Version 4. What was given to the Outbox without a draft (content_key: a hash of what it says), so that the same mail given again is
  // not a second one, also after a restart. went_at (ms): when it was sent, or, with lost = 1, when it was missed in the Outbox.
  "CREATE TABLE IF NOT EXISTS mail_given (content_key TEXT PRIMARY KEY, outbox_id TEXT NOT NULL, went_at INTEGER, lost INTEGER NOT NULL DEFAULT 0)",
  "CREATE INDEX IF NOT EXISTS idx_mail_given_outbox ON mail_given(outbox_id)",
  // What a person did that the mail server doesn't know yet (MailChanges.js).
  `CREATE TABLE IF NOT EXISTS mail_changes (message_id TEXT PRIMARY KEY, account_id TEXT NOT NULL, change_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    FOREIGN KEY (account_id) REFERENCES mail_accounts(id) ON DELETE CASCADE)`,
  "CREATE INDEX IF NOT EXISTS idx_mail_messages_ref ON mail_messages(account_id, provider_message_id)",
  "CREATE INDEX IF NOT EXISTS idx_mail_messages_header ON mail_messages(account_id, message_id_header)",
  "CREATE INDEX IF NOT EXISTS idx_mail_messages_conversation ON mail_messages(account_id, conversation_id)",
  // The search index is written again only when its words change: each time it is read through as a whole, and marking mails read did that per mail.
  "DROP TRIGGER IF EXISTS trg_mail_fts_update",
  `CREATE TRIGGER trg_mail_fts_update AFTER UPDATE OF id, subject, snippet, body_text, from_name, from_email ON mail_messages BEGIN
    DELETE FROM mail_messages_fts WHERE id = old.id;
    INSERT INTO mail_messages_fts (id, subject, snippet, body_text, from_name, from_email) VALUES (new.id, new.subject, new.snippet, new.body_text, new.from_name, new.from_email);
  END`
].map((sql) => ({ type: "exec", sql }));

/** Columns and indexes added after the first release. The previous version leaves columns it doesn't know as they are. */
async function newColumns(db) {
  const added = [];
  for (const [table, columns] of Object.entries(NEW_COLUMNS)) {
    const present = new Set((await db.all(`PRAGMA table_info(${table})`)).map((c) => c.name));
    for (const [name, type] of Object.entries(columns)) if (!present.has(name)) added.push({ type: "exec", sql: `ALTER TABLE ${table} ADD COLUMN ${name} ${type}` });
  }
  return [...added, ...RECEIVING,
    { type: "exec", sql: "CREATE UNIQUE INDEX IF NOT EXISTS idx_mail_outbox_draft ON mail_outbox(draft_id) WHERE draft_id IS NOT NULL" },
    { type: "exec", sql: "CREATE INDEX IF NOT EXISTS idx_mail_messages_sent_draft ON mail_messages(sent_draft_id) WHERE sent_draft_id IS NOT NULL" }
  ];
}

/** What 0.3.0 noted when a mail surely did not go: no connection, a refusal by the server, or nothing to sign in with. After anything else (a server error, a lost answer) it may have arrived. */
const NEVER_LEFT = ["", "%ENOTFOUND%", "%EAI_AGAIN%", "%ECONNREFUSED%", "%ENETUNREACH%", "%EHOSTUNREACH%", "SMTP Error%", "Missing %", "No %credentials%", "No %refresh token%", "%expired or revoked%", "No recipient%", "HTTP 4%"].map((words) => `last_error LIKE '${words}'`).join(" OR ");
/** Refusals 0.3.0 could also note after the mail was taken: it treated the answer to its goodbye as one, and a line with only a dot in the text ended the mail early. */
const MAYBE_AFTER = ["SMTP Error 421%", "SMTP Error 50_%", "HTTP 408%"].map((words) => `last_error LIKE '${words}'`).join(" OR ");

/**
 * What version 0.3.0 wrote, taken over at every start: it may have run again since (the previous system can be started
 * after an update). Its waiting mails are 'pending', and at each sync it sends every 'pending' row, without the stored
 * files and without claiming the row. So this version never writes that status: 0.3.0 lists our mails and sends none.
 */
const FROM_THE_PREVIOUS_VERSION = [
  // It put a mail in Sent before it was sent; one that still waits was not.
  { type: "exec", sql: "DELETE FROM mail_messages WHERE provider_message_id IS NULL AND is_draft = 0 AND id IN (SELECT id FROM mail_outbox WHERE status = 'pending')" },
  // It did not tell a mail that never left from one whose answer got lost, which may have arrived.
  { type: "exec", sql: `UPDATE mail_outbox SET status = 'uncertain', error_code = 'UNKNOWN' WHERE status = 'pending' AND last_error IS NOT NULL AND (NOT (${NEVER_LEFT}) OR ${MAYBE_AFTER})` },
  { type: "exec", sql: "UPDATE mail_outbox SET status = 'waiting' WHERE status = 'pending'" },
  { type: "exec", sql: "UPDATE mail_messages SET subject = '' WHERE is_draft = 1 AND subject = '(Draft)'" },
  // It joins conversations that only have the same subject.
  { type: "exec", sql: "UPDATE mail_messages SET thread_id = conversation_id WHERE conversation_id IS NOT NULL AND thread_id <> conversation_id" }
];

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
    this.freeBytes = options.freeBytes; // for tests
    this.waits = null; // why it can't be opened yet; the service tries again (opensByItself.js)
  }

  _resolveUserBaseDir() {
    const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
    return path.join(dataHome, "appmage", "mail");
  }

  async init() {
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      if (this.sqlite) return;

      try {
        for (const dir of [this.baseDir, this.attachmentsDir, this.emlDir]) await mkdir(dir, { recursive: true, mode: 0o700 });
        this.sqlite = new AsyncSqliteDatabase(this.dbPath);
        await this.sqlite.init();
        await this.sqlite.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL;");
        await this._migrateSchema();
        this.waits = null;
      } catch (error) {
        // Not opened (no room for the copy before a change, say): init() can be called again.
        await this.close().catch(() => {});
        const why = await whyNotOpen({ app: "mail", dbPath: this.dbPath, error, freeBytes: this.freeBytes });
        this.waits = why.code === WAITS_TO_OPEN ? why : null;
        this.initPromise = null;
        throw why;
      }
    })();
    return this.initPromise;
  }

  async _ensure() {
    if (this.waits && !this.initPromise) throw this.waits; // opened by the service, which then also starts the rest
    await this.init(); // also while it is being opened: nothing reads or writes before the change for this version is made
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
    await this.sqlite.exec(`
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
        role TEXT NOT NULL DEFAULT 'custom', -- 'server' and 'label' are on the mail server (path: its folder or label there), 'custom' only here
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
        status TEXT DEFAULT 'pending', -- waiting, sending, failed, uncertain, editing; 'pending' is written by 0.3.0 only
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
    const { changed } = await changeOnce({ db: this.sqlite, dbPath: this.dbPath, version: 5, freeBytes: this.freeBytes, build: async (db) => [...await newColumns(db), ...FROM_THE_PREVIOUS_VERSION] });
    if (!changed) await this.sqlite.batch(FROM_THE_PREVIOUS_VERSION);
  }

  /**
   * Runs the changes so that they are on the disk, not only in memory, when this returns: what a person wrote, and
   * the note that a mail is being sent, must also survive a power cut. Everything else keeps the cheaper setting.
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
}
