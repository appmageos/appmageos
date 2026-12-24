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
 * CalendarSqliteDatabase
 * Asynchronous SQLite database management for AppMageOS Unified Calendar.
 * Built on top of AsyncSqliteDatabase (worker_threads) for 100% non-blocking
 * event loop execution -- migrated 2026-09-02 from a direct synchronous
 * bun:sqlite/node:sqlite wrapper (matching the pattern already proven by
 * ChatSqliteDatabase, ContactsSqliteDatabase and MailSqliteDatabase) so a
 * large calendar sync doesn't pin the session-server event loop and freeze
 * every surface (panel, dock, launcher, context menus) simultaneously.
 */
export class CalendarSqliteDatabase {
  constructor(options = {}) {
    this.baseDir = options.baseDir || this._resolveUserBaseDir();
    this.dbPath = path.join(this.baseDir, "calendar.db");
    this.icsDir = path.join(this.baseDir, "ics");
    this.sqlite = null;
  }

  _resolveUserBaseDir() {
    const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
    return path.join(dataHome, "appmage", "calendar");
  }

  async init() {
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      if (this.sqlite) return;

      if (!fs.existsSync(this.baseDir)) {
        fs.mkdirSync(this.baseDir, { recursive: true, mode: 0o700 });
      }
      if (!fs.existsSync(this.icsDir)) {
        fs.mkdirSync(this.icsDir, { recursive: true, mode: 0o700 });
      }

      this.sqlite = new AsyncSqliteDatabase(this.dbPath);
      await this.sqlite.init();
      await this.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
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
  // operations array instead of calling .prepare(sql).run(params) in a
  // loop inside a callback (see CalendarStorage.js).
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
      CREATE TABLE IF NOT EXISTS calendars (
        id TEXT PRIMARY KEY,
        account_id TEXT,
        provider_type TEXT NOT NULL,
        provider_calendar_id TEXT,
        name TEXT NOT NULL,
        description TEXT,
        calendar_timezone TEXT NOT NULL DEFAULT 'UTC',
        color TEXT,
        foreground_color TEXT,
        is_primary INTEGER NOT NULL DEFAULT 0,
        is_visible INTEGER NOT NULL DEFAULT 1,
        is_hidden INTEGER NOT NULL DEFAULT 0,
        access_role TEXT NOT NULL DEFAULT 'owner',
        capabilities_json TEXT NOT NULL DEFAULT '{}',
        sync_state TEXT NOT NULL DEFAULT 'healthy',
        stable_sync_token TEXT,
        last_sync_at TEXT,
        last_success_at TEXT,
        next_sync_at TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(account_id, provider_type, provider_calendar_id)
      );

      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        calendar_id TEXT NOT NULL REFERENCES calendars(id) ON DELETE CASCADE,
        provider_event_id TEXT,
        provider_etag TEXT,
        provider_sequence INTEGER,
        provider_updated_at TEXT,
        ical_uid TEXT,
        event_kind TEXT NOT NULL DEFAULT 'default',
        status TEXT NOT NULL DEFAULT 'confirmed',
        title TEXT NOT NULL,
        description TEXT,
        location TEXT,
        all_day INTEGER NOT NULL DEFAULT 0,
        start_date TEXT,
        end_date TEXT,
        start_at_utc TEXT,
        end_at_utc TEXT,
        start_timezone TEXT,
        end_timezone TEXT,
        organizer_name TEXT,
        organizer_email TEXT,
        creator_name TEXT,
        creator_email TEXT,
        visibility TEXT NOT NULL DEFAULT 'default',
        availability TEXT NOT NULL DEFAULT 'busy',
        conference_json TEXT,
        recurrence_json TEXT,
        recurring_parent_provider_id TEXT,
        original_start_at TEXT,
        original_start_date TEXT,
        is_recurring_master INTEGER NOT NULL DEFAULT 0,
        is_recurrence_exception INTEGER NOT NULL DEFAULT 0,
        user_response TEXT,
        sync_state TEXT NOT NULL DEFAULT 'clean',
        local_revision INTEGER NOT NULL DEFAULT 1,
        deleted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_events_calendar_id ON events(calendar_id);
      CREATE INDEX IF NOT EXISTS idx_events_start_utc ON events(start_at_utc);
      CREATE INDEX IF NOT EXISTS idx_events_end_utc ON events(end_at_utc);
      CREATE INDEX IF NOT EXISTS idx_events_start_date ON events(start_date);
      CREATE INDEX IF NOT EXISTS idx_events_provider_event_id ON events(provider_event_id);
      CREATE INDEX IF NOT EXISTS idx_events_sync_state ON events(sync_state);
      CREATE INDEX IF NOT EXISTS idx_events_recurring_parent ON events(recurring_parent_provider_id);

      CREATE TABLE IF NOT EXISTS event_attendees (
        id TEXT PRIMARY KEY,
        event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        provider_attendee_id TEXT,
        email TEXT NOT NULL,
        email_normalized TEXT NOT NULL,
        display_name TEXT,
        contact_id TEXT,
        type TEXT NOT NULL DEFAULT 'person',
        role TEXT NOT NULL DEFAULT 'required',
        response_status TEXT NOT NULL DEFAULT 'needs_action',
        is_self INTEGER NOT NULL DEFAULT 0,
        is_organizer INTEGER NOT NULL DEFAULT 0,
        comment TEXT,
        additional_guests INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_attendees_event_id ON event_attendees(event_id);
      CREATE INDEX IF NOT EXISTS idx_attendees_email ON event_attendees(email_normalized);
      CREATE INDEX IF NOT EXISTS idx_attendees_contact_id ON event_attendees(contact_id);

      CREATE TABLE IF NOT EXISTS event_reminders (
        id TEXT PRIMARY KEY,
        event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        method TEXT NOT NULL DEFAULT 'os_notification',
        minutes_before INTEGER NOT NULL DEFAULT 10,
        provider_managed INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_reminders_event_id ON event_reminders(event_id);

      CREATE TABLE IF NOT EXISTS event_links (
        id TEXT PRIMARY KEY,
        event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        type TEXT NOT NULL DEFAULT 'other',
        url TEXT NOT NULL,
        label TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_links_event_id ON event_links(event_id);

      CREATE TABLE IF NOT EXISTS calendar_mutations (
        id TEXT PRIMARY KEY,
        event_id TEXT NOT NULL,
        calendar_id TEXT NOT NULL,
        operation TEXT NOT NULL,
        scope TEXT NOT NULL DEFAULT 'event',
        payload_json TEXT NOT NULL,
        base_provider_etag TEXT,
        base_provider_updated_at TEXT,
        base_snapshot_json TEXT,
        notify_attendees TEXT NOT NULL DEFAULT 'default',
        state TEXT NOT NULL DEFAULT 'pending',
        attempt_count INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_mutations_state ON calendar_mutations(state);
      CREATE INDEX IF NOT EXISTS idx_mutations_event_id ON calendar_mutations(event_id);

      CREATE TABLE IF NOT EXISTS calendar_conflicts (
        id TEXT PRIMARY KEY,
        event_id TEXT NOT NULL,
        mutation_id TEXT NOT NULL,
        base_json TEXT NOT NULL,
        local_json TEXT NOT NULL,
        remote_json TEXT NOT NULL,
        conflicting_fields_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'unresolved',
        created_at TEXT NOT NULL,
        resolved_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_conflicts_status ON calendar_conflicts(status);

      CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
        event_id UNINDEXED,
        title,
        description,
        location,
        organizer_name,
        organizer_email,
        tokenize='porter unicode61'
      );
    `);
    // Whether the person wrote the entry: 1 yes, 0 no, NULL not known (every entry from before this column).
    const eventColumns = await this.all("PRAGMA table_info(events)");
    if (!eventColumns.some((column) => column.name === "own")) await this.exec("ALTER TABLE events ADD COLUMN own INTEGER");
  }
}
