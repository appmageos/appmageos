import crypto from "crypto";
import { BaseClass } from "../../../../user-session-server/src/runtime-kit/index.js";
import { CalendarSqliteDatabase } from "./CalendarSqliteDatabase.js";

// The recurring-master index drives occurrence queries. Public create/update
// schemas accept recurrence, not internal flags; infer only when no provider
// supplied an explicit flag, and never promote a recurrence exception.
function inferredRecurringMaster(event) {
  if (event.isRecurrenceException || event.recurringParentProviderId) return false;
  const rules = event.recurrence?.rrule ?? event.recurrence;
  return Array.isArray(rules) ? rules.some(rule => typeof rule === "string" && rule.trim().length > 0)
    : typeof rules === "string" && rules.trim().length > 0;
}

export class CalendarStorage extends BaseClass {
  constructor(options = {}, appServer) {
    super(appServer);
    this.db = options.db || new CalendarSqliteDatabase(options);
  }

  async init() {
    await this.db.init();
    await this.ensureDefaultLocalCalendar();
  }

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
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
      now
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
    await this.db.prepare("DELETE FROM calendars WHERE id = ?").run([calendarId]);
    return true;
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
      eventData.endDate || null,
      eventData.startAtUtc || null,
      eventData.endAtUtc || null,
      eventData.startTimezone || "UTC",
      eventData.endTimezone || "UTC",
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

  async getEvent(eventId) {
    const row = await this.db.prepare("SELECT * FROM events WHERE id = ? AND deleted_at IS NULL").get([eventId]);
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

    for (const [key, col] of Object.entries(fieldMap)) {
      if (patch[key] !== undefined) {
        sets.push(`${col} = ?`);
        params.push(typeof patch[key] === "boolean" ? (patch[key] ? 1 : 0) : patch[key]);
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
      await this.db.prepare("DELETE FROM events WHERE id = ?").run([eventId]);
      await this.db.prepare("DELETE FROM events_fts WHERE event_id = ?").run([eventId]);
    } else {
      const now = new Date().toISOString();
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
    return Promise.all(rows.map(r => this._hydrateEvent(r)));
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

  async getExceptionsForMaster(masterProviderId) {
    if (!masterProviderId) return [];
    const rows = await this.db.prepare("SELECT * FROM events WHERE recurring_parent_provider_id = ? AND is_recurrence_exception = 1 AND deleted_at IS NULL").all([masterProviderId]);
    return Promise.all(rows.map(r => this._hydrateEvent(r)));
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
      endDate: row.end_date,
      startAtUtc: row.start_at_utc,
      endAtUtc: row.end_at_utc,
      startTimezone: row.start_timezone,
      endTimezone: row.end_timezone,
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
        a.id || crypto.randomUUID(),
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

  async getEventsForContact(contactId, limit = 20) {
    const rows = await this.db.prepare(`
      SELECT e.* FROM events e
      INNER JOIN event_attendees a ON a.event_id = e.id
      WHERE a.contact_id = ? AND e.deleted_at IS NULL
      ORDER BY e.start_at_utc DESC
      LIMIT ?
    `).all([contactId, limit]);
    return Promise.all(rows.map(r => this._hydrateEvent(r)));
  }

  // --- REMINDERS & LINKS ---

  async setReminders(eventId, remindersList) {
    await this.db.prepare("DELETE FROM event_reminders WHERE event_id = ?").run([eventId]);
    const stmt = this.db.prepare(`
      INSERT INTO event_reminders (id, event_id, method, minutes_before, provider_managed)
      VALUES (?, ?, ?, ?, ?)
    `);

    for (const r of remindersList) {
      await stmt.run([
        r.id || crypto.randomUUID(),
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

  async getPendingReminders(windowStartUtc, windowEndUtc) {
    const rows = await this.db.prepare(`
      SELECT e.*, r.id as reminder_id, r.method, r.minutes_before
      FROM events e
      INNER JOIN event_reminders r ON r.event_id = e.id
      WHERE e.deleted_at IS NULL AND e.status != 'cancelled'
        AND e.all_day = 0
        AND datetime(e.start_at_utc, '-' || r.minutes_before || ' minutes') >= datetime(?)
        AND datetime(e.start_at_utc, '-' || r.minutes_before || ' minutes') <= datetime(?)
      ORDER BY e.start_at_utc ASC
    `).all([windowStartUtc, windowEndUtc]);

    return Promise.all(rows.map(async r => ({
      ...(await this._hydrateEvent(r)),
      reminderId: r.reminder_id,
      reminderMethod: r.method,
      reminderMinutesBefore: r.minutes_before
    })));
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

  async enqueueMutation(mutation) {
    const id = mutation.id || crypto.randomUUID();
    const now = new Date().toISOString();
    await this.db.prepare(`
      INSERT INTO calendar_mutations (
        id, event_id, calendar_id, operation, scope, payload_json,
        base_provider_etag, base_provider_updated_at, base_snapshot_json,
        notify_attendees, state, attempt_count, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)
    `).run([
      id,
      mutation.eventId,
      mutation.calendarId,
      mutation.operation || "create",
      mutation.scope || "event",
      JSON.stringify(mutation.payload || {}),
      mutation.baseProviderEtag || null,
      mutation.baseProviderUpdatedAt || null,
      mutation.baseSnapshot ? JSON.stringify(mutation.baseSnapshot) : null,
      mutation.notifyAttendees || "default",
      now,
      now
    ]);
    return id;
  }

  async getPendingMutations(limit = 20) {
    const rows = await this.db.prepare(`
      SELECT * FROM calendar_mutations
      WHERE state IN ('pending', 'retry')
      ORDER BY created_at ASC LIMIT ?
    `).all([limit]);

    return rows.map(r => {
      let payload = {};
      let baseSnapshot = null;
      try { payload = JSON.parse(r.payload_json || "{}"); } catch {}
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
    });
  }

  async updateMutation(mutationId, patch) {
    const sets = [];
    const params = [];
    for (const [key, col] of Object.entries({
      state: "state",
      attemptCount: "attempt_count",
      nextAttemptAt: "next_attempt_at",
      lastError: "last_error"
    })) {
      if (patch[key] !== undefined) {
        sets.push(`${col} = ?`);
        params.push(patch[key]);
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
