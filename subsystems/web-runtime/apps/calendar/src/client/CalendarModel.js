import { contractError } from "@appmage/app-sdk";
import { waitingToOpenText } from "@appmage/app-sdk/waiting-to-open";
import { CALENDAR_VIEWS, calendarShown, calendarWritable } from "./CalendarStateStore.js";
import { inSeries } from "./dates.js";
import { ruleParts } from "./repeat-text.js";

export const RECURRENCES = ["none", "daily", "weekdays", "weekly", "monthly", "yearly"];
export const SCOPES = ["event", "following", "series"];
export const NOTIFY = ["default", "all", "external_only", "none"];
const CONTROL = /[\u0000-\u001f\u007f]/u;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const text = (value, max) => String(value ?? "").slice(0, max);
const ms = value => { const time = new Date(value).getTime(); return Number.isFinite(time) ? time : null; };
/**
 * Calendar domain: the ONE place Calendar operations are validated and executed. Header, sidebar, views, editor, dialogs and the
 * agent contract all call these methods through the shared command executor. Every mutation is confirmed by reading the event
 * back through the owning CalendarRpc by stable event id, never from the optimistic occurrence cache.
 *
 * Writes to remote (provider) calendars are queued for upload,, and the account mails the attendees as `notifyAttendees` says
 * (none unless given). They require an explicit `acknowledgeRemoteWrite`, and results carry the local sync state: remote delivery is never claimed as verified.
 */
