import crypto from "crypto";
import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { accountProviderRegistry } from "../accounts/AccountProviderRegistry.js";
import { elevationNeeds } from "../helpers/elevation-needs.js";
import { CalendarStorage } from "../calendar/CalendarStorage.js";
import { RecurrenceEngine } from "../calendar/RecurrenceEngine.js";
import { ReminderEngine } from "../calendar/ReminderEngine.js";
import { ContactResolver } from "../calendar/ContactResolver.js";
import { IcsParserSerializer } from "../calendar/IcsParserSerializer.js";

/**
 * A calendar the person hid: switched off in Calendar (isVisible false) or hidden in its account
 * (isHidden, Google's "hidden"). Queries leave it out unless asked with includeHidden (Calendar's
 * own management views), and nothing is written or uploaded to it.
 */
export function calendarShown(calendar) {
  return Boolean(calendar) && calendar.isVisible !== false && !calendar.isHidden;
}

// An expanded occurrence's id is `${masterId}_${originalStart}` (RecurrenceEngine): the ISO instant for a
// timed series, YYYY-MM-DD for an all-day one. It names one instance of a series, not a stored row.
const OCCURRENCE_ID = /^(.+)_(\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}\.\d{3}Z)?)$/u;
const DAY_MS = 24 * 60 * 60 * 1000;
const dayMs = date => Date.parse(`${date}T00:00:00Z`);
const isoDay = ms => new Date(ms).toISOString().slice(0, 10);
const sameRules = (a, b) => JSON.stringify([a ?? []].flat()) === JSON.stringify([b ?? []].flat());
function occurrenceScopeError(message) {
  return Object.assign(new Error(message), { code: "RECURRENCE_SCOPE_UNSUPPORTED" });
}

/**
 * A series named by its own id doesn't say which of its days is meant. Nothing is changed then, and the refusal says how to
 * name one day, that day and the later ones, or all.
 */
function assertScopeNamed(event, scope, from = null) {
  if (!event.isRecurringMaster || scope === "series" || (scope === "following" && from)) return;
  const day = `${event.id}_${event.allDay ? event.startDate : new Date(event.startAtUtc).toISOString()}`;
  throw Object.assign(new Error(`"${event.title}" repeats, and it isn't clear which of its days are meant. Nothing was changed. Ask the person, then name one day by its own id (its first is ${day}; the ids are in the list of events by date), that day and all later ones with that id and scope "following", or every day with scope "series".`), { code: "RECURRENCE_SCOPE_NEEDED" });
}

function hiddenCalendarError(calendar) {
  return Object.assign(new Error(`The calendar "${calendar.name || calendar.id}" is hidden. Show it again in Calendar before adding or changing its events.`), { code: "CALENDAR_HIDDEN", calendarId: calendar.id });
}

/** Whether this change comes from the Assistant in a conversation that holds somebody else's text (AgentToolRegistry). */
const writtenAfterOutsideText = () => elevationNeeds.getStore()?.outsideText === true;

/** What a change does to whose words an entry holds: new words from such a conversation make it somebody else's. */
const ownAfter = (patch) => (writtenAfterOutsideText() && ["title", "description", "location", "attendees", "conference", "links"].some((field) => patch?.[field]) ? { own: false } : {});

/**
 * Whether the account's person wrote a synchronized entry: made and organized by the account itself, with no guest
 * (their names and answers are theirs) and nobody else allowed to change it. An account that doesn't say: no.
 */
function accountWrote(event, addresses) {
  const mine = new Set(addresses.filter(Boolean).map((address) => String(address).toLowerCase()));
  const isMine = (self, address) => self === true || mine.has(String(address || "").toLowerCase());
  return event.othersWrite === false && isMine(event.creatorIsSelf, event.creatorEmail) && isMine(event.organizerIsSelf, event.organizerEmail)
    && !(event.attendees || []).some((guest) => !guest.isSelf);
}

