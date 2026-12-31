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
import { Logger } from "../../../../user-session-server/src/runtime-kit/index.js";
import { changeOnce } from "../database/changeOnce.js";
import { whyNotOpen } from "../database/opensByItself.js";
import { WAITS_TO_OPEN } from "../../client/components/OsWaitingToOpen.js";
import { systemTimeZone } from "../helpers/system-time-zone.js";

const log = Logger.getLogger("CalendarSqliteDatabase");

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
    this.changeOptions = options.changeOnce || {}; // free space and time, for tests
    this.freeBytes = options.freeBytes; // for tests
    this.waits = null; // why it can't be opened yet; the service tries again (opensByItself.js)
  }

  _resolveUserBaseDir() {
    const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
    return path.join(dataHome, "appmage", "calendar");
  }

  async init() {
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      if (this.sqlite) return;

      try {
        for (const dir of [this.baseDir, this.icsDir]) await mkdir(dir, { recursive: true, mode: 0o700 });
        await this._open();
        this.waits = null;
      } catch (error) {
        // A full disk, say: init() can be called again, and no half-opened database is used meanwhile.
        await this.close().catch(() => {});
        this.sqlite = null;
        const why = await whyNotOpen({ app: "calendar", dbPath: this.dbPath, error, freeBytes: this.freeBytes });
        this.waits = why.code === WAITS_TO_OPEN ? why : null;
        this.initPromise = null;
        throw why;
      }
    })();
    return this.initPromise;
  }

  async _open() {
    this.sqlite = new AsyncSqliteDatabase(this.dbPath);
    await this.sqlite.init();
    await this.sqlite.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
    await this._migrateSchema();
    await this._correctRows();
  }

  async _ensure() {
    if (this.waits && !this.initPromise) throw this.waits; // opened by the service, which then also starts the rest
    await this.init();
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

  /**
   * Corrections of rows version 0.3.0 wrote. The first time, a whole copy of the database is kept beside it for a while and
   * everything happens in one transaction. The same corrections run at every start, since the previous version may have been
   * in use again in between; rows already in order are not touched. Every row stays readable for that version. Without room
   * for the copy nothing is changed and the calendar opens as it was: the next start tries again.
   */
  async _correctRows() {
    const steps = this._corrections();
    try {
      await changeOnce({ ...this.changeOptions, db: this.sqlite, dbPath: this.dbPath, version: 1, build: () => steps, log });
      await this.sqlite.batch(steps);
    } catch (error) {
      log.warn("Older calendar entries were not corrected; the next start tries again", { code: error?.code, error: error?.message });
    }
  }

  _corrections() {
    // Events made here were stored as "UTC" whatever the computer's zone was, so their repeats moved by an hour when the
    // clocks changed. A UTC somebody chose is kept as "Etc/UTC" (CalendarStorage).
    const zone = systemTimeZone() === "UTC" ? "Etc/UTC" : systemTimeZone();
    return [
      { type: "run", sql: "UPDATE events SET start_timezone = ?, end_timezone = ? WHERE all_day = 0 AND start_timezone = 'UTC' AND calendar_id IN (SELECT id FROM calendars WHERE provider_type = 'local')", params: [zone, zone] },
      // Changes given up on were kept nowhere a person could see: the event says so now, and a delete the account never got
      // shows its event again.
      { type: "run", sql: "UPDATE events SET sync_state = 'upload_failed', deleted_at = NULL WHERE (sync_state <> 'upload_failed' OR deleted_at IS NOT NULL) AND id IN (SELECT event_id FROM calendar_mutations WHERE state = 'failed')", params: [] },
    ];
  }

  async _migrateSchema() {
    await this.sqlite.exec(`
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

      CREATE TABLE IF NOT EXISTS shown_reminders (key TEXT PRIMARY KEY, shown_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS calendar_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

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
    // The same for the name and description of a calendar.
    for (const table of ["events", "calendars"]) {
      const columns = await this.sqlite.all(`PRAGMA table_info(${table})`);
      if (!columns.some((column) => column.name === "own")) await this.sqlite.exec(`ALTER TABLE ${table} ADD COLUMN own INTEGER`);
    }
  }
}