const reminder = (minutesBefore) => ({ method: "os_notification", minutesBefore, providerManaged: false });
export class CalendarModel {
  constructor({ store, isLive }) {
    this.store = store;
    this.isLive = isLive || (() => true);
    this.listeners = new Set();
    this.unsubscribeStore = store.subscribe(() => this.notify());
  }
  dispose() { this.unsubscribeStore?.(); this.listeners.clear(); }
  subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  notify() { for (const listener of [...this.listeners]) { try { listener(); } catch { /* observer failure cannot corrupt the model */ } } }
  get state() { return this.store.state; }
  get alive() { return this.isLive() && !this.store.disposed; }
  get ready() { return this.alive && this.state.loaded === true && !this.state.waiting; }
  rpc(method, params) { return this.store.rpc(method, params); }
  live() {
    if (!this.alive) throw contractError("STALE_TARGET", "The Calendar window changed or was closed");
    if (!this.state.loaded) throw contractError("TARGET_NOT_READY", "Calendar is still loading");
    if (this.state.waiting) {
      const { title, lines } = waitingToOpenText(this.state.waiting, (key, values = {}) => key.replace(/\{(\w+)\}/gu, (all, name) => values[name] ?? all));
      throw contractError("TARGET_NOT_READY", `${title}. ${lines.join(" ")}`);
    }
    return this.store;
  }
  isoDate(date) {
    const d = new Date(date);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }
  calendar(calendarId) {
    const calendar = this.state.calendars.find(item => item.id === calendarId);
    if (!calendar) throw contractError("TARGET_NOT_FOUND", "No such calendar");
    return calendar;
  }
  /** Bounded, content-free projection. Event titles and details come only from explicit list/read queries. */
  snapshot() {
    if (!this.alive) return { ready: false };
    const state = this.state;
    return {
      ready: state.loaded === true && !state.waiting,
      waiting: state.waiting ? { reason: state.waiting.reason ?? null, neededBytes: state.waiting.neededBytes ?? null, freeBytes: state.waiting.freeBytes ?? null } : null,
      loading: state.isLoading === true,
      view: CALENDAR_VIEWS.includes(state.activeView) ? state.activeView : "month",
      date: this.isoDate(state.currentDate),
      firstDayOfWeek: state.firstDayOfWeek === 0 ? 0 : 1,
      use24h: state.use24h !== false,
      defaultCalendarId: text(this.store.getDefaultCalendarId(), 128),
      defaultDurationMinutes: state.defaultDurationMinutes ?? 60, defaultReminderMinutes: state.defaultReminderMinutes === undefined ? 10 : state.defaultReminderMinutes,
      refresh: { at: state.lastRefresh?.at ?? null, ok: state.lastRefresh?.ok ?? null, error: state.lastRefresh?.error ? text(state.lastRefresh.error, 200) : null },
      sync: { syncing: state.isSyncing === true, lastSyncAt: state.lastSyncAt ? text(state.lastSyncAt, 40) : null },
      search: { active: state.isSearching === true, failed: state.searchFailed === true, queryLength: String(state.searchQuery ?? "").length, resultCount: state.searchResults.length },
      counts: { occurrences: state.occurrences.length, calendars: state.calendars.length },
      selectedOccurrenceId: state.selectedOccurrenceId ? text(state.selectedOccurrenceId, 160) : null,
      calendars: state.calendars.slice(0, 64).map(calendar => ({
        id: text(calendar.id, 128), name: text(calendar.name, 128), providerType: text(calendar.providerType, 32), remote: calendar.providerType !== "local",
        visible: state.visibleCalendarIds.has(calendar.id), writable: calendar.capabilities?.create !== false, primary: calendar.isPrimary === true
      }))
    };
  }
  occurrences({ limit = 50, offset = 0 } = {}) {
    const all = this.state.occurrences;
    const rows = all.slice(offset, offset + limit).map(item => ({
      id: text(item.occurrenceId || item.id, 160), eventId: text(item.id, 128), title: text(item.title, 128), own: item.own === true, allDay: item.allDay === true,
      start: text(item.allDay ? item.startDate : item.startAtUtc, 40), end: text(item.allDay ? item.endDate : item.endAtUtc, 40),
      calendarId: text(item.calendarId, 128), recurring: inSeries(item), attendeeCount: (item.attendees || []).length
    }));
    return { total: all.length, offset, returned: rows.length, truncated: offset + rows.length < all.length, rows };
  }
  summary(event) {
    return {
      id: text(event.id, 128), calendarId: text(event.calendarId, 128), title: text(event.title, 256), own: event.own === true, description: text(event.description, 1024), location: text(event.location, 256),
      allDay: event.allDay === true, start: text(event.allDay ? event.startDate : event.startAtUtc, 40), end: text(event.allDay ? event.endDate : event.endAtUtc, 40),
      recurrence: event.recurrence?.rrule?.[0] ? text(event.recurrence.rrule[0], 128) : null, hasConference: Boolean(event.conference?.joinUrl),
      attendees: (event.attendees || []).slice(0, 50).map(attendee => ({ responseStatus: text(attendee.responseStatus || "needs_action", 24), hasName: Boolean(attendee.displayName) })),
      syncState: text(event.syncState, 32)
    };
  }
  async fetchEvent(eventId) {
    // The owning service returns null for absence. Transport/storage failures
    // are not evidence of absence and must reach execution/verification.
    return this.rpc("CalendarRpc.getEvent", { eventId });
  }
  async requireEvent(eventId) {
    const event = await this.fetchEvent(eventId);
    if (!event?.id) throw contractError("TARGET_NOT_FOUND", "No such event");
    return event;
  }
  async refreshOk(label) {
    if (this.state.lastRefresh?.ok === false) throw contractError("CONTROL_NOT_ACTIONABLE", `Calendar could not refresh after ${label}: ${this.state.lastRefresh.error}`);
  }
  // ---- navigation -------------------------------------------------------------------------------------------------------------
  async setView({ view }) {
    const store = this.live();
    await store.setView(view);
    await this.refreshOk("changing view");
    return { view: store.state.activeView };
  }
  async setDate({ date }) {
    const store = this.live();
    if (!DATE.test(date) || !Number.isFinite(ms(`${date}T12:00:00`))) throw contractError("INVALID_COMMAND_INPUT", "date must be a real YYYY-MM-DD date");
    await store.setDate(new Date(`${date}T12:00:00`));
    await this.refreshOk("changing date");
    return { date: this.isoDate(store.state.currentDate) };
  }
  async navigate({ direction }) {
    const store = this.live();
    if (direction === "today") await store.navigateToday();
    else if (direction === "previous") await store.navigatePrevious();
    else await store.navigateNext();
    await this.refreshOk("navigating");
    return { date: this.isoDate(store.state.currentDate), view: store.state.activeView };
  }
  async setVisibility({ calendarId, visible }) {
    const store = this.live();
    this.calendar(calendarId);
    if (store.state.visibleCalendarIds.has(calendarId) !== visible) await store.toggleCalendarVisibility(calendarId);
    await this.refreshOk("changing visibility");
    return { calendarId, visible: store.state.visibleCalendarIds.has(calendarId) };
  }
  async setSearch({ query }) {
    const store = this.live();
    if (CONTROL.test(query)) throw contractError("INVALID_COMMAND_INPUT", "Search text must be printable");
    const { results, latest } = await store.search(query);
    if (!results) throw contractError("CONTROL_NOT_ACTIONABLE", "The search didn't work.");
    return { query, resultCount: results.length, ...(latest ? {} : { replaced: true }) };
  }
  async focusEvent({ eventId }) {
    const store = this.live();
    const event = await this.requireEvent(eventId);
    await store.setDate(new Date(event.startAtUtc || `${event.startDate}T12:00:00`));
    store.selectOccurrence(event);
    return { eventId, date: this.isoDate(store.state.currentDate) };
  }
  async setSettings(patch) {
    const store = this.live();
    if (!Object.keys(patch).length) throw contractError("INVALID_COMMAND_INPUT", "Provide at least one setting");
    if (patch.defaultCalendarId !== undefined) {
      const calendar = this.calendar(patch.defaultCalendarId);
      if (calendar.capabilities?.create === false) throw contractError("CONTROL_NOT_ACTIONABLE", "That calendar is read-only");
      if (!calendarShown(calendar)) throw contractError("CONTROL_NOT_ACTIONABLE", "That calendar is hidden; it cannot be the default");
    }
    if (patch.noDefaultReminder === true && patch.defaultReminderMinutes !== undefined) throw contractError("INVALID_COMMAND_INPUT", "Give defaultReminderMinutes or noDefaultReminder, not both");
    store.applySettings(patch);
    if (patch.view !== undefined) await store.refreshOccurrences();
    return { applied: patch };
  }
  // ---- event writes -----------------------------------------------------------------------------------------------------------
  /** Remote writes need an explicit acknowledgement; the account mails the attendees only when asked to (notifyAttendees). */
  writeTarget(calendarId, { acknowledgeRemoteWrite, attendees, notifyAttendees }) {
    const calendar = this.calendar(calendarId);
    if (calendar.capabilities?.create === false) throw contractError("CONTROL_NOT_ACTIONABLE", "That calendar is read-only");
    if (!calendarShown(calendar)) throw contractError("CONTROL_NOT_ACTIONABLE", "That calendar is hidden; show it again before adding or changing its events");
    if (calendar.providerType !== "local" && acknowledgeRemoteWrite !== true) {
      throw contractError("CONTROL_NOT_ACTIONABLE", "This calendar syncs to a remote account; pass acknowledgeRemoteWrite: true to queue the change for upload");
    }
    return { calendar, notifyAttendees: notifyAttendees ?? "none", hasAttendees: (attendees || []).length > 0 };
  }
  timing(input, { required }) {
    const out = {};
    const hasStart = input.start !== undefined;
    const hasEnd = input.end !== undefined;
    if (required && (!hasStart || !hasEnd)) throw contractError("INVALID_COMMAND_INPUT", "start and end are required");
    if (hasStart !== hasEnd) throw contractError("INVALID_COMMAND_INPUT", "Provide start and end together");
    if (input.allDay !== undefined && !hasStart) throw contractError("INVALID_COMMAND_INPUT", "allDay needs start and end");
    if (!hasStart) return out;
    if (input.allDay === true) {
      if (!DATE.test(input.start) || !DATE.test(input.end) || input.end < input.start) throw contractError("INVALID_COMMAND_INPUT", "All-day events need YYYY-MM-DD start and end, end not before start");
      return { allDay: true, startDate: input.start, endDate: input.end, startAtUtc: null, endAtUtc: null };
    }
    const start = ms(input.start), end = ms(input.end);
    if (start === null || end === null || !/T/u.test(input.start) || !/T/u.test(input.end)) throw contractError("INVALID_COMMAND_INPUT", "Timed events need ISO date-time start and end");
    if (end <= start) throw contractError("INVALID_COMMAND_INPUT", "end must be after start");
    return { allDay: false, startAtUtc: new Date(start).toISOString(), endAtUtc: new Date(end).toISOString(), startDate: null, endDate: null };
  }
  eventFields(input, { creating }) {
    const fields = {};
    if (input.title !== undefined) {
      const title = String(input.title).trim();
      if (!title || title.length > 256 || CONTROL.test(title)) throw contractError("INVALID_COMMAND_INPUT", "title must be 1-256 printable characters");
      fields.title = title;
    } else if (creating) throw contractError("INVALID_COMMAND_INPUT", "title is required");
    for (const key of ["description", "location"]) {
      if (input[key] === undefined) continue;
      if (input[key].includes("\0")) throw contractError("INVALID_COMMAND_INPUT", `${key} may not contain NUL`);
      fields[key] = input[key].trim() || null;
    }
    Object.assign(fields, this.timing(input, { required: creating }));
    const repeat = { frequency: input.recurrence, every: input.repeatEvery, until: input.repeatUntil, count: input.repeatCount, forever: input.repeatForever };
    for (const key of Object.keys(repeat)) if (repeat[key] === undefined) delete repeat[key];
    if (repeat.until !== undefined && (!DATE.test(repeat.until) || ms(`${repeat.until}T12:00:00`) === null)) throw contractError("INVALID_COMMAND_INPUT", "repeatUntil must be a real YYYY-MM-DD date");
    if (Object.keys(repeat).length && !(creating && repeat.frequency === "none")) fields.repeat = repeat;
    if (input.conferenceUrl !== undefined) {
      const url = String(input.conferenceUrl).trim();
      if (url && !/^https:\/\/[^\s]+$/u.test(url)) throw contractError("INVALID_COMMAND_INPUT", "conferenceUrl must be an https link (empty removes the meeting)");
      fields.conference = url ? { type: /^https:\/\/meet\.google\.com\//iu.test(url) ? "google_meet" : "link", joinUrl: url } : null;
    }
    if (input.noReminder === true) fields.reminders = [];
    else if (input.reminderMinutes !== undefined) fields.reminders = [reminder(input.reminderMinutes)];
    if (input.attendees !== undefined) {
      fields.attendees = input.attendees.map(attendee => {
        const email = String(attendee.email).trim();
        if (!/^[^\s@]+@[^\s@]+$/u.test(email) || email.length > 254) throw contractError("INVALID_COMMAND_INPUT", "Each attendee needs a valid email address");
        return { email, ...(attendee.displayName ? { displayName: text(attendee.displayName, 128) } : {}) };
      });
    }
    return fields;
  }
  async createEvent(input) {
    const store = this.live();
    const calendarId = input.calendarId || store.getDefaultCalendarId();
    const target = this.writeTarget(calendarId, { acknowledgeRemoteWrite: input.acknowledgeRemoteWrite, attendees: input.attendees, notifyAttendees: input.notifyAttendees });
    const fields = this.eventFields(input, { creating: true }), usual = store.state.defaultReminderMinutes;
    // The reminder of the settings, as the window's own dialogs give it. Before a whole day it would come in the night: there only on request.
    if (fields.reminders === undefined && !fields.allDay && Number.isInteger(usual)) fields.reminders = [reminder(usual)];
    const created = await this.rpc("CalendarRpc.createEvent", { ...fields, calendarId, notifyAttendees: target.notifyAttendees });
    if (!created?.id) throw contractError("CONTROL_NOT_ACTIONABLE", "The service returned no event id");
    await store.refreshOccurrences();
    return { eventId: created.id, calendarId, expected: fields, remote: target.calendar.providerType !== "local", syncState: text(created.syncState, 32) };
  }
  async updateEvent({ eventId, scope = "event", acknowledgeRemoteWrite, notifyAttendees, calendarId, ...input }) {
    const store = this.live();
    const existing = await this.requireEvent(eventId);
    const target = this.writeTarget(existing.calendarId, { acknowledgeRemoteWrite, attendees: input.attendees, notifyAttendees });
    if (input.allDay !== undefined && input.start === undefined) throw contractError("INVALID_COMMAND_INPUT", "allDay needs start and end");
    const patch = this.eventFields(input, { creating: false });
    let into = null;
    if (calendarId !== undefined && calendarId !== existing.calendarId) {
      if (target.calendar.providerType !== "local") throw contractError("CONTROL_NOT_ACTIONABLE", "An event of an online calendar stays in that calendar; add it to the other one and delete it here");
      if (inSeries(existing) && !existing.isRecurringMaster && scope !== "series") throw contractError("INVALID_COMMAND_INPUT", "Move the whole series to another calendar (scope series), not one occurrence");
      into = this.writeTarget(calendarId, { acknowledgeRemoteWrite, attendees: input.attendees, notifyAttendees }).calendar;
      patch.calendarId = calendarId;
    }
    if (!Object.keys(patch).length) throw contractError("INVALID_COMMAND_INPUT", "Provide at least one field to change");
    const occurrence = inSeries(existing) && !existing.isRecurringMaster;
    if (occurrence && scope === "event" && patch.repeat !== undefined) throw contractError("INVALID_COMMAND_INPUT", "Repeat can't change for one event of a series; choose this and following, or all events");
    const updated = await this.rpc("CalendarRpc.updateEvent", { eventId, patch, scope, notifyAttendees: target.notifyAttendees });
    await store.refreshOccurrences();
    // An occurrence edit lands on a new event (this event / following) or on the series (all events): verify that record.
    const resultId = text(updated?.id || eventId, 160);
    let expected = patch;
    if (occurrence && resultId !== eventId && scope !== "event" && (scope === "series" || resultId === existing.masterEventId)) {
      // The series moved by the occurrence's offset, so its own times differ from the ones given for this instance.
      const { allDay, startAtUtc, endAtUtc, startDate, endDate, ...rest } = patch;
      expected = rest;
    }
    if (occurrence && scope === "event") expected = { ...patch, repeat: { frequency: "none" } };
    return { eventId: resultId, targetId: eventId, scope, expected, remote: (into || target.calendar).providerType !== "local" };
  }
  async deleteEvent({ eventId, scope = "event", acknowledgeRemoteWrite, notifyAttendees }) {
    const store = this.live();
    const existing = await this.requireEvent(eventId);
    const target = this.writeTarget(existing.calendarId, { acknowledgeRemoteWrite, attendees: existing.attendees, notifyAttendees });
    await this.rpc("CalendarRpc.deleteEvent", { eventId, scope, notifyAttendees: target.notifyAttendees });
    if (store.state.selectedOccurrenceId === eventId) store.selectOccurrence(null);
    await store.refreshOccurrences();
    return { eventId, remote: target.calendar.providerType !== "local" };
  }
  /** True when the readback event satisfies every field the caller asked for. */
  matches(event, expected) {
    if (!event?.id) return false;
    if (expected.calendarId !== undefined && event.calendarId !== expected.calendarId) return false;
    if (expected.title !== undefined && event.title !== expected.title) return false;
    for (const key of ["description", "location"]) if (expected[key] !== undefined && (event[key] || null) !== expected[key]) return false;
    if (expected.allDay !== undefined && (event.allDay === true) !== expected.allDay) return false;
    if (expected.allDay === true && (event.startDate !== expected.startDate || event.endDate !== expected.endDate)) return false;
    if (expected.allDay === false && (ms(event.startAtUtc) !== ms(expected.startAtUtc) || ms(event.endAtUtc) !== ms(expected.endAtUtc))) return false;
    if (expected.repeat) {
      const rule = ruleParts(event), { frequency, every, count, until, forever } = expected.repeat;
      if (frequency === "none" ? rule : !rule) return false;
      if ((every && (Number(rule.INTERVAL) || 1) !== every) || (count && Number(rule.COUNT) !== count) || (until && !rule.UNTIL) || (forever && (rule.UNTIL || rule.COUNT))) return false;
    }
    if (expected.conference !== undefined && (event.conference?.joinUrl || null) !== (expected.conference?.joinUrl || null)) return false;
    if (expected.reminders !== undefined && [event.reminders, expected.reminders].map(list => (list || []).map(item => item.minutesBefore).sort().join()).reduce((a, b) => a !== b)) return false;
    if (expected.attendees !== undefined && (event.attendees || []).length !== expected.attendees.length) return false;
    return true;
  }
  isGone(event) {
    return !event?.id || event.deleted === true || event.isDeleted === true || Boolean(event.deletedAt) || /delete/u.test(String(event.syncState ?? ""));
  }
  async readEvent({ eventId }) {
    this.live();
    return this.summary(await this.requireEvent(eventId));
  }
  // ---- calendars --------------------------------------------------------------------------------------------------------------
  async createCalendar({ name, color, description }) {
    const store = this.live();
    const clean = String(name).trim();
    if (!clean || clean.length > 64 || CONTROL.test(clean)) throw contractError("INVALID_COMMAND_INPUT", "Calendar name must be 1-64 printable characters");
    if (color !== undefined && !/^#[0-9a-fA-F]{6}$/u.test(color)) throw contractError("INVALID_COMMAND_INPUT", "color must be #rrggbb");
    const created = await this.rpc("CalendarRpc.createCalendar", { name: clean, ...(color ? { color } : {}), ...(description ? { description: text(description, 256) } : {}) });
    if (!created?.id) throw contractError("CONTROL_NOT_ACTIONABLE", "The service returned no calendar id");
    await store.refreshCalendars();
    return { calendarId: created.id, name: clean };
  }
  /** Name and colour of a calendar of this computer; those of an account are changed in the account. */
  async updateCalendar({ calendarId, name, color }) {
    const store = this.live(), calendar = this.calendar(calendarId), patch = {};
    if (calendar.providerType !== "local") throw contractError("CONTROL_NOT_ACTIONABLE", "Only local calendars can be changed here; remote calendars belong to their account");
    if (name !== undefined) {
      patch.name = String(name).trim();
      if (!patch.name || patch.name.length > 64 || CONTROL.test(patch.name)) throw contractError("INVALID_COMMAND_INPUT", "Calendar name must be 1-64 printable characters");
    }
    if (color !== undefined) {
      if (!/^#[0-9a-fA-F]{6}$/u.test(color)) throw contractError("INVALID_COMMAND_INPUT", "color must be #rrggbb");
      patch.color = color;
    }
    if (!Object.keys(patch).length) throw contractError("INVALID_COMMAND_INPUT", "Give a name or a color");
    await this.rpc("CalendarRpc.updateCalendar", { calendarId, patch });
    await store.refreshCalendars();
    await store.refreshOccurrences();
    return { calendarId, ...patch };
  }
  async deleteCalendar({ calendarId }) {
    const store = this.live();
    const calendar = this.calendar(calendarId);
    if (calendar.providerType !== "local") throw contractError("CONTROL_NOT_ACTIONABLE", "Only local calendars can be deleted here; remote calendars belong to their account");
    await this.rpc("CalendarRpc.deleteCalendar", { calendarId });
    await store.refreshCalendars();
    await store.refreshOccurrences();
    return { calendarId };
  }
  // ---- ICS import / export ----------------------------------------------------------------------------------------------------
  async importIcs({ icsContent, calendarId, acknowledgeRemoteWrite }) {
    const store = this.live();
    if (!/BEGIN:VCALENDAR/iu.test(icsContent) || icsContent.includes("\0")) throw contractError("INVALID_COMMAND_INPUT", "icsContent must be an iCalendar document");
    const targetCalendarId = calendarId || store.state.calendars.find(c => c.providerType === "local" && calendarWritable(c))?.id || store.getDefaultCalendarId();
    const target = this.writeTarget(targetCalendarId, { acknowledgeRemoteWrite, attendees: [], notifyAttendees: "none" });
    const imported = await this.rpc("CalendarRpc.importIcs", { icsContent, targetCalendarId: target.calendar.id });
    await store.refreshOccurrences();
    return { count: imported?.count ?? 0, withoutTime: imported?.withoutTime ?? 0, eventIds: (imported?.events || []).map(item => item.id).slice(0, 50), calendarId: target.calendar.id, remote: target.calendar.providerType !== "local" };
  }
  /**
   * iCalendar text for whoever asked by command, whose answer has a limited size: always a complete file with whole events. When not
   * all fit, `nextEvent` is the number to pass as fromEvent for the rest. The window's own export gets the whole file (exportFile).
   */
  async exportIcs({ calendarId, eventId, fromEvent = 0 }) {
    this.live();
    if (calendarId && eventId) throw contractError("INVALID_COMMAND_INPUT", "Provide calendarId or eventId, not both");
    if (calendarId) this.calendar(calendarId);
    const content = await this.rpc("CalendarRpc.exportIcs", { ...(calendarId ? { calendarId } : {}), ...(eventId ? { eventId } : {}) });
    if (typeof content !== "string") throw contractError("CONTROL_NOT_ACTIONABLE", "The service returned no iCalendar text");
    const events = content.match(/BEGIN:VEVENT[\s\S]*?END:VEVENT\r?\n?/gu) || [];
    const frame = events.length ? [content.slice(0, content.indexOf(events[0])), content.slice(content.lastIndexOf(events.at(-1)) + events.at(-1).length)] : [content, ""];
    let upTo = fromEvent, size = frame[0].length + frame[1].length;
    while (upTo < events.length && (upTo === fromEvent || size + events[upTo].length <= 24_000)) size += events[upTo++].length;
    const part = frame[0] + events.slice(fromEvent, upTo).join("") + frame[1];
    return { length: part.length, content: part, eventCount: Math.max(0, upTo - fromEvent), totalEvents: events.length, nextEvent: upTo < events.length ? upTo : null };
  }
  async retryUploads({ eventId } = {}) {
    const store = this.live();
    const { retried = 0, failed = 0 } = await this.rpc("CalendarRpc.retryUploads", eventId ? { eventId } : {}) || {};
    await store.refreshUploads();
    await store.refreshOccurrences();
    return { retried, failed };
  }
  async syncNow() {
    const store = this.live();
    const sync = await store.syncNow();
    return { calendars: store.state.calendars.length, refreshOk: store.state.lastRefresh?.ok !== false, coalesced: sync?.coalesced === true, accounts: (sync?.accounts || []).map(item => ({ ...item })),
      remoteFreshnessProven: false, remoteCalendars: store.state.calendars.filter(item => item.providerType !== "local").length };
  }
}
