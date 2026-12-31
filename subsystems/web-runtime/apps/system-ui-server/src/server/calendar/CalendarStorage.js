import crypto from "crypto";
import { BaseClass } from "../../../../user-session-server/src/runtime-kit/index.js";
import { CalendarSqliteDatabase } from "./CalendarSqliteDatabase.js";
import { whyNotOpen } from "../database/opensByItself.js";
import { systemTimeZone } from "../helpers/system-time-zone.js";

// The recurring-master index drives occurrence queries. Public create/update
// schemas accept recurrence, not internal flags; infer only when no provider
// supplied an explicit flag, and never promote a recurrence exception.
function inferredRecurringMaster(event) {
  if (event.isRecurrenceException || (event.recurringParentProviderId && !event.recurringParentProviderId.startsWith("local:"))) return false;
  const rules = event.recurrence?.rrule ?? event.recurrence;
  return Array.isArray(rules) ? rules.some(rule => typeof rule === "string" && rule.trim().length > 0)
    : typeof rules === "string" && rules.trim().length > 0;
}

// The database keeps the form version 0.3.0 wrote, because the previous version can be started again after an update and
// reads the same file. Two things differ from what the rest of this service uses:
// - the end of an all-day event in a Google calendar is the day after its last day (the same day: one day long);
// - a zone of plain "UTC" means nobody chose it (0.3.0 wrote it for every event), so a real UTC is kept as "Etc/UTC".
const day = (value, by) => new Date(Date.parse(`${value.slice(0, 10)}T00:00:00Z`) + by * 86_400_000).toISOString().slice(0, 10);
const storedEnd = ({ startDate, endDate }) => day(endDate && endDate > startDate ? endDate : startDate, 1);
const lastDay = ({ startDate, endDate }) => (endDate && endDate > startDate ? day(endDate, -1) : endDate);
const storedZone = (zone) => (zone === "UTC" ? "Etc/UTC" : zone);
const zoneOf = (zone) => (zone === "Etc/UTC" ? "UTC" : zone);

/** What a changed day of a local series names as its series. */
export const detachedFrom = (masterId) => `local:${masterId}`;

/** The changed days of an event that repeats (one parameter: its id here). */
const DAYS_OF = `EXISTS (SELECT 1 FROM events s WHERE s.id = ? AND s.id <> events.id AND s.calendar_id = events.calendar_id
  AND events.recurring_parent_provider_id IN ('local:' || s.id, s.provider_event_id))`;
/** A change of one day of an online series: kept in a state version 0.3.0 doesn't know, which would send it as one of the whole series. */
const DAY_CHANGE = "occurrence";

export class CalendarStorage extends BaseClass {
  constructor(options = {}, appServer) {
    super(appServer);
    this.db = options.db || new CalendarSqliteDatabase(options);
  }

  async init() {
    await this.db.init();
    // A new calendar's first row can be what no longer fits on the disk.
    try { await this.ensureDefaultLocalCalendar(); }
    catch (error) { throw await whyNotOpen({ app: "calendar", dbPath: this.db.dbPath, error, freeBytes: this.db.freeBytes }); }
  }

  async close() { await this.db.close(); }

  // --- CALENDARS ---

  async ensureDefaultLocalCalendar() {
    const existing = await this.db.prepare("SELECT * FROM calendars WHERE provider_type = 'local' AND is_primary = 1 LIMIT 1").get();
    if (existing) return this._formatCalendar(existing);

    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const capabilities = {
      read: true,
      create: true,
      update: true,
      delete: true,
      respondToInvites: true,
      inviteAttendees: true,
      recurrence: true,
      editOccurrence: true,
      editFollowingOccurrences: true,
      reminders: true,
      conferenceLinks: true,
      createConference: false,
      attachments: false,
      freeBusy: true,
      specialEventTypes: ["default"]
    };

    await this.db.prepare(`
      INSERT INTO calendars (
        id, account_id, provider_type, provider_calendar_id, name, description,
        calendar_timezone, color, foreground_color, is_primary, is_visible, is_hidden,
        access_role, capabilities_json, sync_state, created_at, updated_at
      ) VALUES (
        ?, NULL, 'local', NULL, 'My Calendar', 'Personal Local Calendar',
        'UTC', '#3b82f6', '#ffffff', 1, 1, 0,
        'owner', ?, 'healthy', ?, ?
      )
    `).run([id, JSON.stringify(capabilities), now, now]);

    return this.getCalendar(id);
  }