export default class UnifiedCalendarService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.storage = new CalendarStorage(config);
    this.reminderEngine = null;
    this.contactResolver = null;
    this._syncTimer = null;
    this._isSyncing = false;
    this._appActive = false;
  }

  async initialize() {
    await this.storage.init();
    this.reminderEngine = new ReminderEngine(this.storage, this.appServer);
    this.reminderEngine.start();
    this.contactResolver = new ContactResolver(this.storage, this.appServer);

    // Listen to account changes from UserAccountService (§95, §96)
    if (this.appServer?.io) {
      this.appServer.io.on("user-accounts-changed", (accounts) => {
        this.syncAllAccounts().catch(() => {});
      });
    }

    this._startAdaptiveSync();
  }

  _startAdaptiveSync() {
    if (this._syncTimer) clearInterval(this._syncTimer);
    // Base polling: 5 minutes when active, 15 minutes default
    const intervalMs = this._appActive ? (5 * 60 * 1000) : (15 * 60 * 1000);
    const jitter = Math.floor((Math.random() - 0.5) * 60000); // +/- 30s jitter

    this._syncTimer = setInterval(() => {
      this.syncAllAccounts().catch(err => this.log.warn("Background sync note:", err.message));
    }, Math.max(30000, intervalMs + jitter));

    if (this._syncTimer.unref) this._syncTimer.unref();

    // Trigger initial sync after 5s startup stabilization
    this._initialSyncTimeout = setTimeout(() => {
      this.syncAllAccounts().catch(() => {});
    }, 5000);
    if (this._initialSyncTimeout.unref) this._initialSyncTimeout.unref();
  }

  destroy() {
    this.onServerStop();
  }

  async onServerStop() {
    if (this._syncTimer) {
      clearInterval(this._syncTimer);
      this._syncTimer = null;
    }
    if (this._initialSyncTimeout) {
      clearTimeout(this._initialSyncTimeout);
      this._initialSyncTimeout = null;
    }
    this.reminderEngine?.stop();
    await this.storage?.close?.();
  }

  setAppActive(active) {
    this._appActive = Boolean(active);
    this._startAdaptiveSync();
  }

  // --- CALENDAR MANAGEMENT ---

  async listCalendars(filter = {}) {
    return (await this.storage.getCalendars(filter)).map((calendar) => ({ ...calendar, guestNotices: this._guestNotices(calendar) }));
  }

  /** What a calendar's account does about guests ({choices, quietReachesGuests}), for the editor; null when nobody is told. */
  _guestNotices(calendar) {
    if (calendar.providerType === "local") return null;
    const notices = accountProviderRegistry.getProvider(calendar.providerType)?.guestNotices;
    return notices ? { choices: Object.keys(notices.choices), quietReachesGuests: notices.quietReachesGuests !== false } : null;
  }

  /**
   * Whether a write to this calendar reaches the guests of the event: never from a calendar kept on this computer, and not
   * when the person chose "none" and the account then really tells them nothing. An account that doesn't say, does.
   * @param {{calendarId?: string|null, notifyAttendees?: string|null}} change without a calendar: the default local one
   */
  async reachesGuests({ calendarId, notifyAttendees }) {
    if (!calendarId) return false;
    const calendar = await this.storage.getCalendar(calendarId);
    if (calendar?.providerType === "local") return false;
    const notices = calendar ? accountProviderRegistry.getProvider(calendar.providerType)?.guestNotices : null;
    return !(notifyAttendees === "none" && notices && Object.hasOwn(notices.choices, "none") && notices.quietReachesGuests === false);
  }

  async getCalendar(calendarId) {
    return this.storage.getCalendar(calendarId);
  }

  async createCalendar(data) {
    const cal = await this.storage.createCalendar(data);
    this._broadcast("calendar-calendars-changed", { calendarId: cal.id, action: "create" });
    return cal;
  }

  async updateCalendar(calendarId, patch) {
    const updated = await this.storage.updateCalendar(calendarId, patch);
    this._broadcast("calendar-calendars-changed", { calendarId, action: "update" });
    return updated;
  }

  async deleteCalendar(calendarId) {
    const res = await this.storage.deleteCalendar(calendarId);
    this._broadcast("calendar-calendars-changed", { calendarId, action: "delete" });
    return res;
  }

  // --- EVENT OCCURRENCE QUERIES ---

  /**
   * The calendars a query reads: the ones asked for (or all), less the hidden ones unless
   * includeHidden. Asking for a hidden calendar by id does not bring it back: hiding it is the
   * person's choice, and only Calendar's management views pass includeHidden.
   */
  async _queryCalendarIds(calendarIds = [], includeHidden = false) {
    const usable = (await this.storage.getCalendars()).filter((c) => includeHidden || calendarShown(c)).map((c) => c.id);
    if (!calendarIds?.length) return usable;
    const allowed = new Set(usable);
    return calendarIds.filter((id) => allowed.has(id));
  }

  /** Events a by-id or by-word lookup found, less those in hidden calendars unless includeHidden. */
  async _withoutHidden(events, includeHidden = false) {
    if (includeHidden) return events;
    const allowed = new Set(await this._queryCalendarIds([], false));
    return events.filter((e) => allowed.has(e.calendarId));
  }

  /** Writes (and so uploads) go only to a calendar the person can see; a hidden one stays untouched. */
  _assertWritable(calendar) {
    if (calendar && !calendarShown(calendar)) throw hiddenCalendarError(calendar);
  }

  async getOccurrences({ start, end, startDate, endDate, calendarIds = [], includeCancelled = false, includeHidden = false } = {}) {
    start = start || startDate;
    end = end || endDate;
    if (!start && !end) {
      const now = new Date();
      start = new Date(now.getFullYear(), now.getMonth(), 1).toISOString();
      end = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59).toISOString();
    } else if (start && !end) {
      const s = new Date(start);
      end = new Date(s.getFullYear(), s.getMonth() + 1, 0, 23, 59, 59).toISOString();
    } else if (!start && end) {
      const e = new Date(end);
      start = new Date(e.getFullYear(), e.getMonth(), 1, 0, 0, 0).toISOString();
    }

    const startUtc = new Date(start).toISOString();
    const endUtc = new Date(end).toISOString();

    // The calendars asked for (or all), less hidden ones unless includeHidden. The old filter
    // read only isVisible, so a calendar hidden in its account (isHidden) was still read.
    const activeCalendarIds = await this._queryCalendarIds(calendarIds, includeHidden);

    if (activeCalendarIds.length === 0) return [];

    // 1. Fetch single events and exceptions within range
    const singleEvents = await this.storage.getEventsInRange({
      startUtc,
      endUtc,
      calendarIds: activeCalendarIds,
      includeCancelled
    });

    // 2. Fetch recurring master events and expand occurrences on-demand
    const masters = await this.storage.getRecurringMasters(activeCalendarIds);
    const expandedOccurrences = [];

    for (const master of masters) {
      const exceptions = master.providerEventId ? await this.storage.getExceptionsForMaster(master.providerEventId) : [];
      const occs = RecurrenceEngine.expandMasterOccurrences(master, startUtc, endUtc, exceptions);
      expandedOccurrences.push(...occs);
    }

    // 3. Merge single events (excluding raw unexpanded recurring masters) and expanded occurrences
    const nonMasterSingles = singleEvents.filter(e => !e.isRecurringMaster);
    const all = [...nonMasterSingles, ...expandedOccurrences];

    // Only events of the calendars read (an exception row can name another calendar).
    const read = new Set(activeCalendarIds);
    const results = all.filter(e => read.has(e.calendarId));

    // Sort chronologically (all-day first, then start timestamp)
    results.sort((a, b) => {
      const aTime = a.allDay ? new Date(`${a.startDate}T00:00:00Z`).getTime() : new Date(a.startAtUtc).getTime();
      const bTime = b.allDay ? new Date(`${b.startDate}T00:00:00Z`).getTime() : new Date(b.startAtUtc).getTime();
      return aTime - bTime;
    });

    return results;
  }

  /** A stored event, or one still-existing occurrence of a series by its occurrence id; null when neither exists. */
  async getEvent(eventId) {
    const stored = await this.storage.getEvent(eventId);
    if (stored) return stored;
    return (await this._resolveOccurrence(eventId))?.occurrence ?? null;
  }

  /** { master, occurrence, key } for an occurrence id the series still produces, else null. */
  async _resolveOccurrence(eventId) {
    const match = OCCURRENCE_ID.exec(String(eventId ?? ""));
    if (!match) return null;
    const master = await this.storage.getEvent(match[1]);
    if (!master?.isRecurringMaster) return null;
    const key = match[2];
    const at = key.includes("T") ? key : `${key}T00:00:00.000Z`;
    const exceptions = master.providerEventId ? await this.storage.getExceptionsForMaster(master.providerEventId) : [];
    const occurrence = RecurrenceEngine.expandMasterOccurrences(master, at, at, exceptions).find(item => item.occurrenceId === eventId);
    return occurrence ? { master, occurrence, key } : null;
  }

  _seriesStartKey(master) {
    return master.allDay ? master.startDate : new Date(master.startAtUtc).toISOString();
  }

  /** The occurrence's own fields as a plain new event: no identity, provider link or series of its own. */
  _occurrenceBase(occurrence) {
    const { id, occurrenceId, masterEventId, isOccurrence, isException, providerEventId, providerEtag, icalUid, recurrence,
      isRecurringMaster, createdAt, updatedAt, deletedAt, localRevision, ...base } = occurrence;
    return base;
  }

  /**
   * Times in a series-scope patch describe the chosen occurrence, so the series moves by the same amount
   * (applying them to the master as-is would restart the series on that day and drop the earlier ones).
   */
  _seriesTimingPatch(master, occurrence, patch) {
    const timed = ["allDay", "startAtUtc", "endAtUtc", "startDate", "endDate"].some(key => patch[key] !== undefined && patch[key] !== null);
    if (!timed) return patch;
    const out = { ...patch };
    const wantsAllDay = patch.allDay !== undefined ? patch.allDay === true : Boolean(master.allDay);
    if (wantsAllDay !== Boolean(master.allDay)) throw occurrenceScopeError("Switch a repeating event between all-day and timed from its first event, or change only this event");
    if (wantsAllDay) {
      const delta = dayMs(patch.startDate) - dayMs(occurrence.startDate);
      const span = dayMs(patch.endDate) - dayMs(patch.startDate);
      const start = dayMs(master.startDate) + delta;
      Object.assign(out, { startDate: isoDay(start), endDate: isoDay(start + span) });
    } else {
      const delta = Date.parse(patch.startAtUtc) - Date.parse(occurrence.startAtUtc);
      const duration = Date.parse(patch.endAtUtc) - Date.parse(patch.startAtUtc);
      const start = Date.parse(master.startAtUtc) + delta;
      Object.assign(out, { startAtUtc: new Date(start).toISOString(), endAtUtc: new Date(start + duration).toISOString() });
    }
    return out;
  }

  /** The master's rule ended just before `key`; COUNT becomes UNTIL so the earlier instances stay exactly as they were. */
  _rulesEndingBefore(master, key) {
    const until = key.includes("T")
      ? new Date(Date.parse(key) - 1000).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "")
      : isoDay(dayMs(key) - DAY_MS).replace(/-/g, "");
    const rule = [master.recurrence?.rrule ?? master.recurrence].flat()[0] || "";
    return `${String(rule).replace(/;?(UNTIL|COUNT)=[^;]*/giu, "")};UNTIL=${until}`;
  }

  async _excludeOccurrence(master, key) {
    const recurrence = { ...(master.recurrence || {}) };
    recurrence.exdate = [...new Set([...(Array.isArray(recurrence.exdate) ? recurrence.exdate : []), key])].sort();
    return this.storage.updateEvent(master.id, { recurrence });
  }

  /** Remote series keep their exceptions at the provider; one-occurrence changes there are not implemented yet. */
  async _occurrenceTarget(resolved, scope) {
    const calendar = await this.storage.getCalendar(resolved.master.calendarId);
    this._assertWritable(calendar);
    if (calendar.providerType !== "local" && scope !== "series") {
      throw occurrenceScopeError("Changing one occurrence of a synced repeating event is not supported yet; change the whole series instead");
    }
    return calendar;
  }

  async _updateOccurrence(resolved, patch, scope, notifyAttendees) {
    const { master, occurrence, key } = resolved;
    await this._occurrenceTarget(resolved, scope);
    if (patch?.calendarId && patch.calendarId !== master.calendarId && scope !== "series") {
      throw occurrenceScopeError("Move the whole series to another calendar, not one occurrence");
    }
    const first = key === this._seriesStartKey(master);
    if (scope === "series" || (scope === "following" && first)) {
      const seriesPatch = this._seriesTimingPatch(master, occurrence, patch);
      if (seriesPatch.recurrence === undefined || sameRules(seriesPatch.recurrence?.rrule, master.recurrence?.rrule)) delete seriesPatch.recurrence;
      return this.updateEvent(master.id, seriesPatch, "series", notifyAttendees);
    }
    const exdates = Array.isArray(master.recurrence?.exdate) ? master.recurrence.exdate : [];
    let created;
    if (scope === "following") {
      const rule = [master.recurrence?.rrule ?? master.recurrence].flat()[0] || "";
      let nextRule = String(rule).replace(/;?(UNTIL|COUNT)=[^;]*/giu, "");
      const parsed = RecurrenceEngine.parseRRule(rule);
      if (parsed?.until) nextRule += `;UNTIL=${parsed.until}`;
      if (parsed?.count) {
        const before = RecurrenceEngine.expandMasterOccurrences({ ...master, recurrence: { rrule: [rule] } },
          master.allDay ? `${master.startDate}T00:00:00.000Z` : master.startAtUtc,
          new Date((key.includes("T") ? Date.parse(key) : dayMs(key)) - 1).toISOString()).length;
        nextRule += `;COUNT=${Math.max(1, parsed.count - before)}`;
      }
      const later = exdates.filter(item => item > key);
      const recurrence = patch.recurrence !== undefined ? patch.recurrence : { rrule: [nextRule], ...(later.length ? { exdate: later } : {}) };
      created = await this.storage.createEvent({ ...this._occurrenceBase(occurrence), ...patch, ...ownAfter(patch), recurrence, isRecurringMaster: undefined,
        calendarId: master.calendarId, syncState: "clean" });
      await this.storage.updateEvent(master.id, { recurrence: { ...master.recurrence, rrule: [this._rulesEndingBefore(master, key)], exdate: exdates.filter(item => item < key) } });
    } else {
      // This occurrence only: it leaves the series and becomes its own event.
      created = await this.storage.createEvent({ ...this._occurrenceBase(occurrence), ...patch, ...ownAfter(patch), recurrence: null, isRecurringMaster: false,
        calendarId: master.calendarId, syncState: "clean" });
      await this._excludeOccurrence(master, key);
    }
    this.reminderEngine?.reschedule().catch(() => {});
    this._broadcast("calendar-events-changed", { calendarIds: [master.calendarId], eventIds: [master.id, created.id] });
    return created;
  }

  async _deleteOccurrence(resolved, scope, notifyAttendees) {
    const { master, key, occurrence } = resolved;
    await this._occurrenceTarget(resolved, scope);
    if (scope === "series" || (scope === "following" && key === this._seriesStartKey(master))) {
      await this.deleteEvent(master.id, "series", notifyAttendees);
    } else {
      if (scope === "following") {
        const exdates = Array.isArray(master.recurrence?.exdate) ? master.recurrence.exdate : [];
        await this.storage.updateEvent(master.id, { recurrence: { ...master.recurrence, rrule: [this._rulesEndingBefore(master, key)], exdate: exdates.filter(item => item < key) } });
      } else {
        await this._excludeOccurrence(master, key);
      }
      this.reminderEngine?.reschedule().catch(() => {});
      this._broadcast("calendar-events-changed", { calendarIds: [master.calendarId], eventIds: [master.id, occurrence.occurrenceId] });
    }
    return { id: occurrence.occurrenceId, deleted: true };
  }

  async getUpcoming({ from = null, limit = 10, calendarIds = [], includeHidden = false }) {
    const startUtc = from ? new Date(from).toISOString() : new Date().toISOString();
    const endUtc = new Date(new Date(startUtc).getTime() + (30 * 24 * 60 * 60 * 1000)).toISOString();

    const occurrences = await this.getOccurrences({
      start: startUtc,
      end: endUtc,
      calendarIds,
      includeCancelled: false,
      includeHidden
    });

    return occurrences.slice(0, limit);
  }

  async getMonthMarkers({ year, month, calendarIds = [], includeHidden = false }) {
    const y = parseInt(year, 10);
    const m = parseInt(month, 10); // 1-indexed (1 = Jan, 12 = Dec)
    const startDate = new Date(Date.UTC(y, m - 1, 1, 0, 0, 0)).toISOString();
    const endDate = new Date(Date.UTC(y, m, 0, 23, 59, 59)).toISOString();

    const occurrences = await this.getOccurrences({
      start: startDate,
      end: endDate,
      calendarIds,
      includeCancelled: false,
      includeHidden
    });

    const markers = {};
    for (const occ of occurrences) {
      const dateKey = occ.allDay ? occ.startDate : occ.startAtUtc.slice(0, 10);
      if (!markers[dateKey]) {
        markers[dateKey] = { count: 0, busy: false, events: [] };
      }
      markers[dateKey].count++;
      if (occ.availability !== "free" && occ.status !== "cancelled" && occ.userResponse !== "declined") {
        markers[dateKey].busy = true;
      }
      markers[dateKey].events.push({
        id: occ.occurrenceId || occ.id,
        title: occ.title,
        own: occ.own,
        color: occ.color || "#3b82f6",
        startAtUtc: occ.startAtUtc,
        allDay: occ.allDay
      });
    }

    return markers;
  }

  async getUpcomingForContact(contactId, limit = 10, { includeHidden = false } = {}) {
    const hidden = !includeHidden && (await this.storage.getCalendars()).some((c) => !calendarShown(c));
    const rawEvents = await this.storage.getEventsForContact(contactId, hidden ? Math.max(limit * 5, 100) : limit);
    return (await this._withoutHidden(rawEvents, includeHidden)).slice(0, limit);
  }

  async getUpcomingForContacts(contactIds = [], limit = 10, options = {}) {
    const results = {};
    for (const cId of contactIds) {
      results[cId] = await this.getUpcomingForContact(cId, limit, options);
    }
    return results;
  }

  async getFreeBusy({ start, end, calendarIds = [], includeHidden = false }) {
    const occurrences = await this.getOccurrences({
      start,
      end,
      calendarIds,
      includeCancelled: false,
      includeHidden
    });

    const busySlots = [];
    for (const occ of occurrences) {
      if (occ.availability !== "free" && occ.status !== "cancelled" && occ.userResponse !== "declined") {
        busySlots.push({
          start: occ.allDay ? `${occ.startDate}T00:00:00Z` : occ.startAtUtc,
          end: occ.allDay ? `${occ.endDate}T23:59:59Z` : occ.endAtUtc,
          title: occ.title,
          own: occ.own,
          calendarId: occ.calendarId
        });
      }
    }

    return {
      start,
      end,
      busy: busySlots
    };
  }

  async searchEvents(query, limit = 50, { includeHidden = false } = {}) {
    const hidden = !includeHidden && (await this.storage.getCalendars()).some((c) => !calendarShown(c));
    const found = await this.storage.searchEvents(query, hidden ? Math.max(limit * 5, 200) : limit);
    return (await this._withoutHidden(found, includeHidden)).slice(0, limit);
  }

  async getEvents({ startDate, endDate, calendarIds = [], includeHidden = false } = {}) {
    if (!this.storage.db?.sqlite) await this.storage.init();
    return this.getOccurrences({ start: startDate, end: endDate, calendarIds, includeHidden });
  }

  async ingestRawEvent(accountId, rawEvent) {
    if (!this.storage.db?.sqlite) await this.storage.init();
    let calendar = (await this.storage.getCalendars()).find(c => c.accountId === accountId);
    if (!calendar) {
      calendar = await this.storage.createCalendar({
        accountId,
        providerType: "google",
        name: "Primary Calendar",
        isPrimary: true
      });
    }
    const startAtUtc = rawEvent.start ? new Date(rawEvent.start).toISOString() : new Date().toISOString();
    const endAtUtc = rawEvent.end ? new Date(rawEvent.end).toISOString() : new Date(Date.now() + 3600000).toISOString();
    return this.storage.createEvent({
      calendarId: calendar.id,
      providerEventId: rawEvent.id,
      title: rawEvent.title,
      description: rawEvent.description || "",
      location: rawEvent.location || "",
      startAtUtc,
      endAtUtc,
      allDay: Boolean(rawEvent.allDay),
      syncState: "clean"
    });
  }

  // --- MUTATIONS & OFFLINE QUEUE ---

  /**
   * A new entry. `own`: the words in it are the person's. Entries of an imported file are not, nor is what the
   * Assistant writes in a conversation that holds somebody else's text.
   */
  async createEvent(eventData, { own = !writtenAfterOutsideText() } = {}) {
    let targetCalendarId = eventData.calendarId;
    if (!targetCalendarId) {
      const defaultCal = await this.storage.ensureDefaultLocalCalendar();
      targetCalendarId = defaultCal.id;
    }

    const calendar = await this.storage.getCalendar(targetCalendarId);
    if (!calendar) throw new Error(`Calendar not found: ${targetCalendarId}`);
    this._assertWritable(calendar);

    const syncState = calendar.providerType === "local" ? "clean" : "pending_create";
    const created = await this.storage.createEvent({
      ...eventData,
      calendarId: targetCalendarId,
      own,
      syncState
    });

    // Enqueue remote mutation if provider calendar
    if (calendar.providerType !== "local") {
      await this.storage.enqueueMutation({
        eventId: created.id,
        calendarId: targetCalendarId,
        operation: "create",
        scope: "event",
        payload: eventData,
        notifyAttendees: eventData.notifyAttendees || "default"
      });
      // Fire async upload immediately
      this._processMutationQueue().catch(() => {});
    }

    this.reminderEngine?.reschedule().catch(() => {});
    this._broadcast("calendar-events-changed", {
      calendarIds: [targetCalendarId],
      eventIds: [created.id],
      rangeHint: { start: created.startAtUtc || created.startDate, end: created.endAtUtc || created.endDate }
    });

    return created;
  }

  async updateEvent(eventId, patch, scope = "event", notifyAttendees = "default") {
    scope ||= "event";
    const existing = await this.storage.getEvent(eventId);
    if (!existing) {
      // One occurrence of a series, named by its occurrence id: the scope decides what changes.
      const resolved = await this._resolveOccurrence(eventId);
      if (resolved) return this._updateOccurrence(resolved, patch || {}, scope, notifyAttendees);
      throw new Error(`Event not found: ${eventId}`);
    }
    assertScopeNamed(existing, scope, patch?.targetOccurrenceStartUtc);
    // Restating the same rule keeps the occurrences removed from it.
    if (patch?.recurrence && Array.isArray(existing.recurrence?.exdate) && patch.recurrence.exdate === undefined && sameRules(patch.recurrence.rrule, existing.recurrence.rrule)) {
      patch = { ...patch, recurrence: { ...patch.recurrence, exdate: existing.recurrence.exdate } };
    }

    const calendar = await this.storage.getCalendar(existing.calendarId);
    this._assertWritable(calendar);
    if (patch?.calendarId && patch.calendarId !== existing.calendarId) this._assertWritable(await this.storage.getCalendar(patch.calendarId));

    // 1. Recurrence Scope Handling
    if (scope === "following" && existing.isRecurringMaster) {
      const splitResult = RecurrenceEngine.splitSeriesForFollowing(existing, patch.targetOccurrenceStartUtc || patch.startAtUtc, patch);
      if (splitResult) {
        await this.storage.updateEvent(existing.id, splitResult.shortenedMasterPatch);
        const newMaster = await this.storage.createEvent({
          ...splitResult.newMasterData,
          ...ownAfter(patch),
          calendarId: existing.calendarId,
          syncState: calendar?.providerType === "local" ? "clean" : "pending_create"
        });

        if (calendar?.providerType !== "local") {
          await this.storage.enqueueMutation({
            eventId: existing.id,
            calendarId: existing.calendarId,
            operation: "update",
            scope: "following",
            payload: patch,
            baseProviderEtag: existing.providerEtag,
            baseSnapshot: existing,
            notifyAttendees
          });
          this._processMutationQueue().catch(() => {});
        }

        this.reminderEngine?.reschedule().catch(() => {});
        this._broadcast("calendar-events-changed", { calendarIds: [existing.calendarId], eventIds: [existing.id, newMaster.id] });
        return newMaster;
      }
    }

    // 2. Standard Update
    const syncState = calendar?.providerType === "local" ? "clean" : "pending_update";
    const updated = await this.storage.updateEvent(eventId, {
      ...patch,
      ...ownAfter(patch),
      syncState
    });

    if (calendar?.providerType !== "local") {
      await this.storage.enqueueMutation({
        eventId,
        calendarId: existing.calendarId,
        operation: "update",
        scope,
        payload: patch,
        baseProviderEtag: existing.providerEtag,
        baseSnapshot: existing,
        notifyAttendees
      });
      this._processMutationQueue().catch(() => {});
    }

    this.reminderEngine?.reschedule().catch(() => {});
    this._broadcast("calendar-events-changed", {
      calendarIds: [existing.calendarId],
      eventIds: [eventId],
      rangeHint: { start: updated.startAtUtc || updated.startDate, end: updated.endAtUtc || updated.endDate }
    });

    return updated;
  }

  async deleteEvent(eventId, scope = "event", notifyAttendees = "default") {
    const existing = await this.storage.getEvent(eventId);
    if (!existing) {
      const resolved = await this._resolveOccurrence(eventId);
      if (resolved) return this._deleteOccurrence(resolved, scope, notifyAttendees);
      return { id: eventId, deleted: false };
    }
    assertScopeNamed(existing, scope);

    const calendar = await this.storage.getCalendar(existing.calendarId);
    this._assertWritable(calendar);

    if (calendar?.providerType === "local") {
      await this.storage.deleteEvent(eventId, true);
    } else {
      await this.storage.deleteEvent(eventId, false); // Soft delete pending remote deletion
      await this.storage.enqueueMutation({
        eventId,
        calendarId: existing.calendarId,
        operation: "delete",
        scope,
        payload: { providerEventId: existing.providerEventId },
        baseProviderEtag: existing.providerEtag,
        notifyAttendees
      });
      this._processMutationQueue().catch(() => {});
    }

    this.reminderEngine?.reschedule().catch(() => {});
    this._broadcast("calendar-events-changed", {
      calendarIds: [existing.calendarId],
      eventIds: [eventId]
    });

    return { id: eventId, deleted: true };
  }

  async respondToEvent(eventId, response) {
    const existing = await this.storage.getEvent(eventId);
    if (!existing) throw new Error(`Event not found: ${eventId}`);

    const calendar = await this.storage.getCalendar(existing.calendarId);
    this._assertWritable(calendar);
    await this.storage.updateEvent(eventId, { userResponse: response });

    if (calendar?.providerType !== "local" && existing.providerEventId) {
      await this.storage.enqueueMutation({
        eventId,
        calendarId: existing.calendarId,
        operation: "respond",
        payload: { response, providerEventId: existing.providerEventId }
      });
      this._processMutationQueue().catch(() => {});
    }

    this._broadcast("calendar-events-changed", { calendarIds: [existing.calendarId], eventIds: [eventId] });
    return this.storage.getEvent(eventId);
  }

  /**
   * Synchronize every enabled account (docs/usage.md, Synchronization honesty). Resolves to
   * { ok, coalesced, accounts: [{ accountId, ok, error }] }: ok only when the upload queue and every
   * account synchronized. One failing account never stops the others. A call made while a sync runs
   * joins it and is marked coalesced instead of claiming a fresh sync.
   */
  syncAllAccounts() {
    if (this._syncPromise) return this._syncPromise.then(result => ({ ...result, coalesced: true }));
    this._syncPromise = this._runAccountSync().finally(() => { this._syncPromise = null; });
    return this._syncPromise;
  }

  async _runAccountSync() {
    this._isSyncing = true;
    this._broadcast("calendar-sync-state-changed", { isSyncing: true });
    const accounts = [];
    const reason = err => String(err?.message || err || "failed").slice(0, 200);
    let ok = true;
    try {
      // 1. Upload pending offline mutations first (§48)
      try { await this._processMutationQueue(); } catch (err) { ok = false; accounts.push({ accountId: "upload-queue", ok: false, error: reason(err) }); }

      // 2. Fetch remote updates for all accounts (§44)
      const userAccountService = await this.appServer?.getService?.("UserAccountService");
      const list = (await Promise.resolve(userAccountService?.listAccounts?.())) || [];

      for (const account of list) {
        const isCalendarEnabled = account.services?.calendar?.enabled ?? true;
        if (!isCalendarEnabled || account.status === "paused") continue;

        const provider = accountProviderRegistry.getProvider(account.providerId);
        if (!(provider?.fetchCalendars && provider?.fetchCalendarEvents)) continue;
        try {
          await this._syncAccountCalendars(account, provider);
          accounts.push({ accountId: String(account.id), ok: true, error: null });
        } catch (err) {
          ok = false;
          this.log.warn("Calendar account sync failed", { accountId: account.id, message: reason(err) });
          accounts.push({ accountId: String(account.id), ok: false, error: reason(err) });
        }
      }
    } catch (err) {
      ok = false;
      this.log.warn("Sync accounts error:", err);
      accounts.push({ accountId: "accounts", ok: false, error: reason(err) });
    } finally {
      this._isSyncing = false;
      this._broadcast("calendar-sync-state-changed", { isSyncing: false, lastSyncAt: new Date().toISOString() });
    }
    return { ok, coalesced: false, accounts: accounts.slice(0, 32) };
  }

  async _syncAccountCalendars(account, provider) {
    const userAccountService = await this.appServer?.getService?.("UserAccountService");
    const credentials = await userAccountService.getCredentials(account.id);
    if (!credentials) throw new Error("No credentials for this account; sign in to it again");

    const onTokenRefreshed = async (renewed) => {
      await userAccountService.storeCredentials(account.id, renewed);
    };

    // 1. Sync CalendarList
    let remoteCalendars = [];
    try {
      remoteCalendars = await provider.fetchCalendars(credentials, onTokenRefreshed);
    } catch (err) {
      this.log.warn(`Failed to list calendars for account ${account.id}:`, err.message);
      throw new Error(`Could not list calendars: ${err.message}`);
    }

    const failed = [];

    for (const rCal of remoteCalendars) {
      let localCal = await this.storage.getCalendarByProviderId(account.id, account.providerId, rCal.providerCalendarId);
      if (!localCal) {
        localCal = await this.storage.createCalendar({
          accountId: account.id,
          providerType: account.providerId,
          providerCalendarId: rCal.providerCalendarId,
          name: rCal.name,
          description: rCal.description,
          timezone: rCal.timezone,
          color: rCal.color,
          foregroundColor: rCal.foregroundColor,
          isPrimary: rCal.isPrimary,
          isVisible: rCal.isVisible,
          isHidden: rCal.isHidden,
          accessRole: rCal.accessRole,
          capabilities: rCal.capabilities,
          syncState: "healthy"
        });
      } else {
        await this.storage.updateCalendar(localCal.id, {
          name: rCal.name,
          accessRole: rCal.accessRole,
          capabilities: rCal.capabilities
        });
      }

      // 2. Sync Events for this calendar; one failing calendar doesn't stop the others.
      try {
        await this._syncCalendarEvents(account, provider, localCal, credentials, onTokenRefreshed);
      } catch (err) {
        failed.push(`${rCal.name || rCal.providerCalendarId}: ${err.message}`);
      }
    }
    if (failed.length) throw new Error(`Some calendars did not sync (${failed.join("; ")})`.slice(0, 300));
  }

  async _syncCalendarEvents(account, provider, calendar, credentials, onTokenRefreshed) {
    let syncCursor = calendar.stableSyncToken;
    let hasMorePages = true;
    let newSyncToken = null;

    try {
      while (hasMorePages) {
        const delta = await provider.fetchCalendarEvents(credentials, calendar.providerCalendarId, syncCursor, onTokenRefreshed);

        // Process batch of remote events. Sequentially awaited (not a single
        // AsyncSqliteDatabase.batch()) -- each iteration branches into
        // getEventByProviderId/deleteEvent/updateEvent/createEvent, which is
        // JS control flow, not a flat list of SQL statements; the worker
        // thread still serializes every call, so this stays non-blocking.
        for (const event of delta.events) {
          const existing = await this.storage.getEventByProviderId(calendar.id, event.providerEventId);
          // An entry once known as somebody else's stays so: the account only knows who saved it there.
          const rEvent = { ...event, own: existing?.own !== false && accountWrote(event, [account.email, credentials?.email]) };
          if (existing) {
            if (rEvent.status === "cancelled" || rEvent.deletedAt) {
              await this.storage.deleteEvent(existing.id, true);
            } else {
              // If local event has pending update, check 3-way conflict (§49)
              if (existing.syncState === "pending_update") {
                await this._detectConflict(existing, rEvent);
              } else {
                await this.storage.updateEvent(existing.id, { ...rEvent, calendarId: calendar.id, syncState: "clean" });
              }
            }
          } else if (rEvent.status !== "cancelled" && !rEvent.deletedAt) {
            await this.storage.createEvent({ ...rEvent, calendarId: calendar.id, syncState: "clean" });
          }
        }

        if (delta.nextPageToken) {
          syncCursor = delta.nextPageToken;
        } else {
          hasMorePages = false;
          newSyncToken = delta.nextSyncToken;
        }
      }

      if (newSyncToken) {
        await this.storage.updateCalendar(calendar.id, {
          stableSyncToken: newSyncToken,
          lastSyncAt: new Date().toISOString(),
          lastSuccessAt: new Date().toISOString(),
          syncState: "healthy"
        });
      }
    } catch (err) {
      this.log.warn(`Error syncing calendar events ${calendar.name}:`, err.message);
      await this.storage.updateCalendar(calendar.id, { lastError: err.message, syncState: "error" });
      throw err;
    }
  }

  async _processMutationQueue() {
    const mutations = await this.storage.getPendingMutations(15);
    if (mutations.length === 0) return;

    const userAccountService = await this.appServer?.getService?.("UserAccountService");

    for (const mut of mutations) {
      const calendar = await this.storage.getCalendar(mut.calendarId);
      if (!calendar || !calendar.accountId) {
        await this.storage.deleteMutation(mut.id);
        continue;
      }
      // Nothing is uploaded to a hidden calendar; a change queued before it was hidden waits.
      if (!calendarShown(calendar)) continue;

      const account = userAccountService?.getAccount?.(calendar.accountId);
      const provider = account ? accountProviderRegistry.getProvider(account.providerId) : null;
      if (!provider) continue;

      const credentials = await userAccountService.getCredentials(calendar.accountId);
      if (!credentials) continue;

      const onTokenRefreshed = async (renewed) => userAccountService.storeCredentials(calendar.accountId, renewed);
      // The person's choice about mailing the guests, and the guests their change was made on.
      const told = { notifyAttendees: mut.notifyAttendees, guestsBefore: mut.baseSnapshot?.attendees ?? null };

      try {
        if (mut.operation === "create") {
          const localEvent = await this.storage.getEvent(mut.eventId);
          if (localEvent) {
            const remoteEvent = await provider.createCalendarEvent(credentials, calendar.providerCalendarId, localEvent, onTokenRefreshed, told);
            await this.storage.updateEvent(localEvent.id, {
              providerEventId: remoteEvent.providerEventId,
              providerEtag: remoteEvent.providerEtag,
              syncState: "clean"
            });
          }
        } else if (mut.operation === "update") {
          const localEvent = await this.storage.getEvent(mut.eventId);
          if (localEvent && localEvent.providerEventId) {
            const remoteEvent = await provider.updateCalendarEvent(credentials, calendar.providerCalendarId, localEvent.providerEventId, mut.payload, mut.scope, onTokenRefreshed, told);
            await this.storage.updateEvent(localEvent.id, {
              providerEtag: remoteEvent.providerEtag,
              syncState: "clean"
            });
          }
        } else if (mut.operation === "delete") {
          if (mut.payload?.providerEventId) {
            await provider.deleteCalendarEvent(credentials, calendar.providerCalendarId, mut.payload.providerEventId, onTokenRefreshed, told);
          }
          await this.storage.deleteEvent(mut.eventId, true);
        } else if (mut.operation === "respond") {
          if (mut.payload?.providerEventId && mut.payload?.response) {
            await provider.respondCalendarEvent(credentials, calendar.providerCalendarId, mut.payload.providerEventId, mut.payload.response, onTokenRefreshed);
          }
        }

        await this.storage.deleteMutation(mut.id);
      } catch (err) {
        this.log.warn(`Mutation ${mut.id} failed:`, err.message);
        await this.storage.updateMutation(mut.id, {
          attemptCount: mut.attemptCount + 1,
          lastError: err.message,
          state: mut.attemptCount >= 5 ? "failed" : "retry"
        });
      }
    }
  }

  async _detectConflict(localEvent, remoteEvent) {
    const conflictingFields = [];
    if (localEvent.title !== remoteEvent.title) conflictingFields.push("title");
    if (localEvent.location !== remoteEvent.location) conflictingFields.push("location");
    if (localEvent.startAtUtc !== remoteEvent.startAtUtc) conflictingFields.push("startAtUtc");
    if (localEvent.endAtUtc !== remoteEvent.endAtUtc) conflictingFields.push("endAtUtc");
    if (localEvent.description !== remoteEvent.description) conflictingFields.push("description");

    if (conflictingFields.length > 0) {
      const conflictId = await this.storage.recordConflict({
        eventId: localEvent.id,
        mutationId: "pending",
        base: localEvent,
        local: localEvent,
        remote: remoteEvent,
        conflictingFields
      });
      await this.storage.updateEvent(localEvent.id, { syncState: "conflict" });
      this._broadcast("calendar-conflict", { conflictId, eventId: localEvent.id });
    } else {
      // Clean non-overlapping merge
      await this.storage.updateEvent(localEvent.id, { ...remoteEvent, syncState: "clean" });
    }
  }

  async resolveConflict(conflictId, resolution, manualPayload = null) {
    const conflicts = await this.storage.getConflicts("unresolved");
    const conflict = conflicts.find(c => c.id === conflictId);
    if (!conflict) throw new Error(`Conflict not found: ${conflictId}`);

    if (resolution === "local") {
      await this.storage.updateEvent(conflict.eventId, { syncState: "pending_update" });
      this._processMutationQueue().catch(() => {});
    } else if (resolution === "remote") {
      await this.storage.updateEvent(conflict.eventId, { ...conflict.remote, syncState: "clean" });
    } else if (resolution === "manual" && manualPayload) {
      await this.storage.updateEvent(conflict.eventId, { ...manualPayload, syncState: "pending_update" });
      this._processMutationQueue().catch(() => {});
    }

    await this.storage.resolveConflict(conflictId, resolution, manualPayload);
    this._broadcast("calendar-events-changed", { eventIds: [conflict.eventId] });
  }

  // --- ICS IMPORT & EXPORT ---

  async importIcs(icsContent, targetCalendarId) {
    const parsedEvents = IcsParserSerializer.parseIcs(icsContent);
    if (parsedEvents.length === 0) return { count: 0, events: [] };

    let calId = targetCalendarId;
    if (!calId) {
      const defaultCal = await this.storage.ensureDefaultLocalCalendar();
      calId = defaultCal.id;
    }

    const created = [];
    for (const evt of parsedEvents) {
      // Keeping a copy of somebody's file invites nobody again.
      created.push(await this.createEvent({ ...evt, calendarId: calId, notifyAttendees: "none" }, { own: false }));
    }
    return { count: created.length, events: created };
  }

  async exportIcs({ eventId = null, calendarId = null } = {}) {
    if (eventId) {
      const evt = await this.storage.getEvent(eventId);
      if (!evt) throw new Error(`Event not found: ${eventId}`);
      const cal = await this.storage.getCalendar(evt.calendarId);
      return IcsParserSerializer.serializeIcs(evt, cal);
    }
    if (calendarId) {
      const cal = await this.storage.getCalendar(calendarId);
      if (!cal) throw new Error(`Calendar not found: ${calendarId}`);
      const events = await this.storage.getEventsInRange({ calendarIds: [calendarId] });
      return IcsParserSerializer.serializeIcs(events, cal);
    }
    const allEvents = await this.storage.getEventsInRange();
    return IcsParserSerializer.serializeIcs(allEvents);
  }

  _broadcast(eventName, payload) {
    if (this.appServer?.broadcast) {
      this.appServer.broadcast(eventName, payload);
    }
  }
}