  async createCalendar(data) {
    const id = data.id || crypto.randomUUID();
    const now = new Date().toISOString();
    const capabilities = data.capabilities || {
      read: true,
      create: true,
      update: true,
      delete: true,
      respondToInvites: true,
      inviteAttendees: true,
      recurrence: true,
      editOccurrence: true,
      editFollowingOccurrences: true,
      reminders: true,
      conferenceLinks: true,
      createConference: false,
      attachments: false,
      freeBusy: true,
      specialEventTypes: ["default"]
    };

    await this.db.prepare(`
      INSERT INTO calendars (
        id, account_id, provider_type, provider_calendar_id, name, description,
        calendar_timezone, color, foreground_color, is_primary, is_visible, is_hidden,
        access_role, capabilities_json, sync_state, stable_sync_token, last_sync_at,
        created_at, updated_at, own
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run([
      id,
      data.accountId || null,
      data.providerType || "local",
      data.providerCalendarId || null,
      data.name || "Untitled Calendar",
      data.description || null,
      data.timezone || "UTC",
      data.color || "#3b82f6",
      data.foregroundColor || "#ffffff",
      data.isPrimary ? 1 : 0,
      data.isVisible !== false ? 1 : 0,
      data.isHidden ? 1 : 0,
      data.accessRole || "owner",
      JSON.stringify(capabilities),
      data.syncState || "healthy",
      data.stableSyncToken || null,
      data.lastSyncAt || null,
      now,
      now,
      typeof data.own === "boolean" ? Number(data.own) : null
    ]);

    return this.getCalendar(id);
  }

  async getCalendar(calendarId) {
    const row = await this.db.prepare("SELECT * FROM calendars WHERE id = ?").get([calendarId]);
    return row ? this._formatCalendar(row) : null;
  }

  async getCalendarByProviderId(accountId, providerType, providerCalendarId) {
    let sql = "SELECT * FROM calendars WHERE provider_type = ?";
    const params = [providerType];

    if (accountId) {
      sql += " AND account_id = ?";
      params.push(accountId);
    } else {
      sql += " AND account_id IS NULL";
    }

    if (providerCalendarId) {
      sql += " AND provider_calendar_id = ?";
      params.push(providerCalendarId);
    } else {
      sql += " AND provider_calendar_id IS NULL";
    }

    const row = await this.db.prepare(sql).get(params);
    return row ? this._formatCalendar(row) : null;
  }

  async getCalendars(filter = {}) {
    let sql = "SELECT * FROM calendars WHERE 1=1";
    const params = [];

    if (filter.accountId !== undefined) {
      if (filter.accountId === null) {
        sql += " AND account_id IS NULL";
      } else {
        sql += " AND account_id = ?";
        params.push(filter.accountId);
      }
    }

    if (filter.providerType) {
      sql += " AND provider_type = ?";
      params.push(filter.providerType);
    }

    if (filter.isVisible !== undefined) {
      sql += " AND is_visible = ?";
      params.push(filter.isVisible ? 1 : 0);
    }

    if (filter.isHidden !== undefined) {
      sql += " AND is_hidden = ?";
      params.push(filter.isHidden ? 1 : 0);
    }

    sql += " ORDER BY is_primary DESC, name ASC";
    const rows = await this.db.prepare(sql).all(params);
    return rows.map(r => this._formatCalendar(r));
  }

  async updateCalendar(calendarId, patch) {
    const existing = await this.getCalendar(calendarId);
    if (!existing) return null;

    const sets = [];
    const params = [];

    const fieldMap = {
      name: "name",
      description: "description",
      timezone: "calendar_timezone",
      color: "color",
      foregroundColor: "foreground_color",
      isPrimary: "is_primary",
      isVisible: "is_visible",
      isHidden: "is_hidden",
      accessRole: "access_role",
      own: "own",
      syncState: "sync_state",
      stableSyncToken: "stable_sync_token",
      lastSyncAt: "last_sync_at",
      lastSuccessAt: "last_success_at",
      nextSyncAt: "next_sync_at",
      lastError: "last_error"
    };

    for (const [key, col] of Object.entries(fieldMap)) {
      if (patch[key] !== undefined) {
        sets.push(`${col} = ?`);
        params.push(typeof patch[key] === "boolean" ? (patch[key] ? 1 : 0) : patch[key]);
      }
    }

    if (patch.capabilities) {
      sets.push("capabilities_json = ?");
      params.push(JSON.stringify(patch.capabilities));
    }

    sets.push("updated_at = ?");
    params.push(new Date().toISOString());
    params.push(calendarId);

    await this.db.prepare(`UPDATE calendars SET ${sets.join(", ")} WHERE id = ?`).run(params);
    return this.getCalendar(calendarId);
  }

  async deleteCalendar(calendarId) {
    const cal = await this.getCalendar(calendarId);
    if (!cal) return false;
    await this.deleteCalendars([calendarId]);
    return true;
  }

  /** Deletes calendars on this computer with all that belongs to them, at once or not at all. Nothing is sent to an account. */
  async deleteCalendars(ids) {
    const list = JSON.stringify(ids), of = "SELECT id FROM events WHERE calendar_id IN (SELECT value FROM json_each(?))";
    await this.db.batch([
      `DELETE FROM events_fts WHERE event_id IN (${of})`,
      `DELETE FROM calendar_conflicts WHERE event_id IN (${of})`,
      "DELETE FROM calendar_mutations WHERE calendar_id IN (SELECT value FROM json_each(?))",
      `DELETE FROM calendar_mutations WHERE event_id IN (${of})`,
      "DELETE FROM calendars WHERE id IN (SELECT value FROM json_each(?))", // its events go with it
    ].map((sql) => ({ type: "run", sql, params: [list] })));
  }

  /** The online calendars of an account; never one that is kept on this computer. */
  async getCalendarsOf(accountId) {
    return accountId ? (await this.getCalendars()).filter((calendar) => calendar.accountId === accountId && calendar.providerType !== "local") : [];
  }

  /** How many events of these calendars have a change that the account doesn't have. */
  async countUnsent(calendarIds) {
    const ids = JSON.stringify(calendarIds);
    return (await this.db.prepare(`SELECT COUNT(*) AS n FROM (
      SELECT event_id FROM calendar_mutations WHERE calendar_id IN (SELECT value FROM json_each(?))
      UNION SELECT c.event_id FROM calendar_conflicts c JOIN events e ON e.id = c.event_id WHERE c.status = 'unresolved' AND e.calendar_id IN (SELECT value FROM json_each(?)))`).get([ids, ids])).n;
  }

  /** How many events a calendar shows; a series is one. */
  async countEvents(calendarId) {
    return (await this.db.prepare("SELECT COUNT(*) AS n FROM events WHERE calendar_id = ? AND deleted_at IS NULL AND NOT (is_recurrence_exception = 1 AND recurring_parent_provider_id IS NOT NULL)").get([calendarId])).n;
  }

  /** Puts the events of an online calendar, as they are here, into one on this computer. It can be called again after a part. */
  async keepAllHere(calendarId, into) {
    const rows = await this.db.prepare("SELECT id FROM events WHERE calendar_id = ? AND deleted_at IS NULL ORDER BY (is_recurrence_exception = 1 AND recurring_parent_provider_id IS NOT NULL)").all([calendarId]);
    for (const { id } of rows) if ((await this.getEvent(id))?.calendarId === calendarId) await this.keepHere(id, into); // a series takes its changed days along
  }

  _formatCalendar(row) {
    let capabilities = {};
    try {
      capabilities = JSON.parse(row.capabilities_json || "{}");
    } catch {}

    return {
      id: row.id,
      accountId: row.account_id,
      providerType: row.provider_type,
      providerCalendarId: row.provider_calendar_id,
      name: row.name,
      description: row.description,
      timezone: row.calendar_timezone,
      color: row.color,
      foregroundColor: row.foreground_color,
      isPrimary: Boolean(row.is_primary),
      isVisible: Boolean(row.is_visible),
      isHidden: Boolean(row.is_hidden),
      accessRole: row.access_role,
      own: row.own === null || row.own === undefined ? null : Boolean(row.own), // who named it; null: not known
      capabilities,
      syncState: row.sync_state,
      stableSyncToken: row.stable_sync_token,
      lastSyncAt: row.last_sync_at,
      lastSuccessAt: row.last_success_at,
      nextSyncAt: row.next_sync_at,
      lastError: row.last_error,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  // --- EVENTS ---

  /** Whether a calendar's all-day events are kept with the day after as their end. A calendar never changes its kind. */
  async _endsDayAfter(calendarId) {
    this._calendarKinds ||= new Map();
    if (!this._calendarKinds.has(calendarId)) {
      const row = await this.db.prepare("SELECT provider_type FROM calendars WHERE id = ?").get([calendarId]);
      if (!row) return false;
      this._calendarKinds.set(calendarId, row.provider_type);
    }
    return this._calendarKinds.get(calendarId) === "google";
  }

  async _storedEnd(event) {
    return event.allDay && event.startDate && await this._endsDayAfter(event.calendarId) ? storedEnd(event) : event.endDate || null;
  }

  async createEvent(eventData) {
    const id = eventData.id || crypto.randomUUID();
    const now = new Date().toISOString();

    const stmt = this.db.prepare(`
      INSERT INTO events (
        id, calendar_id, provider_event_id, provider_etag, provider_sequence,
        provider_updated_at, ical_uid, event_kind, status, title, description,
        location, all_day, start_date, end_date, start_at_utc, end_at_utc,
        start_timezone, end_timezone, organizer_name, organizer_email,
        creator_name, creator_email, visibility, availability, conference_json,
        recurrence_json, recurring_parent_provider_id, original_start_at, original_start_date,
        is_recurring_master, is_recurrence_exception, user_response, sync_state,
        local_revision, created_at, updated_at, own
      ) VALUES (
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?
      )
    `);

    await stmt.run([
      id,
      eventData.calendarId,
      eventData.providerEventId || null,
      eventData.providerEtag || null,
      eventData.providerSequence || 0,
      eventData.providerUpdatedAt || null,
      eventData.icalUid || null,
      eventData.eventKind || "default",
      eventData.status || "confirmed",
      eventData.title || "(Untitled Event)",
      eventData.description || null,
      eventData.location || null,
      eventData.allDay ? 1 : 0,
      eventData.startDate || null,
      await this._storedEnd(eventData),
      eventData.startAtUtc || null,
      eventData.endAtUtc || null,
      // The zone the event is in: this computer's unless given. Its repeats keep their clock time there.
      storedZone(eventData.startTimezone || (eventData.allDay ? null : systemTimeZone())),
      storedZone(eventData.endTimezone || eventData.startTimezone || (eventData.allDay ? null : systemTimeZone())),
      eventData.organizerName || null,
      eventData.organizerEmail || null,
      eventData.creatorName || null,
      eventData.creatorEmail || null,
      eventData.visibility || "default",
      eventData.availability || "busy",
      eventData.conference ? JSON.stringify(eventData.conference) : null,
      eventData.recurrence ? JSON.stringify(eventData.recurrence) : null,
      eventData.recurringParentProviderId || null,
      eventData.originalStartAt || null,
      eventData.originalStartDate || null,
      (eventData.isRecurringMaster === undefined ? inferredRecurringMaster(eventData) : eventData.isRecurringMaster) ? 1 : 0,
      eventData.isRecurrenceException ? 1 : 0,
      eventData.userResponse || null,
      eventData.syncState || "clean",
      eventData.localRevision || 1,
      now,
      now,
      typeof eventData.own === "boolean" ? Number(eventData.own) : null
    ]);

    if (Array.isArray(eventData.attendees)) {
      await this.setAttendees(id, eventData.attendees);
    }

    if (Array.isArray(eventData.reminders)) {
      await this.setReminders(id, eventData.reminders);
    }

    if (Array.isArray(eventData.links)) {
      await this.setLinks(id, eventData.links);
    }

    await this._updateFts(id, eventData);

    return this.getEvent(id);
  }

  /** `deleted`: also one deleted here that the account still has. */
  async getEvent(eventId, { deleted = false } = {}) {
    const row = await this.db.prepare(`SELECT * FROM events WHERE id = ?${deleted ? "" : " AND deleted_at IS NULL"}`).get([eventId]);
    if (!row) return null;
    return this._hydrateEvent(row);
  }

  async getEventByProviderId(calendarId, providerEventId) {
    const row = await this.db.prepare("SELECT * FROM events WHERE calendar_id = ? AND provider_event_id = ? AND deleted_at IS NULL").get([calendarId, providerEventId]);
    if (!row) return null;
    return this._hydrateEvent(row);
  }

  async updateEvent(eventId, patch) {
    const existing = await this.getEvent(eventId);
    if (!existing) return null;

    if (patch.recurrence !== undefined && patch.isRecurringMaster === undefined) {
      patch = { ...patch, isRecurringMaster: inferredRecurringMaster({ ...existing, ...patch }) };
    }

    const sets = [];
    const params = [];

    const fieldMap = {
      calendarId: "calendar_id",
      providerEventId: "provider_event_id",
      providerEtag: "provider_etag",
      providerSequence: "provider_sequence",
      providerUpdatedAt: "provider_updated_at",
      icalUid: "ical_uid",
      eventKind: "event_kind",
      status: "status",
      title: "title",
      description: "description",
      location: "location",
      allDay: "all_day",
      startDate: "start_date",
      endDate: "end_date",
      startAtUtc: "start_at_utc",
      endAtUtc: "end_at_utc",
      startTimezone: "start_timezone",
      endTimezone: "end_timezone",
      organizerName: "organizer_name",
      organizerEmail: "organizer_email",
      creatorName: "creator_name",
      creatorEmail: "creator_email",
      visibility: "visibility",
      availability: "availability",
      recurringParentProviderId: "recurring_parent_provider_id",
      originalStartAt: "original_start_at",
      originalStartDate: "original_start_date",
      isRecurringMaster: "is_recurring_master",
      isRecurrenceException: "is_recurrence_exception",
      userResponse: "user_response",
      syncState: "sync_state",
      deletedAt: "deleted_at",
      own: "own"
    };

    const stored = { ...patch };
    if (["allDay", "startDate", "endDate", "calendarId"].some((key) => patch[key] !== undefined)) {
      stored.endDate = await this._storedEnd({ ...existing, ...Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)) });
    }
    for (const key of ["startTimezone", "endTimezone"]) if (patch[key] !== undefined) stored[key] = storedZone(patch[key]);
    for (const [key, col] of Object.entries(fieldMap)) {
      if (stored[key] !== undefined) {
        sets.push(`${col} = ?`);
        params.push(typeof stored[key] === "boolean" ? (stored[key] ? 1 : 0) : stored[key]);
      }
    }

    if (patch.conference !== undefined) {
      sets.push("conference_json = ?");
      params.push(patch.conference ? JSON.stringify(patch.conference) : null);
    }

    if (patch.recurrence !== undefined) {
      sets.push("recurrence_json = ?");
      params.push(patch.recurrence ? JSON.stringify(patch.recurrence) : null);
    }

    sets.push("local_revision = local_revision + 1");
    sets.push("updated_at = ?");
    params.push(new Date().toISOString());
    params.push(eventId);

    await this.db.prepare(`UPDATE events SET ${sets.join(", ")} WHERE id = ?`).run(params);

    if (Array.isArray(patch.attendees)) {
      // A form knows a guest's name and address only: the answer and notes already here stay.
      const there = new Map((existing.attendees || []).map((guest) => [guest.email.trim().toLowerCase(), guest]));
      await this.setAttendees(eventId, patch.attendees.map((guest) => ({ ...there.get(String(guest.email || "").trim().toLowerCase()), ...guest })));
    }

    if (Array.isArray(patch.reminders)) {
      await this.setReminders(eventId, patch.reminders);
    }

    if (Array.isArray(patch.links)) {
      await this.setLinks(eventId, patch.links);
    }

    const updated = await this.getEvent(eventId);
    if (updated) await this._updateFts(eventId, updated);

    return updated;
  }

  async deleteEvent(eventId, permanent = false) {
    if (permanent) {
      // The changed days of a series are events of their own and go with it.
      const own = await this.db.prepare("SELECT provider_event_id, calendar_id FROM events WHERE id = ?").get([eventId]);
      const changed = own ? await this.db.prepare("SELECT id FROM events WHERE calendar_id = ? AND recurring_parent_provider_id IN (?, ?)").all([own.calendar_id, detachedFrom(eventId), own.provider_event_id]) : [];
      for (const id of [eventId, ...changed.map((row) => row.id)]) {
        await this.db.prepare("DELETE FROM events WHERE id = ?").run([id]);
        await this.db.prepare("DELETE FROM events_fts WHERE event_id = ?").run([id]);
      }
    } else {
      const now = new Date().toISOString();
      await this.db.prepare(`UPDATE events SET deleted_at = ? WHERE deleted_at IS NULL AND ${DAYS_OF}`).run([now, eventId]);
      await this.db.prepare("UPDATE events SET deleted_at = ?, sync_state = 'pending_delete' WHERE id = ?").run([now, eventId]);
    }
    return true;
  }

  async getEventsInRange({ startUtc, endUtc, startDate, endDate, calendarIds = [], includeCancelled = false, includeRecurrenceMasters = true } = {}) {
    let sql = "SELECT * FROM events WHERE deleted_at IS NULL";
    const params = [];

    if (!includeCancelled) {
      sql += " AND status != 'cancelled'";
    }

    if (calendarIds && calendarIds.length > 0) {
      const placeholders = calendarIds.map(() => "?").join(",");
      sql += ` AND calendar_id IN (${placeholders})`;
      params.push(...calendarIds);
    }

    // Filter matching date range for single events / exceptions / masters
    if (startUtc && endUtc) {
      sql += ` AND (
        (all_day = 0 AND start_at_utc <= ? AND end_at_utc >= ?)
        OR (all_day = 1 AND start_date <= ? AND end_date >= ?)
        OR (is_recurring_master = 1)
      )`;
      const sDate = startDate || startUtc.slice(0, 10);
      const eDate = endDate || endUtc.slice(0, 10);
      params.push(endUtc, startUtc, eDate, sDate);
    }

    sql += " ORDER BY all_day DESC, start_at_utc ASC, start_date ASC";
    const rows = await this.db.prepare(sql).all(params);
    const events = await Promise.all(rows.map(r => this._hydrateEvent(r)));
    const from = startDate || startUtc?.slice(0, 10); // an end kept as the day after also matched the day before the range
    return from ? events.filter((event) => !event.allDay || event.isRecurringMaster || (event.endDate || event.startDate) >= from) : events;
  }

  async getRecurringMasters(calendarIds = []) {
    let sql = "SELECT * FROM events WHERE is_recurring_master = 1 AND deleted_at IS NULL";
    const params = [];
    if (calendarIds && calendarIds.length > 0) {
      const placeholders = calendarIds.map(() => "?").join(",");
      sql += ` AND calendar_id IN (${placeholders})`;
      params.push(...calendarIds);
    }
    const rows = await this.db.prepare(sql).all(params);
    return Promise.all(rows.map(r => this._hydrateEvent(r)));
  }

  /** The days changed on their own in a local series, from `key` on. */
  async getDetached(masterId, key) {
    return this.db.prepare("SELECT id FROM events WHERE recurring_parent_provider_id = ? AND COALESCE(original_start_at, original_start_date) >= ? AND deleted_at IS NULL").all([detachedFrom(masterId), key]);
  }

  /** The changed and removed occurrences of a series; the same invitation can be in several calendars, each with its own. */
  async getExceptionsForMaster(masterProviderId, calendarId, masterId = null) {
    if (!masterProviderId && !masterId) return [];
    // A day changed before its series has an id in the account names the series by its id here.
    const rows = await this.db.prepare("SELECT * FROM events WHERE recurring_parent_provider_id IN (?, ?) AND calendar_id = ? AND is_recurrence_exception = 1 AND deleted_at IS NULL").all([masterProviderId, masterId && detachedFrom(masterId), calendarId]);
    return Promise.all(rows.map(r => this._hydrateEvent(r)));
  }

  /** The events of an online calendar as the account knows them, without a change of their own still to upload: { id, providerEventId, day, parent }. */
  async getSynced(calendarId) {
    const rows = await this.db.prepare("SELECT id, provider_event_id, recurring_parent_provider_id, is_recurrence_exception FROM events WHERE calendar_id = ? AND provider_event_id IS NOT NULL AND deleted_at IS NULL AND sync_state = 'clean'").all([calendarId]);
    return rows.map((row) => ({ id: row.id, providerEventId: row.provider_event_id, day: Boolean(row.is_recurrence_exception && row.recurring_parent_provider_id), parent: row.recurring_parent_provider_id }));
  }

  /** Whole events deleted here that the account still has: { id (of the change), eventId, state, confirmed }. */
  async getWaitingDeletes(calendarId) {
    const rows = await this.db.prepare(`SELECT m.id, m.event_id, m.state, json_extract(m.payload_json, '$.confirmed') AS confirmed FROM calendar_mutations m JOIN events e ON e.id = m.event_id
      WHERE m.calendar_id = ? AND m.operation = 'delete' AND m.state <> 'failed' AND e.provider_event_id IS NOT NULL AND e.sync_state = 'pending_delete' ORDER BY m.rowid`).all([calendarId]);
    return rows.map((row) => ({ id: row.id, eventId: row.event_id, state: row.state, confirmed: Boolean(row.confirmed) }));
  }

  /** The person said that this deletion may go to the account. */
  async confirmDelete(mutationId) {
    await this.db.prepare("UPDATE calendar_mutations SET state = 'pending', payload_json = json_set(payload_json, '$.confirmed', json('true')), next_attempt_at = NULL WHERE id = ?").run([mutationId]);
  }

  /** The ids of all events of a calendar that the account has, whatever waits for them here. */
  async getKnownThere(calendarId) {
    return (await this.db.prepare("SELECT id FROM events WHERE calendar_id = ? AND provider_event_id IS NOT NULL").all([calendarId])).map((row) => row.id);
  }

  /** Puts an event the account no longer has, with its changed days, into a calendar on this computer. */
  async keepHere(eventId, calendarId) {
    const event = await this.getEvent(eventId);
    if (!event) return;
    for (const day of event.isRecurringMaster ? await this.getExceptionsForMaster(event.providerEventId, event.calendarId, event.id) : []) {
      await this.updateEvent(day.id, { calendarId, providerEventId: null, providerEtag: null, recurringParentProviderId: detachedFrom(event.id), syncState: "clean" });
    }
    await this.updateEvent(eventId, { calendarId, providerEventId: null, providerEtag: null, syncState: "clean" });
  }

  // Sequentially awaited rather than a single AsyncSqliteDatabase.batch() --
  // each iteration calls back into updateEvent()/createEvent(), which
  // themselves issue several dependent SQL statements (attendees/reminders/
  // links/FTS) and can't be flattened into one flat ops array the way a
  // pure-SQL bulk flush can (see ContactsStorage.flushToSqlite()). The
  // worker thread serializes all calls anyway, so this stays non-blocking
  // for the main event loop even without single-transaction atomicity.
  async batchUpsertEvents(calendarId, eventsList) {
    const results = [];
    for (const evt of eventsList) {
      let existing = null;
      if (evt.providerEventId) {
        existing = await this.getEventByProviderId(calendarId, evt.providerEventId);
      }
      if (existing) {
        results.push(await this.updateEvent(existing.id, { ...evt, calendarId }));
      } else {
        results.push(await this.createEvent({ ...evt, calendarId }));
      }
    }
    return results;
  }

  async _hydrateEvent(row) {
    let conference = null;
    let recurrence = null;
    try {
      if (row.conference_json) conference = JSON.parse(row.conference_json);
    } catch {}
    try {
      if (row.recurrence_json) recurrence = JSON.parse(row.recurrence_json);
    } catch {}

    const [attendees, reminders, links] = await Promise.all([
      this.getAttendees(row.id),
      this.getReminders(row.id),
      this.getLinks(row.id)
    ]);

    return {
      id: row.id,
      calendarId: row.calendar_id,
      providerEventId: row.provider_event_id,
      providerEtag: row.provider_etag,
      providerSequence: row.provider_sequence,
      providerUpdatedAt: row.provider_updated_at,
      icalUid: row.ical_uid,
      eventKind: row.event_kind,
      status: row.status,
      title: row.title,
      description: row.description,
      location: row.location,
      allDay: Boolean(row.all_day),
      startDate: row.start_date,
      endDate: row.all_day && await this._endsDayAfter(row.calendar_id) ? lastDay({ startDate: row.start_date, endDate: row.end_date }) : row.end_date,
      startAtUtc: row.start_at_utc,
      endAtUtc: row.end_at_utc,
      startTimezone: zoneOf(row.start_timezone),
      endTimezone: zoneOf(row.end_timezone),
      organizerName: row.organizer_name,
      organizerEmail: row.organizer_email,
      creatorName: row.creator_name,
      creatorEmail: row.creator_email,
      visibility: row.visibility,
      availability: row.availability,
      conference,
      recurrence,
      recurringParentProviderId: row.recurring_parent_provider_id,
      originalStartAt: row.original_start_at,
      originalStartDate: row.original_start_date,
      isRecurringMaster: Boolean(row.is_recurring_master),
      isRecurrenceException: Boolean(row.is_recurrence_exception),
      userResponse: row.user_response,
      syncState: row.sync_state,
      localRevision: row.local_revision,
      deletedAt: row.deleted_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      own: row.own === null || row.own === undefined ? null : Boolean(row.own), // the person wrote it; null: not known
      attendees,
      reminders,
      links
    };
  }

  // --- ATTENDEES ---

  async setAttendees(eventId, attendeesList) {
    // Taken over from a series or another day, a row keeps its id there and gets a new one here.
    const own = new Set((await this.db.prepare("SELECT id FROM event_attendees WHERE event_id = ?").all([eventId])).map((row) => row.id));
    await this.db.prepare("DELETE FROM event_attendees WHERE event_id = ?").run([eventId]);
    const stmt = this.db.prepare(`
      INSERT INTO event_attendees (
        id, event_id, provider_attendee_id, email, email_normalized,
        display_name, contact_id, type, role, response_status,
        is_self, is_organizer, comment, additional_guests
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (const a of attendeesList) {
      const email = a.email || "";
      await stmt.run([
        own.delete(a.id) ? a.id : crypto.randomUUID(),
        eventId,
        a.providerAttendeeId || null,
        email,
        email.trim().toLowerCase(),
        a.displayName || a.name || null,
        a.contactId || null,
        a.type || "person",
        a.role || "required",
        a.responseStatus || "needs_action",
        a.isSelf ? 1 : 0,
        a.isOrganizer ? 1 : 0,
        a.comment || null,
        a.additionalGuests || 0
      ]);
    }
  }

  async getAttendees(eventId) {
    const rows = await this.db.prepare("SELECT * FROM event_attendees WHERE event_id = ?").all([eventId]);
    return rows.map(r => ({
      id: r.id,
      eventId: r.event_id,
      providerAttendeeId: r.provider_attendee_id,
      email: r.email,
      emailNormalized: r.email_normalized,
      displayName: r.display_name,
      contactId: r.contact_id,
      type: r.type,
      role: r.role,
      responseStatus: r.response_status,
      isSelf: Boolean(r.is_self),
      isOrganizer: Boolean(r.is_organizer),
      comment: r.comment,
      additionalGuests: r.additional_guests
    }));
  }

  // --- REMINDERS & LINKS ---

  async setReminders(eventId, remindersList) {
    // Taken over from a series or another day, a row keeps its id there and gets a new one here.
    const own = new Set((await this.db.prepare("SELECT id FROM event_reminders WHERE event_id = ?").all([eventId])).map((row) => row.id));
    await this.db.prepare("DELETE FROM event_reminders WHERE event_id = ?").run([eventId]);
    const stmt = this.db.prepare(`
      INSERT INTO event_reminders (id, event_id, method, minutes_before, provider_managed)
      VALUES (?, ?, ?, ?, ?)
    `);

    for (const r of remindersList) {
      await stmt.run([
        own.delete(r.id) ? r.id : crypto.randomUUID(),
        eventId,
        r.method || "os_notification",
        parseInt(r.minutesBefore ?? 10, 10),
        r.providerManaged ? 1 : 0
      ]);
    }
  }

  async getReminders(eventId) {
    const rows = await this.db.prepare("SELECT * FROM event_reminders WHERE event_id = ?").all([eventId]);
    return rows.map(r => ({
      id: r.id,
      eventId: r.event_id,
      method: r.method,
      minutesBefore: r.minutes_before,
      providerManaged: Boolean(r.provider_managed)
    }));
  }

  /** The longest time before an event any reminder is set to, in minutes; null when there is none. */
  async longestReminder() {
    const row = await this.db.prepare("SELECT MAX(minutes_before) AS minutes FROM event_reminders WHERE method != 'email'").get([]);
    return row?.minutes ?? null;
  }

  /** Which of these reminders were shown already. */
  async shownReminders(keys) {
    const shown = new Set();
    for (let i = 0; i < keys.length; i += 500) {
      const part = keys.slice(i, i + 500);
      for (const row of await this.db.prepare(`SELECT key FROM shown_reminders WHERE key IN (${part.map(() => "?").join(",")})`).all(part)) shown.add(row.key);
    }
    return shown;
  }

  async markRemindersShown(keys, at) {
    await this.db.batch(keys.map((key) => ({ sql: "INSERT OR IGNORE INTO shown_reminders (key, shown_at) VALUES (?, ?)", params: [key, at] })));
  }

  async forgetShownReminders(before) {
    await this.db.prepare("DELETE FROM shown_reminders WHERE shown_at < ?").run([before]);
  }

  async getMeta(key) {
    return (await this.db.prepare("SELECT value FROM calendar_meta WHERE key = ?").get([key]))?.value ?? null;
  }

  async setMeta(key, value) {
    await this.db.prepare("INSERT INTO calendar_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run([key, value]);
  }

  async setLinks(eventId, linksList) {
    await this.db.prepare("DELETE FROM event_links WHERE event_id = ?").run([eventId]);
    const stmt = this.db.prepare("INSERT INTO event_links (id, event_id, type, url, label) VALUES (?, ?, ?, ?, ?)");
    for (const l of linksList) {
      await stmt.run([l.id || crypto.randomUUID(), eventId, l.type || "other", l.url, l.label || null]);
    }
  }

  async getLinks(eventId) {
    const rows = await this.db.prepare("SELECT * FROM event_links WHERE event_id = ?").all([eventId]);
    return rows.map(r => ({
      id: r.id,
      eventId: r.event_id,
      type: r.type,
      url: r.url,
      label: r.label
    }));
  }

  // --- FTS5 SEARCH ---

  async _updateFts(eventId, eventData) {
    try {
      await this.db.prepare("DELETE FROM events_fts WHERE event_id = ?").run([eventId]);
      await this.db.prepare(`
        INSERT INTO events_fts (event_id, title, description, location, organizer_name, organizer_email)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run([
        eventId,
        eventData.title || "",
        eventData.description || "",
        eventData.location || "",
        eventData.organizerName || "",
        eventData.organizerEmail || ""
      ]);
    } catch (err) {
      this.log.warn("FTS update error:", err.message);
    }
  }

  async searchEvents(query, limit = 50) {
    if (!query || !query.trim()) return [];
    const formatted = query.trim().replace(/['"*]/g, "") + "*";
    try {
      const rows = await this.db.prepare(`
        SELECT e.* FROM events e
        INNER JOIN events_fts fts ON fts.event_id = e.id
        WHERE events_fts MATCH ? AND e.deleted_at IS NULL
        ORDER BY rank LIMIT ?
      `).all([formatted, limit]);
      return Promise.all(rows.map(r => this._hydrateEvent(r)));
    } catch (err) {
      // Fallback to LIKE if syntax is invalid
      const rows = await this.db.prepare(`
        SELECT * FROM events
        WHERE deleted_at IS NULL AND (
          title LIKE ? OR description LIKE ? OR location LIKE ?
        ) ORDER BY start_at_utc DESC LIMIT ?
      `).all([`%${query}%`, `%${query}%`, `%${query}%`, limit]);
      return Promise.all(rows.map(r => this._hydrateEvent(r)));
    }
  }

  // --- MUTATION QUEUE ---

  /** A waiting change is sent by whichever version runs then, so it is kept in the database's form too. */
  async _storedPayload({ payload = {}, calendarId }) {
    const dated = payload?.allDay !== false && payload?.startDate && payload.endDate && await this._endsDayAfter(calendarId);
    return dated ? { ...payload, endDate: storedEnd(payload) } : payload || {};
  }

  async enqueueMutation(mutation) {
    const id = mutation.id || crypto.randomUUID();
    const now = new Date().toISOString();
    // An earlier change of the event that was refused is tried again before this one.
    await this.retryMutations(mutation.eventId);
    if (mutation.payload?.seriesId) await this.retryMutations(mutation.payload.seriesId, { days: false });
    await this.db.prepare(`
      INSERT INTO calendar_mutations (
        id, event_id, calendar_id, operation, scope, payload_json,
        base_provider_etag, base_provider_updated_at, base_snapshot_json,
        notify_attendees, state, attempt_count, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
    `).run([
      id,
      mutation.eventId,
      mutation.calendarId,
      mutation.operation || "create",
      mutation.scope || "event",
      JSON.stringify(await this._storedPayload(mutation)),
      mutation.baseProviderEtag || null,
      mutation.baseProviderUpdatedAt || null,
      mutation.baseSnapshot ? JSON.stringify(mutation.baseSnapshot) : null,
      mutation.notifyAttendees || "default",
      mutation.operation === DAY_CHANGE ? "sending" : "pending",
      now,
      now
    ]);
    return id;
  }

  /**
   * Changes ready to be uploaded now: the oldest of each event, once its waiting time is over. "sending" is a new event that
   * may have reached the account already. Version 0.3.0 doesn't know that word, so it leaves it alone instead of making a second one.
   * What belongs to a series (`seriesId`) waits for the earlier changes of the series, and the series for those of its days.
   */
  async getPendingMutations(limit = 20, now = new Date().toISOString()) {
    const rows = await this.db.prepare(`
      SELECT * FROM calendar_mutations m
      WHERE state IN ('pending', 'retry', 'sending') AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
        AND NOT EXISTS (SELECT 1 FROM calendar_mutations e WHERE e.rowid < m.rowid AND (e.event_id IN (m.event_id, json_extract(m.payload_json, '$.seriesId'))
          OR (e.state <> 'failed' AND json_extract(e.payload_json, '$.seriesId') = m.event_id)))
      ORDER BY rowid ASC LIMIT ?
    `).all([now, limit]);

    return Promise.all(rows.map(async (r) => {
      let payload = {};
      let baseSnapshot = null;
      try { payload = JSON.parse(r.payload_json || "{}"); } catch {}
      if (payload?.startDate && payload.endDate && payload.allDay !== false && await this._endsDayAfter(r.calendar_id)) payload.endDate = lastDay(payload);
      try { if (r.base_snapshot_json) baseSnapshot = JSON.parse(r.base_snapshot_json); } catch {}
      return {
        id: r.id,
        eventId: r.event_id,
        calendarId: r.calendar_id,
        operation: r.operation,
        scope: r.scope,
        payload,
        baseProviderEtag: r.base_provider_etag,
        baseProviderUpdatedAt: r.base_provider_updated_at,
        baseSnapshot,
        notifyAttendees: r.notify_attendees,
        state: r.state,
        attemptCount: r.attempt_count,
        nextAttemptAt: r.next_attempt_at,
        lastError: r.last_error,
        createdAt: r.created_at,
        updatedAt: r.updated_at
      };
    }));
  }

  async updateMutation(mutationId, patch) {
    const sets = [];
    const params = [];
    for (const [key, col] of Object.entries({
      state: "state",
      attemptCount: "attempt_count",
      nextAttemptAt: "next_attempt_at",
      lastError: "last_error",
      baseSnapshot: "base_snapshot_json"
    })) {
      if (patch[key] !== undefined) {
        sets.push(`${col} = ?`);
        params.push(key === "baseSnapshot" ? JSON.stringify(patch[key]) : patch[key]);
      }
    }
    sets.push("updated_at = ?");
    params.push(new Date().toISOString());
    params.push(mutationId);
    await this.db.prepare(`UPDATE calendar_mutations SET ${sets.join(", ")} WHERE id = ?`).run(params);
  }

  async deleteMutation(mutationId) {
    await this.db.prepare("DELETE FROM calendar_mutations WHERE id = ?").run([mutationId]);
  }

  async hasMutation(mutationId) {
    return Boolean(await this.db.prepare("SELECT 1 AS found FROM calendar_mutations WHERE id = ?").get([mutationId]));
  }

  /** Whether an event still has a change to upload. */
  async hasMutations(eventId) {
    return Boolean(await this.db.prepare("SELECT 1 AS found FROM calendar_mutations WHERE event_id = ? LIMIT 1").get([eventId]));
  }

  /** Whether a delete of the event waits behind the change being sent. */
  async isDeleting(eventId, sending) {
    return Boolean(await this.db.prepare("SELECT 1 AS found FROM calendar_mutations WHERE event_id = ? AND id != ? AND (operation = 'delete' OR json_extract(payload_json, '$.change') = 'delete') LIMIT 1").get([eventId, sending]));
  }

  /** What is still to be uploaded for an event, oldest first: the fields changed, the event before the first change, whether all of it are changes of fields (`onlyEdits`) and whether any is (`edited`). */
  async getWaitingChange(eventId) {
    const rows = await this.db.prepare("SELECT id, operation, payload_json, base_snapshot_json FROM calendar_mutations WHERE event_id = ? ORDER BY rowid").all([eventId]);
    const read = (text) => { try { return JSON.parse(text || "null"); } catch { return null; } };
    const edits = rows.map((row) => row.operation === "update" || read(row.payload_json)?.change === "update");
    return { base: rows.map((row) => read(row.base_snapshot_json)).find(Boolean) || null, fields: [...new Set(rows.flatMap((row) => { const payload = read(row.payload_json) || {}; return Object.keys(payload.patch || payload); }))],
      ids: rows.map((row) => row.id), onlyEdits: rows.length > 0 && edits.every(Boolean), edited: edits.includes(true) };
  }

  /** A delete replaces what was still to be uploaded for its event, except the change being sent now. */
  async dropMutations(eventId, except = null) {
    await this.db.prepare("DELETE FROM calendar_mutations WHERE (event_id = ? OR (operation = ? AND json_extract(payload_json, '$.seriesId') = ?)) AND id IS NOT ?").run([eventId, DAY_CHANGE, eventId, except]);
  }

  /** What "this and following" left to send after a series: its second part, days that stand on their own then, and the days it took away. */
  async getSplit(seriesId) {
    const rows = await this.db.prepare("SELECT id, event_id, operation, payload_json, base_snapshot_json FROM calendar_mutations WHERE json_extract(payload_json, '$.seriesId') = ? AND (operation = 'create' OR json_extract(payload_json, '$.split')) ORDER BY rowid").all([seriesId]);
    return rows.map((row) => ({ id: row.id, eventId: row.event_id, operation: row.operation, payload: JSON.parse(row.payload_json), baseSnapshot: JSON.parse(row.base_snapshot_json || "null") }));
  }

  /** The changes of the event itself, without those of a series' days. */
  async dropChanges(eventId, except = null) {
    await this.db.prepare("DELETE FROM calendar_mutations WHERE event_id = ? AND id IS NOT ?").run([eventId, except]);
  }

  /** Try the refused changes again: of one event, or all. Returns how many. */
  async retryMutations(eventId = null, { days = true } = {}) {
    const failed = (await this.getFailedUploads(eventId)).filter((item) => days || item.eventId === eventId);
    const now = new Date().toISOString();
    await this.db.batch(failed.flatMap((item) => [
      { sql: "UPDATE calendar_mutations SET state = CASE operation WHEN ? THEN 'sending' ELSE 'pending' END, attempt_count = 0, next_attempt_at = NULL, updated_at = ? WHERE id = ?", params: [DAY_CHANGE, now, item.id] },
      ...(item.operation === "delete" && !item.day ? [{ sql: `UPDATE events SET deleted_at = ? WHERE deleted_at IS NULL AND ${DAYS_OF}`, params: [now, item.eventId] }] : []),
      ...(item.day ? [{ sql: `UPDATE events SET sync_state = 'pending_update'${item.operation === "delete" ? ", status = 'cancelled'" : ""} WHERE id = ?`, params: [item.eventId] }]
        : [{ sql: "UPDATE events SET sync_state = ?, deleted_at = ? WHERE id = ?", params: [`pending_${item.operation === "respond" ? "update" : item.operation}`, item.operation === "delete" ? now : null, item.eventId] }]),
    ]));
    return failed.length;
  }

  /** The changes an account refused, with the event they belong to. */
  async getFailedUploads(eventId = null) {
    const rows = await this.db.prepare(`
      SELECT m.id, m.event_id, m.calendar_id, m.operation, json_extract(m.payload_json, '$.change') AS change, m.last_error, m.updated_at, e.title, c.name AS calendar_name
      FROM calendar_mutations m JOIN events e ON e.id = m.event_id LEFT JOIN calendars c ON c.id = m.calendar_id
      WHERE m.state = 'failed' AND (? IS NULL OR m.event_id = ? OR json_extract(m.payload_json, '$.seriesId') = ?) ORDER BY m.rowid
    `).all([eventId, eventId, eventId]);
    return rows.map((r) => ({ id: r.id, eventId: r.event_id, title: r.title, calendarId: r.calendar_id, calendarName: r.calendar_name, operation: r.operation === DAY_CHANGE ? r.change : r.operation, ...(r.operation === DAY_CHANGE ? { day: true } : {}), at: r.updated_at }));
  }

  /** The account's id of an event, also of one deleted here. */
  async providerIdOf(eventId) {
    return (await this.db.prepare("SELECT provider_event_id AS id FROM events WHERE id = ?").get([eventId]))?.id ?? null;
  }

  /** What an account calls an event it now has; also for one deleted here while it was sent. */
  async setProviderIds(eventId, { providerEventId, providerEtag }) {
    await this.db.prepare("UPDATE events SET provider_event_id = ?, provider_etag = ? WHERE id = ?").run([providerEventId, providerEtag || null, eventId]);
    await this.db.prepare("UPDATE events SET recurring_parent_provider_id = ? WHERE recurring_parent_provider_id = ? AND is_recurrence_exception = 1").run([providerEventId, detachedFrom(eventId)]);
  }

  /** A day changed here that has no id of the account yet, by its series there and its original start. */
  async getDay(calendarId, parentProviderId, key) {
    const row = await this.db.prepare("SELECT * FROM events WHERE calendar_id = ? AND recurring_parent_provider_id = ? AND COALESCE(original_start_at, original_start_date) = ? AND is_recurrence_exception = 1 AND deleted_at IS NULL").get([calendarId, parentProviderId, key]);
    return row ? this._hydrateEvent(row) : null;
  }

  /** Whether an event of the account was deleted here and the account doesn't know yet. */
  async isDeletedHere(calendarId, providerEventId) {
    return Boolean(await this.db.prepare("SELECT 1 AS found FROM events WHERE calendar_id = ? AND provider_event_id = ? AND deleted_at IS NOT NULL LIMIT 1").get([calendarId, providerEventId]));
  }

  /** The upload state of an event, also of one deleted here; `restore` shows a deleted one again. */
  async setSyncState(eventId, state, { restore = false } = {}) {
    // The changed days that went with a deleted series come back with it.
    if (restore) await this.db.prepare(`UPDATE events SET deleted_at = NULL WHERE deleted_at = (SELECT deleted_at FROM events WHERE id = ?) AND ${DAYS_OF}`).run([eventId, eventId]);
    await this.db.prepare(`UPDATE events SET sync_state = ?${restore ? ", deleted_at = NULL" : ""} WHERE id = ?`).run([state, eventId]);
  }

  // --- CONFLICTS ---

  async recordConflict(conflict) {
    const id = conflict.id || crypto.randomUUID();
    const now = new Date().toISOString();
    await this.db.prepare(`
      INSERT INTO calendar_conflicts (
        id, event_id, mutation_id, base_json, local_json,
        remote_json, conflicting_fields_json, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'unresolved', ?)
    `).run([
      id,
      conflict.eventId,
      conflict.mutationId,
      JSON.stringify(conflict.base || {}),
      JSON.stringify(conflict.local || {}),
      JSON.stringify(conflict.remote || {}),
      JSON.stringify(conflict.conflictingFields || []),
      now
    ]);
    return id;
  }

  /** Conflicts of an event that a newer change at the account replaced. */
  async dropConflicts(eventId) {
    await this.db.prepare("DELETE FROM calendar_conflicts WHERE event_id = ? AND status = 'unresolved'").run([eventId]);
  }

  async getConflicts(status = "unresolved") {
    const rows = await this.db.prepare("SELECT * FROM calendar_conflicts WHERE status = ? ORDER BY created_at DESC").all([status]);
    return rows.map(r => ({
      id: r.id,
      eventId: r.event_id,
      mutationId: r.mutation_id,
      base: JSON.parse(r.base_json || "{}"),
      local: JSON.parse(r.local_json || "{}"),
      remote: JSON.parse(r.remote_json || "{}"),
      conflictingFields: JSON.parse(r.conflicting_fields_json || "[]"),
      status: r.status,
      createdAt: r.created_at,
      resolvedAt: r.resolved_at
    }));
  }

  async resolveConflict(conflictId, resolution, resolvedPayload = null) {
    const now = new Date().toISOString();
    await this.db.prepare("UPDATE calendar_conflicts SET status = ?, resolved_at = ? WHERE id = ?").run([`resolved_${resolution}`, now, conflictId]);
  }
}
