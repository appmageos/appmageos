import { CALENDAR_QUESTIONS, CalendarLossGuard } from "../calendar/CalendarLossGuard.js";
import { serverText } from "../desktop/serverText.js";
import { guestsAfter } from "../accounts/guestList.js";
import { askedDifferences, differs, hasAlready, onlyChanges } from "../calendar/twoVersions.js";
import { isOffline } from "./PlatformCapabilityService.js";
import { MOST_PAGES, incompleteAnswer } from "../helpers/sync-loss-guard.js";
import { UNKNOWN_FAULT_TRIES, isForeignAnswer, isNetworkError, isOwnFault, withDeadline } from "../helpers/online-gate.js";
import crypto from "crypto";
import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { accountProviderRegistry } from "../accounts/AccountProviderRegistry.js";
import { ChangesBegun } from "../accounts/accountRemoval.js";
import { holdsWords, wordsAreOwn, withoutMark } from "../helpers/whose-words.js";
import { OpensByItself } from "../database/opensByItself.js";
import { CalendarStorage, detachedFrom } from "../calendar/CalendarStorage.js";
import { RecurrenceEngine } from "../calendar/RecurrenceEngine.js";
import { ReminderEngine } from "../calendar/ReminderEngine.js";
import { ContactResolver } from "../calendar/ContactResolver.js";
import { IcsParserSerializer } from "../calendar/IcsParserSerializer.js";
import { systemTimeZone, validZone } from "../helpers/system-time-zone.js";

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
/** The change with the repeat a person chose (`repeat`, RecurrenceEngine.withRepeat) as the rule of the event it is for. */
function withRule(event, change) {
  if (!change?.repeat) return change;
  const { repeat, ...rest } = change, own = Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined));
  return { ...rest, recurrence: RecurrenceEngine.withRepeat({ ...event, ...own }, repeat) };
}
const isDate = (key) => key.length === 10;
const dayMs = date => Date.parse(`${date}T00:00:00Z`);
const isoDay = ms => new Date(ms).toISOString().slice(0, 10);
/** The calendar day (YYYY-MM-DD) of a moment in a time zone. */
function localDayOf(timeZone) {
  const format = new Intl.DateTimeFormat("en", { calendar: "gregory", numberingSystem: "latn", timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
  return (moment) => {
    const { year, month, day } = Object.fromEntries(format.formatToParts(moment).map((part) => [part.type, part.value]));
    return `${year.padStart(4, "0")}-${month}-${day}`;
  };
}
const badTime = (message) => Object.assign(new Error(message), { code: "EVENT_TIME_INVALID" });
/** The event with a time that every calendar can hold: a start is needed; without an end it takes an hour, or that one day. */
function timed(event) {
  const allDay = event.allDay ?? Boolean(event.startDate && !event.startAtUtc);
  const [from, to] = allDay ? ["startDate", "endDate"] : ["startAtUtc", "endAtUtc"], ms = (value) => (allDay ? dayMs(value) : Date.parse(value));
  if (!event[from]) throw badTime("An event needs a start: startAtUtc, or allDay with startDate.");
  const start = ms(event[from]), end = event[to] ? ms(event[to]) : allDay ? start : start + 60 * 60 * 1000;
  if (!Number.isFinite(start) || !Number.isFinite(end)) throw badTime("The start or the end is not a date.");
  if (end < start) throw badTime("The event ends before it starts.");
  return { ...event, allDay, [to]: event[to] || (allDay ? isoDay(end) : new Date(end).toISOString()) };
}
/** An event of somebody's file that ends before it starts ends at its start: one mistake doesn't keep the rest of the file out. */
function withoutEarlyEnd(event) {
  return { ...event, ...(Date.parse(event.endAtUtc) < Date.parse(event.startAtUtc) ? { endAtUtc: event.startAtUtc } : {}), ...(event.endDate < event.startDate ? { endDate: event.startDate } : {}) };
}
const TIME_FIELDS = ["allDay", "startDate", "endDate", "startAtUtc", "endAtUtc"];
const sameRules = (a, b) => JSON.stringify(RecurrenceEngine.recurrenceOf({ recurrence: { rrule: a } }).rrule) === JSON.stringify(RecurrenceEngine.recurrenceOf({ recurrence: { rrule: b } }).rrule);

/**
 * What a failed upload means. "later": no answer (offline, a sign-in page) or a sign-in that has to be renewed;
 * waiting costs no attempt. "busy": the account is overloaded or limits us, so wait longer each time.
 * "unknown" (see _uploadOne): a fault that says nothing about the account; tried a few times with longer and longer pauses.
 * "refused": it answered no, or the change can't be sent at all, and the same request would end the same way again.
 */
export function uploadFailure(error) {
  const status = Number(error?.status);
  if (error?.code === "INCOMPLETE_ANSWER") return "busy";
  if (isOwnFault(error) || error?.code === "EVENT_TIME_INVALID") return "refused";
  if (!Number.isInteger(status) || status === 401 || error.oauthError) return "later";
  if (status >= 500 || status === 408 || status === 429 || (status === 403 && /rate|quota|limit/iu.test(String(error.message)))) return "busy";
  return "refused";
}
/** Whether the account's other changes would fail as well now: it can't be reached, or wants a new sign-in. */
const stopsAccount = (error) => isNetworkError(error) || isForeignAnswer(error) || Number(error?.status) === 401 || Boolean(error?.oauthError);
/** Whether a request that failed surely changed nothing in the account: it never got there, or was turned away. */
const neverArrived = (error) => (Number(error?.status) >= 400 && Number(error.status) < 500 && error.status !== 408) || Boolean(error?.oauthError)
  || ["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH"].includes(error?.code ?? error?.cause?.code);
const BUSY_FIRST_MS = 60 * 1000;
const BUSY_LONGEST_MS = 6 * 60 * 60 * 1000;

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

/** What a change does to whose words an entry holds: new words that are not the person's make it somebody else's. */
const ownAfter = (patch) => (holdsWords(patch) && !wordsAreOwn(patch) ? { own: false } : {});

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
    this.changesBegun = new ChangesBegun();
    this.losses = new CalendarLossGuard({ storage: this.storage, log: this.log, remove: (id) => this._goneFromHere(id), bringBack: (waiting) => this._bringBack(waiting), ask: (calendarId, kind) => { void this._notifyQuestion(calendarId, kind); } });
    this.reminderEngine = null;
    this.contactResolver = null;
    this.opening = new OpensByItself({ log: this.log });
    this._syncTimer = null;
    this._isSyncing = false;
    this._appActive = false;
  }

  async initialize() {
    await this.opening.start(() => this.storage.init(), async (late) => {
      await this._startCalendar();
      if (late) this._broadcast("calendar-calendars-changed", { action: "opened" });
    });
  }

  /** The rest of the start, once the events can be read. */
  async _startCalendar() {
    this.reminderEngine = new ReminderEngine(this.storage, this.appServer, { occurrences: (range) => this.getOccurrences(range) });
    this.reminderEngine.start();
    this.contactResolver = new ContactResolver(this.storage, this.appServer);

    // Listen to account changes from UserAccountService (§95, §96)
    if (this.appServer?.io) {
      this.appServer.io.on("user-accounts-changed", (accounts) => {
        this.syncAllAccounts().catch(() => {});
      });
    }

    // Back online: what was changed meanwhile goes up now, not at the next round.
    const platform = await Promise.resolve(this.appServer?.getService?.("PlatformCapabilityService")).catch(() => null);
    let offline = false;
    this._offConnectivity = platform?.onConnectivity?.((connectivity) => {
      const before = offline;
      offline = isOffline(connectivity);
      if (before && !offline) this.syncAllAccounts().catch(() => {});
    });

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

  async destroy() {
    await this.onServerStop();
  }

  async onServerStop() {
    this.opening.stop();
    if (this._syncTimer) {
      clearInterval(this._syncTimer);
      this._syncTimer = null;
    }
    if (this._initialSyncTimeout) {
      clearTimeout(this._initialSyncTimeout);
      this._initialSyncTimeout = null;
    }
    this._offConnectivity?.();
    await this.reminderEngine?.stop();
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
    // A server that sends no invitations (CalDAV without scheduling) mails nobody either.
    if (calendar.providerType === "local" || calendar.capabilities?.mailsGuests === false) return null;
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
    if (calendar && (calendar.providerType === "local" || calendar.capabilities?.mailsGuests === false)) return false;
    const notices = calendar ? accountProviderRegistry.getProvider(calendar.providerType)?.guestNotices : null;
    return !(notifyAttendees === "none" && notices && Object.hasOwn(notices.choices, "none") && notices.quietReachesGuests === false);
  }

  /** Refuses a change that is to stay quiet in an account that tells the guests of every change: nobody is mailed without the person's yes. */
  _assertQuiet(calendar, notifyAttendees, ...events) {
    const choices = this._guestNotices(calendar)?.choices;
    if (!choices || !["none", "external_only"].includes(notifyAttendees) || choices.includes(notifyAttendees)) return;
    if (events.some((event) => event?.attendees?.some((guest) => !guest.isSelf))) {
      throw Object.assign(new Error("This account emails the guests about every change of an event. Nothing was changed; choose to email all guests"), { code: "GUESTS_ARE_EMAILED" });
    }
  }

  async getCalendar(calendarId) {
    return this.storage.getCalendar(calendarId);
  }

  async createCalendar(data) {
    const cal = await this.storage.createCalendar({ ...data, own: wordsAreOwn(data) });
    this._broadcast("calendar-calendars-changed", { calendarId: cal.id, action: "create" });
    return cal;
  }

  async updateCalendar(calendarId, patch) {
    const updated = await this.storage.updateCalendar(calendarId, { ...withoutMark(patch), ...ownAfter(patch) });
    this.reminderEngine?.reschedule().catch(() => {}); // a hidden calendar reminds of nothing
    this._broadcast("calendar-calendars-changed", { calendarId, action: "update" });
    return updated;
  }

  async deleteCalendar(calendarId) {
    const res = await this.storage.deleteCalendar(calendarId);
    this._broadcast("calendar-calendars-changed", { calendarId, action: "delete" });
    return res;
  }

  // --- REMOVED ACCOUNTS (accounts/AccountData.js) ---

  /** How many changes made here an account doesn't have yet. */
  async unsentOf(accountId) {
    await this.changesBegun.written();
    return this.storage.countUnsent((await this.storage.getCalendarsOf(accountId)).map((calendar) => calendar.id));
  }

  /** A person removed this account: its calendars, events and waiting changes leave this computer. Nothing is sent, so no guest hears of it. */
  async forgetAccount(accountId) {
    // A change that is on its way to the account can't be called back: the data goes when it has arrived, so nothing goes out
    // once the account is gone. No other starts (_uploadOne). A server that doesn't answer can't hold up the removal.
    if (this._queueRun) await withDeadline(this._queueRun, this.uploadPatienceMs ?? 10_000, "the upload").catch(() => {});
    await this._removeHere(await this.storage.getCalendarsOf(accountId));
    const sync = this._syncPromise;
    if (!sync) return;
    // A sync that has begun may still bring something of the account.
    const after = sync.catch(() => {}).then(async () => this._removeHere(await this.storage.getCalendarsOf(accountId)));
    let timer;
    const late = new Promise((_resolve, reject) => { timer = setTimeout(() => reject(Object.assign(new Error("A sync is still running"), { code: "SYNC_RUNNING" })), 15_000); });
    try { await Promise.race([after, late]); } catch (error) { after.catch(() => {}); throw error; } finally { clearTimeout(timer); }
  }

  async _removeHere(calendars) {
    if (!calendars.length) return;
    await this.storage.deleteCalendars(calendars.map((calendar) => calendar.id));
    this.reminderEngine?.reschedule().catch(() => {});
    for (const { id } of calendars) this._broadcast("calendar-calendars-changed", { calendarId: id, action: "delete" });
    this._broadcast("calendar-events-changed", { calendarIds: calendars.map((calendar) => calendar.id), eventIds: [] });
  }

  /** Whether the account of an online calendar was removed. Not merely missing: the list of accounts may not have been read whole. */
  async _leftBehind(calendar) {
    if (!calendar || calendar.providerType === "local" || !calendar.accountId) return false;
    const accounts = await Promise.resolve(this.appServer?.getService?.("UserAccountService")).catch(() => null);
    return accounts?.accountState?.(calendar.accountId) === "removed";
  }

  /** What to do with a calendar that an earlier version left behind: into one on this computer, or away. */
  async _answerLeftBehind(calendar, choice) {
    const count = await this.storage.countEvents(calendar.id);
    if (choice === "keep-calendar") {
      const note = `kept:${calendar.id}`, begun = await this.storage.getMeta(note); // cut off before: it goes on in the same calendar
      const into = (begun && await this.storage.getCalendar(begun)) || await this.storage.createCalendar({ name: calendar.name, color: calendar.color, timezone: calendar.timezone });
      await this.storage.setMeta(note, into.id);
      await this.storage.keepAllHere(calendar.id, into.id);
      this._broadcast("calendar-calendars-changed", { calendarId: into.id, action: "create" });
    }
    await this._removeHere([calendar]);
    return count;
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
  async _assertWritable(calendar) {
    if (calendar && !calendarShown(calendar)) throw hiddenCalendarError(calendar);
    await this._assertStays(calendar);
  }

  /** Nothing is changed in a calendar whose account the person is removing just now. */
  async _assertStays(calendar) {
    if (!calendar?.accountId || calendar.providerType === "local") return;
    const accounts = await Promise.resolve(this.appServer?.getService?.("UserAccountService")).catch(() => null);
    accounts?.refuseWhileRemoving?.(calendar.accountId);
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
    const seriesByProvider = new Map();

    for (const master of masters) {
      const exceptions = await this.storage.getExceptionsForMaster(master.providerEventId, master.calendarId, master.id);
      for (const { recurringParentProviderId } of exceptions) seriesByProvider.set(`${master.calendarId}\n${recurringParentProviderId}`, master);
      // A changed occurrence is a stored event with a time of its own (it may have moved into or out of
      // this window), so it comes from step 1, once.
      expandedOccurrences.push(...RecurrenceEngine.expandMasterOccurrences(master, startUtc, endUtc, exceptions).filter(occ => !occ.isException));
    }

    // 3. Merge single events (excluding raw unexpanded recurring masters) and expanded occurrences
    const nonMasterSingles = singleEvents.filter(e => !e.isRecurringMaster).map((e) => {
      const master = e.isRecurrenceException ? seriesByProvider.get(`${e.calendarId}\n${e.recurringParentProviderId}`) : null;
      const key = e.originalStartAt || e.originalStartDate;
      return master && key ? { ...e, occurrenceId: `${master.id}_${key}`, masterEventId: master.id, isException: true } : e;
    });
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
    if (stored) {
      const day = await this._dayOfSeries(stored);
      return !day ? stored : stored.status === "cancelled" ? null : { ...stored, occurrenceId: `${day.master.id}_${day.key}`, masterEventId: day.master.id, isException: true };
    }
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
    const exceptions = await this.storage.getExceptionsForMaster(master.providerEventId, master.calendarId, master.id);
    const occurrence = RecurrenceEngine.expandMasterOccurrences(master, at, at, exceptions).find(item => item.occurrenceId === eventId);
    return occurrence ? { master, occurrence, key } : null;
  }

  /** { master, occurrence, key } for the stored event of a changed day of an online series; null for every other event. */
  async _dayOfSeries(event) {
    const parent = event?.isRecurrenceException ? event.recurringParentProviderId : null, key = event?.originalStartAt || event?.originalStartDate;
    if (!parent || !key) return null;
    const master = parent.startsWith(detachedFrom("")) ? await this.storage.getEvent(parent.slice(detachedFrom("").length)) : await this.storage.getEventByProviderId(event.calendarId, parent);
    return master?.isRecurringMaster ? { master, occurrence: event, key } : null;
  }

  /** The day of a series as its rule makes it, without a change of its own; null when the rule doesn't make it. */
  _plainDay(master, key) {
    const at = key.includes("T") ? key : `${key}T00:00:00.000Z`;
    return RecurrenceEngine.expandMasterOccurrences(master, at, at).find((item) => item.occurrenceId === `${master.id}_${key}`) || null;
  }

  _seriesStartKey(master) {
    return master.allDay ? master.startDate : new Date(master.startAtUtc).toISOString();
  }

  /** The occurrence's own fields as a plain new event: no identity, provider link or series of its own. */
  _occurrenceBase(occurrence) {
    const { id, occurrenceId, masterEventId, isOccurrence, isException, providerEventId, providerEtag, icalUid, recurrence,
      isRecurringMaster, createdAt, updatedAt, deletedAt, localRevision, ...base } = occurrence;
    // Its reminders, guests and links are the new event's own; the series keeps its rows.
    const own = (list) => list?.map(({ id: _row, eventId: _event, ...item }) => item);
    return { ...base, ...Object.fromEntries(["reminders", "attendees", "links"].filter((name) => Array.isArray(base[name])).map((name) => [name, own(base[name])])) };
  }

  /**
   * Times in a series-scope patch describe the chosen occurrence, so the series moves by the same days and
   * clock time (applying them to the master as-is would restart the series on that day and drop the earlier ones).
   */
  _seriesTimingPatch(master, occurrence, patch) {
    const timed = ["allDay", "startAtUtc", "endAtUtc", "startDate", "endDate"].some(key => patch[key] !== undefined && patch[key] !== null);
    if (!timed) return patch;
    const out = { ...patch };
    const wantsAllDay = patch.allDay !== undefined ? patch.allDay === true : Boolean(master.allDay);
    if (wantsAllDay !== Boolean(master.allDay)) throw occurrenceScopeError("Switch a repeating event between all-day and timed from its first event, or change only this event");
    if (wantsAllDay) {
      const span = dayMs(patch.endDate) - dayMs(patch.startDate);
      const startDate = RecurrenceEngine.shiftedStart(master, occurrence.startDate, patch.startDate);
      Object.assign(out, { startDate, endDate: isoDay(dayMs(startDate) + span) });
    } else {
      const duration = Date.parse(patch.endAtUtc) - Date.parse(patch.startAtUtc);
      const startAtUtc = RecurrenceEngine.shiftedStart(master, occurrence.startAtUtc, patch.startAtUtc);
      Object.assign(out, { startAtUtc, endAtUtc: new Date(Date.parse(startAtUtc) + duration).toISOString() });
    }
    return out;
  }

  /**
   * The repeat of a series whose occurrence moved from `from` to `to`: weekly days and removed occurrences
   * move along. Undefined when nothing about it changes.
   */
  _movedRecurrence(series, from, to) {
    if (!from || !to || from === to) return undefined;
    const now = RecurrenceEngine.recurrenceOf(series);
    const rules = RecurrenceEngine.shiftedRules(series, from, to);
    if (!rules) throw occurrenceScopeError("This event repeats on chosen days of the month or year. Change how it repeats instead of moving it to another day.");
    if (sameRules(rules, now.rrule) && !now.exdate.length && !now.rdate.length) return undefined;
    return { rrule: rules.map((rule) => `RRULE:${rule}`), exdate: RecurrenceEngine.shiftedKeys(series, from, to, now.exdate),
      ...(now.rdate.length ? { rdate: RecurrenceEngine.shiftedKeys(series, from, to, now.rdate) } : {}) };
  }

  /** The series ended just before `key`. */
  _recurrenceEndingBefore(master, key) {
    const { exdate, rdate } = RecurrenceEngine.recurrenceOf(master);
    return { rrule: RecurrenceEngine.rulesEndingBefore(master, key).map((rule) => `RRULE:${rule}`), exdate: exdate.filter(item => item < key),
      ...(rdate.length ? { rdate: rdate.filter(item => item < key) } : {}) };
  }

  async _excludeOccurrence(master, key) {
    const { rrule, exdate, rdate } = RecurrenceEngine.recurrenceOf(master);
    return this.storage.updateEvent(master.id, { recurrence: { rrule: rrule.map((rule) => `RRULE:${rule}`), exdate: [...new Set([...exdate, key])].sort(), ...(rdate.length ? { rdate } : {}) } });
  }

  async _occurrenceTarget(resolved) {
    const calendar = await this.storage.getCalendar(resolved.master.calendarId);
    await this._assertWritable(calendar);
    return { calendar, online: calendar.providerType !== "local" };
  }

  _changed(master, ...ids) {
    this.reminderEngine?.reschedule().catch(() => {});
    this._broadcast("calendar-events-changed", { calendarIds: [master.calendarId], eventIds: [master.id, ...ids] });
  }

  /**
   * One day of an online series: it stays a day of the series, here (an exception) and in the account.
   * `change` is "update" with a patch, "delete", or "respond" with the person's answer. `own`: whose words the patch holds, when it is known.
   */
  async _changeDay({ master, occurrence, key }, change, { patch = {}, response, notifyAttendees = "default", split = false, own } = {}) {
    const { recurrence: _rule, calendarId: _calendar, ...fields } = withoutMark(patch);
    const now = { ...(change === "respond" ? this._answered(occurrence, response) : fields), ...(change === "delete" ? { status: "cancelled" } : {}), ...(own === undefined ? ownAfter(fields) : { own }), syncState: "pending_update" };
    const stored = occurrence.isRecurrenceException ? await this.storage.updateEvent(occurrence.id, now)
      : await this.storage.createEvent({ ...this._occurrenceBase(occurrence), ...now, recurrence: null, isRecurringMaster: false, isRecurrenceException: true, calendarId: master.calendarId,
        recurringParentProviderId: master.providerEventId || detachedFrom(master.id), ...(master.allDay ? { originalStartDate: key } : { originalStartAt: key }) });
    const base = change === "delete" ? (await this.storage.getWaitingChange(stored.id)).base || occurrence : occurrence;
    if (change === "delete") await this.storage.dropMutations(stored.id, this._uploading);
    await this.storage.enqueueMutation({ eventId: stored.id, calendarId: master.calendarId, operation: "occurrence", baseSnapshot: base, baseProviderEtag: occurrence.isRecurrenceException ? occurrence.providerEtag : null, notifyAttendees,
      payload: { seriesId: master.id, key, change, ...(split ? { split } : {}), ...(change === "update" ? { patch: onlyChanges(fields, occurrence) } : change === "respond" ? { response } : { status: occurrence.status }) } });
    return stored;
  }

  _answered(event, response) {
    return { userResponse: response, ...(event.attendees?.some((a) => a.isSelf) ? { attendees: event.attendees.map(({ id: _row, eventId: _event, ...a }) => (a.isSelf ? { ...a, responseStatus: response } : a)) } : {}) };
  }

  /** What a change that only follows from another one may tell the guests: nothing, where the account can keep it quiet. */
  _quiet(calendar, notifyAttendees) {
    return this._guestNotices(calendar)?.choices.includes("none") === false ? notifyAttendees : "none";
  }

  /** End an online series before `key`; the days from there on that had a change of their own go too. Returns those. */
  async _endOnline(calendar, master, key, notifyAttendees) {
    const later = (await this.storage.getExceptionsForMaster(master.providerEventId, master.calendarId, master.id)).filter((day) => (day.originalStartAt || day.originalStartDate) >= key);
    for (const day of later) {
      if (day.status !== "cancelled") await this._changeDay({ master, occurrence: day, key: day.originalStartAt || day.originalStartDate }, "delete", { split: true, notifyAttendees: this._quiet(calendar, notifyAttendees) });
    }
    const recurrence = this._recurrenceEndingBefore(master, key);
    await this.storage.updateEvent(master.id, { recurrence, syncState: "pending_update" });
    await this.storage.enqueueMutation({ eventId: master.id, calendarId: master.calendarId, operation: "update", scope: "series", payload: { recurrence }, baseProviderEtag: master.providerEtag, baseSnapshot: master, notifyAttendees });
    return later;
  }

  /** The days that had a change of their own, in the series that goes on after a split: `moved` gives their new original start. */
  async _carryDays(calendar, series, days, moved, notifyAttendees, after = null) {
    const quiet = this._quiet(calendar, notifyAttendees);
    for (const day of days) {
      const { status, title, description, location, allDay, startAtUtc, endAtUtc, startDate, endDate, startTimezone, endTimezone, availability, visibility, conference } = day;
      const words = { status, title, description, location, allDay, startAtUtc, endAtUtc, startDate, endDate, startTimezone, endTimezone, availability, visibility, conference, reminders: this._occurrenceBase(day).reminders };
      const key = moved(day.originalStartAt || day.originalStartDate), plain = key && this._plainDay(series, key);
      if (plain) await this._changeDay({ master: series, occurrence: plain, key }, "update", { patch: words, notifyAttendees: quiet, own: day.own ?? null });
      else await this.createEvent({ ...this._newInvitation(this._occurrenceBase(day)), recurringParentProviderId: null, isRecurrenceException: false, originalStartAt: null, originalStartDate: null, calendarId: calendar.id, notifyAttendees }, { quiet: true, after, own: day.own ?? null });
    }
  }

  /** A copy that the account sends out as a new event: only this person has answered it. */
  _newInvitation(event) {
    return { ...event, ...(event.attendees ? { attendees: event.attendees.map((guest) => (guest.isSelf || guest.isOrganizer ? guest : { ...guest, responseStatus: "needs_action", comment: null })) } : {}) };
  }

  async _updateOccurrence(resolved, patch, scope, notifyAttendees) {
    const { master, key } = resolved;
    if (scope === "event" && patch?.repeat) throw occurrenceScopeError("One day of a series can't repeat by itself; choose this and following, or all events");
    const { calendar, online } = await this._occurrenceTarget(resolved);
    this._assertQuiet(calendar, notifyAttendees, master, resolved.occurrence, patch);
    // For more than this day the series' own times count, not those this day was moved to.
    const occurrence = scope === "event" ? resolved.occurrence : this._plainDay(master, key) || resolved.occurrence;
    if (patch?.calendarId && patch.calendarId !== master.calendarId && scope !== "series") {
      throw occurrenceScopeError("Move the whole series to another calendar, not one occurrence");
    }
    if (scope === "event" && online) {
      const day = await this._changeDay(resolved, "update", { patch, notifyAttendees });
      this._processMutationQueue().catch(() => {});
      this._changed(master, day.id);
      return day;
    }
    const first = key === this._seriesStartKey(master);
    if (scope === "series" || (scope === "following" && first)) {
      const seriesPatch = this._seriesTimingPatch(master, occurrence, patch);
      if (seriesPatch.recurrence === undefined || sameRules(seriesPatch.recurrence?.rrule, master.recurrence?.rrule)) delete seriesPatch.recurrence;
      return this.updateEvent(master.id, seriesPatch, "series", notifyAttendees);
    }
    let created;
    if (scope === "following") {
      const { exdate, rdate } = RecurrenceEngine.recurrenceOf(master);
      const days = online ? await this._endOnline(calendar, master, key, notifyAttendees) : [];
      for (const day of days) if (day.status === "cancelled") exdate.push(day.originalStartAt || day.originalStartDate);
      const later = { exdate: exdate.filter(item => item > key), rdate: rdate.filter(item => item > key) };
      const rest = { rrule: RecurrenceEngine.rulesFrom(master, key).map((rule) => `RRULE:${rule}`), ...(later.exdate.length ? { exdate: later.exdate } : {}), ...(later.rdate.length ? { rdate: later.rdate } : {}) };
      patch = withRule({ ...master, startAtUtc: occurrence.startAtUtc, startDate: occurrence.startDate, recurrence: rest }, patch);
      const changed = patch.recurrence !== undefined && ![master.recurrence, rest].some((own) => sameRules(patch.recurrence?.rrule, own?.rrule));
      const sameKind = patch.allDay === undefined || patch.allDay === null || Boolean(patch.allDay) === Boolean(master.allDay);
      const moved = !changed && sameKind ? this._movedRecurrence({ ...master, recurrence: rest }, occurrence.startAtUtc || occurrence.startDate, (master.allDay ? patch.startDate : patch.startAtUtc) || null) : undefined;
      const base = this._occurrenceBase(occurrence);
      created = await this.storage.createEvent({ ...(online ? this._newInvitation(base) : base), ...withoutMark(patch), ...ownAfter(patch), recurrence: changed ? patch.recurrence : (moved || rest), isRecurringMaster: undefined,
        calendarId: master.calendarId, syncState: online ? "pending_create" : "clean" });
      if (online) {
        // It waits for the end of the old series, so the account never has the same days twice.
        await this.storage.enqueueMutation({ eventId: created.id, calendarId: calendar.id, operation: "create", scope: "event", payload: { seriesId: master.id }, notifyAttendees });
        const from = occurrence.startAtUtc || occurrence.startDate, to = created.startAtUtc || created.startDate;
        await this._carryDays(calendar, created, days.filter((day) => day.status !== "cancelled" && (day.originalStartAt || day.originalStartDate) > key),
          (day) => (changed || !sameKind ? null : from === to ? day : RecurrenceEngine.shiftedKeys(master, from, to, [day])[0]), notifyAttendees, master.id);
        this._processMutationQueue().catch(() => {});
        this._changed(master, created.id);
        return created;
      }
      await this.storage.updateEvent(master.id, { recurrence: this._recurrenceEndingBefore(master, key) });
      for (const { id } of await this.storage.getDetached(master.id, key)) await this.storage.updateEvent(id, { recurringParentProviderId: detachedFrom(created.id) });
    } else {
      // This occurrence only: it leaves the series and becomes its own event.
      created = await this.storage.createEvent({ ...this._occurrenceBase(occurrence), ...withoutMark(patch), ...ownAfter(patch), recurrence: null, isRecurringMaster: false,
        recurringParentProviderId: detachedFrom(master.id), ...(master.allDay ? { originalStartDate: key } : { originalStartAt: key }),
        calendarId: master.calendarId, syncState: "clean" });
      await this._excludeOccurrence(master, key);
    }
    this._changed(master, created.id);
    return created;
  }

  async _deleteOccurrence(resolved, scope, notifyAttendees) {
    const { master, key, occurrence } = resolved;
    const { calendar, online } = await this._occurrenceTarget(resolved);
    this._assertQuiet(calendar, notifyAttendees, master, occurrence);
    if (scope === "series" || (scope === "following" && key === this._seriesStartKey(master))) {
      await this.deleteEvent(master.id, "series", notifyAttendees);
    } else {
      if (online) {
        if (scope === "following") await this._endOnline(calendar, master, key, notifyAttendees);
        else await this._changeDay(resolved, "delete", { notifyAttendees });
        this._processMutationQueue().catch(() => {});
      } else if (scope === "following") {
        await this.storage.updateEvent(master.id, { recurrence: this._recurrenceEndingBefore(master, key) });
        for (const { id } of await this.storage.getDetached(master.id, key)) await this.storage.deleteEvent(id, true);
      } else {
        await this._excludeOccurrence(master, key);
      }
      this._changed(master, `${master.id}_${key}`);
    }
    return { id: occurrence.occurrenceId || occurrence.id, deleted: true };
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

  /** The days of a month with events, by the day they fall on in TIMEZONE (this computer's when not given). An event over several days marks each. */
  async getMonthMarkers({ year, month, calendarIds = [], includeHidden = false, timeZone = "" }) {
    const y = parseInt(year, 10);
    const m = parseInt(month, 10); // 1-indexed (1 = Jan, 12 = Dec)
    const firstDay = isoDay(Date.UTC(y, m - 1, 1));
    const lastDay = isoDay(Date.UTC(y, m, 0));
    const dayOf = localDayOf(validZone(timeZone) || systemTimeZone());
    // A day more on both sides: the month begins and ends at another moment in each time zone.
    const startDate = new Date(Date.UTC(y, m - 1, 0)).toISOString();
    const endDate = new Date(Date.UTC(y, m, 1, 23, 59, 59)).toISOString();

    const occurrences = await this.getOccurrences({
      start: startDate,
      end: endDate,
      calendarIds,
      includeCancelled: false,
      includeHidden
    });

    const markers = {};
    for (const occ of occurrences) {
      let from = occ.startDate?.slice(0, 10), to = (occ.endDate || occ.startDate)?.slice(0, 10);
      if (!occ.allDay) {
        const start = Date.parse(occ.startAtUtc);
        if (Number.isNaN(start)) continue;
        from = dayOf(start);
        // An event that ends at midnight does not touch the next day.
        to = dayOf(Math.max(start, (Date.parse(occ.endAtUtc) || start) - 1));
      }
      if (!from) continue;
      if (to < from) to = from;
      const last = dayMs(to > lastDay ? lastDay : to);
      for (let day = dayMs(from < firstDay ? firstDay : from); day <= last; day += DAY_MS) {
        const marker = markers[isoDay(day)] ||= { count: 0, busy: false, events: [] };
        marker.count++;
        if (occ.availability !== "free" && occ.status !== "cancelled" && occ.userResponse !== "declined") marker.busy = true;
        marker.events.push({
          id: occ.occurrenceId || occ.id,
          title: occ.title,
          own: occ.own,
          color: occ.color || "#3b82f6",
          startAtUtc: occ.startAtUtc,
          allDay: occ.allDay
        });
      }
    }

    return markers;
  }

  async getUpcomingForContact(contactId, limit = 10, options = {}) {
    return (await this.getUpcomingForContacts([contactId], limit, options))[contactId];
  }

  /** The next events of a year with each of these contacts as a guest or as the one who invites, the nearest first. An event names people by their address, so that is what is compared. */
  async getUpcomingForContacts(contactIds = [], limit = 10, { includeHidden = false } = {}) {
    if (!contactIds.length) return {};
    const contacts = await this.appServer?.getService?.("UnifiedContactsService");
    if (!contacts) throw Object.assign(new Error("Contacts can't be read now, so meetings with a contact can't be found."), { code: "CONTACTS_UNAVAILABLE" });
    const address = (value) => String(value?.value ?? value ?? "").trim().toLowerCase(), now = Date.now();
    const events = (await this.getOccurrences({ start: new Date(now).toISOString(), end: new Date(now + 365 * 86_400_000).toISOString(), includeHidden }))
      .map((event) => ({ event, people: new Set([event.organizerEmail, ...(event.attendees || []).map(({ email }) => email)].map(address)) }));
    const results = {};
    for (const id of contactIds) {
      const addresses = ((await contacts.getContact(id))?.emails || []).map(address).filter(Boolean);
      results[id] = events.filter(({ people }) => addresses.some((one) => people.has(one))).slice(0, limit).map(({ event }) => event);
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
    return this.getOccurrences({ start: startDate, end: endDate, calendarIds, includeHidden });
  }

  async ingestRawEvent(accountId, rawEvent) {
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

  /** After an event got another calendar: the changed days of its series go with it, and an online calendar gets all of them. */
  async _moved(event, calendar, notifyAttendees) {
    const online = calendar.providerType !== "local", days = await this.storage.getDetached(event.id, "");
    for (const { id } of days) await this.storage.updateEvent(id, { calendarId: calendar.id, ...(online ? { recurringParentProviderId: null, syncState: "pending_create" } : {}) });
    if (!online) return;
    for (const { id } of [event, ...days]) await this.storage.enqueueMutation({ eventId: id, calendarId: calendar.id, operation: "create", scope: "event", payload: {}, notifyAttendees });
    this._processMutationQueue().catch(() => {});
  }

  /**
   * A new entry. `own`: the words in it are the person's. Entries of an imported file are not, nor is what the
   * Assistant writes in a conversation that holds somebody else's text, nor an installed app's (whose-words.js).
   * `after`: the series whose waiting changes go up before it.
   */
  createEvent(eventData, options) { return this.changesBegun.run(() => this._createEvent(eventData, options)); }
  async _createEvent(eventData, { own = wordsAreOwn(eventData), quiet = false, after = null } = {}) {
    eventData = withRule({}, timed(eventData));
    let targetCalendarId = eventData.calendarId;
    if (!targetCalendarId) {
      const defaultCal = await this.storage.ensureDefaultLocalCalendar();
      targetCalendarId = defaultCal.id;
    }

    const calendar = await this.storage.getCalendar(targetCalendarId);
    if (!calendar) throw new Error(`Calendar not found: ${targetCalendarId}`);
    await this._assertWritable(calendar);
    this._assertQuiet(calendar, eventData.notifyAttendees, eventData);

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
        payload: after ? { ...eventData, seriesId: after } : eventData,
        notifyAttendees: eventData.notifyAttendees || "default"
      });
      // Fire async upload immediately
      if (!quiet) this._processMutationQueue().catch(() => {});
    }
    if (quiet) return created;

    this.reminderEngine?.reschedule().catch(() => {});
    this._broadcast("calendar-events-changed", {
      calendarIds: [targetCalendarId],
      eventIds: [created.id],
      rangeHint: { start: created.startAtUtc || created.startDate, end: created.endAtUtc || created.endDate }
    });

    return created;
  }

  /** A new start alone ("move it to three") keeps the event's length, or gets the usual one where there was none; a time no calendar can hold is refused. */
  _keepLength(stored, change) {
    // After a change between all-day and timed the stored event still has the times of the kind it was before; they no longer say anything.
    const event = { ...stored, ...(stored.allDay ? { startAtUtc: null, endAtUtc: null } : { startDate: null, endDate: null }) };
    const patch = this._withLength(event, change);
    if (!TIME_FIELDS.some((name) => patch?.[name] !== undefined)) return patch;
    const given = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
    // Only a time of the other kind than the event has: it changes from the whole day to a time, or back.
    const other = given.startAtUtc && !given.startDate && !event.startAtUtc ? false : given.startDate && !given.startAtUtc && !event.startDate ? true : null;
    const full = timed({ ...event, ...given, allDay: patch.allDay ?? other ?? event.allDay ?? null }), end = full.allDay ? "endDate" : "endAtUtc";
    return { ...patch, ...(Boolean(event.allDay) !== full.allDay ? { allDay: full.allDay } : {}), ...(given[end] || (given[end] === undefined && full[end] === event[end]) ? {} : { [end]: full[end] }) };
  }

  _withLength(event, patch) {
    if (patch?.startAtUtc && !patch.endAtUtc && event.startAtUtc) {
      return { ...patch, endAtUtc: new Date(Date.parse(patch.startAtUtc) + Math.max(0, Date.parse(event.endAtUtc) - Date.parse(event.startAtUtc) || 0)).toISOString() };
    }
    if (patch?.endAtUtc && !patch.startAtUtc && event.startAtUtc) return { ...patch, startAtUtc: event.startAtUtc };
    if (patch?.startDate && !patch.endDate && event.startDate) return { ...patch, endDate: isoDay(dayMs(patch.startDate) + dayMs(event.endDate || event.startDate) - dayMs(event.startDate)) };
    if (patch?.endDate && !patch.startDate && event.startDate) return { ...patch, startDate: event.startDate };
    return patch;
  }

  updateEvent(...change) { return this.changesBegun.run(() => this._updateEvent(...change)); }
  async _updateEvent(eventId, patch, scope = "event", notifyAttendees = "default") {
    scope ||= "event";
    const existing = await this.storage.getEvent(eventId);
    patch = existing ? this._keepLength(existing, patch) : patch;
    if (!existing) {
      // One occurrence of a series, named by its occurrence id: the scope decides what changes.
      const resolved = await this._resolveOccurrence(eventId);
      if (resolved) return this._updateOccurrence(resolved, this._keepLength(resolved.occurrence, patch) || {}, scope, notifyAttendees);
      throw new Error(`Event not found: ${eventId}`);
    }
    const day = await this._dayOfSeries(existing);
    if (day) return this._updateOccurrence(day, patch || {}, scope, notifyAttendees);
    assertScopeNamed(existing, scope, patch?.targetOccurrenceStartUtc);
    // From a later day on, the rule is what is left of the series there.
    if (scope !== "following" || !patch?.targetOccurrenceStartUtc) patch = withRule(existing, patch);
    // Restating the same rule keeps the occurrences removed from it.
    if (patch?.recurrence && patch.recurrence.exdate === undefined && sameRules(patch.recurrence.rrule, existing.recurrence?.rrule)) {
      const { exdate, rdate } = RecurrenceEngine.recurrenceOf(existing);
      if (exdate.length || rdate.length) patch = { ...patch, recurrence: { ...patch.recurrence, exdate, ...(rdate.length ? { rdate } : {}) } };
    }

    const calendar = await this.storage.getCalendar(existing.calendarId);
    await this._assertWritable(calendar);
    const into = patch?.calendarId && patch.calendarId !== existing.calendarId ? await this.storage.getCalendar(patch.calendarId) : null;
    if (patch?.calendarId && patch.calendarId !== existing.calendarId) {
      if (!into) throw new Error(`Calendar not found: ${patch.calendarId}`);
      await this._assertWritable(into);
      // Taking it out of an account would mean deleting it there before it is safe elsewhere.
      this._assertQuiet(into, notifyAttendees, existing, patch);
      if (calendar?.providerType !== "local") throw occurrenceScopeError("An event of an online calendar stays in that calendar; add it to the other one and delete it here");
    }

    this._assertQuiet(calendar, notifyAttendees, existing, patch);

    if (existing.isRecurringMaster) {
      // "This and following" named by the series itself: from the occurrence given, else from its first one.
      const { targetOccurrenceStartUtc: target, ...rest } = patch || {};
      patch = rest;
      const from = scope === "following" && target ? await this._resolveOccurrence(`${existing.id}_${target}`) : null;
      if (from && from.key !== this._seriesStartKey(existing)) return this._updateOccurrence(from, patch, scope, notifyAttendees);
      patch = withRule(existing, patch);
      if (patch.recurrence === undefined || sameRules(patch.recurrence?.rrule, existing.recurrence?.rrule)) {
        const sameKind = patch.allDay === undefined || patch.allDay === null || Boolean(patch.allDay) === Boolean(existing.allDay);
        const recurrence = sameKind ? this._movedRecurrence(existing, existing.startAtUtc || existing.startDate, (existing.allDay ? patch.startDate : patch.startAtUtc) || null) : undefined;
        if (recurrence) patch = { ...patch, recurrence };
      }
    }

    const upload = into && into.providerType !== "local";
    const syncState = upload ? "pending_create" : calendar?.providerType === "local" ? "clean" : "pending_update";
    const updated = await this.storage.updateEvent(eventId, {
      ...withoutMark(patch),
      ...ownAfter(patch),
      syncState
    });

    if (into) await this._moved(updated, into, notifyAttendees);
    if (calendar?.providerType !== "local") {
      await this.storage.enqueueMutation({
        eventId,
        calendarId: existing.calendarId,
        operation: "update",
        scope,
        payload: onlyChanges(patch || {}, existing),
        baseProviderEtag: existing.providerEtag,
        baseSnapshot: existing,
        notifyAttendees
      });
      this._processMutationQueue().catch(() => {});
    }

    this.reminderEngine?.reschedule().catch(() => {});
    this._broadcast("calendar-events-changed", {
      calendarIds: [existing.calendarId, ...(into ? [into.id] : [])],
      eventIds: [eventId],
      rangeHint: { start: updated.startAtUtc || updated.startDate, end: updated.endAtUtc || updated.endDate }
    });

    return updated;
  }

  deleteEvent(...change) { return this.changesBegun.run(() => this._deleteEvent(...change)); }
  async _deleteEvent(eventId, scope = "event", notifyAttendees = "default") {
    const existing = await this.storage.getEvent(eventId);
    if (!existing) {
      const resolved = await this._resolveOccurrence(eventId);
      if (resolved) return this._deleteOccurrence(resolved, scope, notifyAttendees);
      return { id: eventId, deleted: false };
    }
    const day = await this._dayOfSeries(existing);
    if (day) return this._deleteOccurrence(day, scope, notifyAttendees);
    assertScopeNamed(existing, scope);

    const calendar = await this.storage.getCalendar(existing.calendarId);
    await this._assertWritable(calendar);
    this._assertQuiet(calendar, notifyAttendees, existing);

    if (calendar?.providerType === "local") {
      await this.storage.deleteEvent(eventId, true);
    } else {
      const { base } = await this.storage.getWaitingChange(eventId);
      await this.storage.dropMutations(eventId, this._uploading);
      await this.storage.deleteEvent(eventId, false); // Soft delete pending remote deletion
      await this.storage.enqueueMutation({
        eventId,
        calendarId: existing.calendarId,
        operation: "delete",
        scope,
        payload: { providerEventId: existing.providerEventId },
        baseProviderEtag: existing.providerEtag,
        baseSnapshot: base || existing,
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

  /**
   * The person's answer to an invitation. A day of a repeating event answers for the series, which is what they were invited to,
   * unless `scope` is "event": then for that day only.
   */
  respondToEvent(...change) { return this.changesBegun.run(() => this._respondToEvent(...change)); }
  async _respondToEvent(eventId, response, scope = "series") {
    const stored = await this.storage.getEvent(eventId);
    const day = stored ? await this._dayOfSeries(stored) : await this._resolveOccurrence(eventId);
    if (day && scope === "event") {
      const { online } = await this._occurrenceTarget(day);
      if (!online) return this._updateOccurrence(day, this._answered(day.occurrence, response), "event", "none");
      const answered = await this._changeDay(day, "respond", { response });
      this._processMutationQueue().catch(() => {});
      this._changed(day.master, answered.id);
      return answered;
    }
    const existing = day?.master || stored;
    if (!existing) throw new Error(`Event not found: ${eventId}`);
    assertScopeNamed(existing, scope);
    eventId = existing.id;

    const calendar = await this.storage.getCalendar(existing.calendarId);
    await this._assertWritable(calendar);
    await this.storage.updateEvent(eventId, this._answered(existing, response));

    if (calendar?.providerType !== "local" && existing.providerEventId) {
      await this.storage.enqueueMutation({
        eventId,
        calendarId: existing.calendarId,
        operation: "respond",
        payload: { response, providerEventId: existing.providerEventId }
      });
      this._processMutationQueue().catch(() => {});
    }

    this.reminderEngine?.reschedule().catch(() => {});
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
        if (!isCalendarEnabled || account.paused) continue;

        const provider = accountProviderRegistry.getProvider(account.providerId);
        if (!(provider?.fetchCalendars && provider?.fetchCalendarEvents)) {
          // Said, not passed over: an account whose calendar is on and brings nothing looks like an empty one.
          if (provider?.supportedServices?.includes("calendar")) { ok = false; accounts.push({ accountId: String(account.id), ok: false, error: "This account's calendars can't be synced" }); }
          continue;
        }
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
      this.reminderEngine?.reschedule().catch(() => {});
      this._broadcast("calendar-sync-state-changed", { isSyncing: false, ok, ...(ok ? { lastSyncAt: new Date().toISOString() } : {}) });
    }
    return { ok, coalesced: false, accounts: accounts.slice(0, 32) };
  }

  async _syncAccountCalendars(account, provider) {
    const userAccountService = await this.appServer?.getService?.("UserAccountService");
    const credentials = await userAccountService.getCredentials(account.id);
    if (!credentials) throw new Error("No credentials for this account; sign in to it again");

    const onTokenRefreshed = async (renewed) => {
      Object.assign(credentials, renewed); // for the calls that follow: the old sign-in is used up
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
        this._broadcast("calendar-calendars-changed", { calendarId: localCal.id, action: "create" });
      } else {
        const renamed = rCal.name && rCal.name !== localCal.name;
        await this.storage.updateCalendar(localCal.id, {
          name: rCal.name,
          accessRole: rCal.accessRole,
          capabilities: rCal.capabilities
        });
        if (renamed) this._broadcast("calendar-calendars-changed", { calendarId: localCal.id, action: "update" });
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

  /** An event we uploaded whose answer never came: the same event, not a second one. */
  async _ownUpload(calendar, rEvent) {
    const own = rEvent.appmageEventId ? await this.storage.getEvent(rEvent.appmageEventId) : null;
    if (own?.calendarId !== calendar.id || own.providerEventId) return null;
    return this.storage.updateEvent(own.id, { providerEventId: rEvent.providerEventId, providerEtag: rEvent.providerEtag });
  }

  /** One occurrence removed from a series at the account: kept as a cancelled exception, or the series would show it again. */
  _removedOccurrence(event) {
    if (event.status !== "cancelled" || !event.recurringParentProviderId || !(event.originalStartAt || event.originalStartDate)) return null;
    return { status: "cancelled", deletedAt: null, syncState: "clean", isRecurrenceException: true, recurringParentProviderId: event.recurringParentProviderId,
      allDay: Boolean(event.originalStartDate), startAtUtc: event.originalStartAt, endAtUtc: event.originalStartAt, startDate: event.originalStartDate, endDate: event.originalStartDate,
      originalStartAt: event.originalStartAt, originalStartDate: event.originalStartDate };
  }

  async _syncCalendarEvents(account, provider, calendar, credentials, onTokenRefreshed) {
    let syncCursor = calendar.stableSyncToken;
    let pageToken = null, pages = 0;
    let newSyncToken = null;
    let everything = false, listed = false, brought = false; // brought: something here may be another now
    const known = new Set(await this.storage.getKnownThere(calendar.id)); // one made here while the account is read isn't missing in the answer
    const seen = new Set(), deleted = new Set(), unread = new Set(); // in the account; deleted there; and there but not readable, which stays as it is here

    try {
      do {
        const delta = await provider.fetchCalendarEvents(credentials, calendar.providerCalendarId, syncCursor, onTokenRefreshed, { pageToken });
        if (delta.isFullResync) { everything = true; syncCursor = null; seen.clear(); deleted.clear(); unread.clear(); }
        for (const id of delta.unread || []) unread.add(id);
        if (delta.listed) { listed = true; for (const id of delta.listed) seen.add(id); }

        // Process batch of remote events. Sequentially awaited (not a single
        // AsyncSqliteDatabase.batch()) -- each iteration branches into
        // getEventByProviderId/deleteEvent/updateEvent/createEvent, which is
        // JS control flow, not a flat list of SQL statements; the worker
        // thread still serializes every call, so this stays non-blocking.
        brought ||= delta.events.length > 0;
        for (const event of delta.events) {
          const left = !this._removedOccurrence(event) && (event.status === "cancelled" || event.deletedAt); // a day taken out of its series is kept as such
          (left ? deleted : seen).add(event.providerEventId); (left ? seen : deleted).delete(event.providerEventId);
          const original = event.recurringParentProviderId && (event.originalStartAt || event.originalStartDate);
          const existing = await this.storage.getEventByProviderId(calendar.id, event.providerEventId) || await this._ownUpload(calendar, event)
            || (original ? await this.storage.getDay(calendar.id, event.recurringParentProviderId, original) : null);
          // An entry once known as somebody else's stays so: the account only knows who saved it there.
          const rEvent = { ...event, own: existing?.own !== false && accountWrote(event, [account.email, credentials?.email]) };
          // A change of ours the account refused stays until the person tries again or changes it.
          if (existing?.syncState === "upload_failed") continue;
          // Deleted here, and the account hears of it as soon as possible: it doesn't come back meanwhile.
          if (existing ? existing.status === "cancelled" && /^pending_/u.test(existing.syncState) : await this.storage.isDeletedHere(calendar.id, rEvent.providerEventId)) continue;
          if (existing) {
            const gone = rEvent.status === "cancelled" || rEvent.deletedAt;
            if (gone && ["pending_update", "conflict"].includes(existing.syncState) && (await this.storage.getWaitingChange(existing.id)).edited) {
              await this._goneThere(existing);
            } else if (this._removedOccurrence(rEvent)) {
              await this.storage.dropMutations(existing.id, this._uploading);
              await this.storage.updateEvent(existing.id, this._removedOccurrence(rEvent));
            } else if (gone) {
              // Deleted below, when all of the answer is read. An answer to the invitation that still waits is for nobody now.
              if (existing.syncState === "pending_update") {
                // Only its own: a changed day of it is asked about (_keepWaitingDays).
                for (const id of (await this.storage.getWaitingChange(existing.id)).ids) if (id !== this._uploading) await this.storage.deleteMutation(id);
                await this.storage.setSyncState(existing.id, "clean");
              }
            } else {
              // If local event has pending update, check 3-way conflict (§49)
              if (["pending_update", "conflict"].includes(existing.syncState)) {
                await this._detectConflict(existing, rEvent);
              } else {
                await this.storage.updateEvent(existing.id, { ...rEvent, calendarId: calendar.id, syncState: "clean" });
              }
            }
          } else if (this._removedOccurrence(rEvent) || (rEvent.status !== "cancelled" && !rEvent.deletedAt)) {
            await this.storage.createEvent({ ...rEvent, ...this._removedOccurrence(rEvent), calendarId: calendar.id, syncState: "clean" });
          }
        }

        for (const id of await this.losses.daysReset(calendar.id, delta)) { await this.storage.deleteEvent(id, true); brought = true; }

        if (delta.nextPageToken && delta.nextPageToken === pageToken) throw new Error("The account sent the same page twice");
        if ((pages += 1) >= MOST_PAGES && delta.nextPageToken) throw incompleteAnswer("The account's list of events has no end");
        pageToken = delta.nextPageToken || null;
        newSyncToken = delta.nextSyncToken;
      } while (pageToken);

      // The answer is whole: what was deleted there goes here, unless it is so much that the person is asked first.
      for (const id of await this.losses.gone(calendar.id, { known, present: seen, deleted, everything, listed, unread })) { await this._goneFromHere(id); brought = true; }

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
    } finally {
      if (brought) this._broadcast("calendar-events-changed", { calendarIds: [calendar.id], eventIds: [] }); // told once, however much came
    }
  }

  /** The changed fields for the account, with the zone the event is in: a time alone would put its repeats in UTC. */
  _remotePatch(event, patch) {
    if (!patch?.startAtUtc && !patch?.recurrence) return patch;
    // The rule as it is here now, without the days that were taken out in the account meanwhile.
    if (patch.recurrence && event.recurrence) patch = { ...patch, recurrence: event.recurrence };
    return { startAtUtc: event.startAtUtc, endAtUtc: event.endAtUtc, startDate: event.startDate, endDate: event.endDate, allDay: event.allDay, startTimezone: event.startTimezone, endTimezone: event.endTimezone,
      ...Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)) };
  }

  /**
   * Upload the waiting changes, oldest first. One run at a time: two would send the same change twice; a call
   * made meanwhile lets the running one look once more. Nothing is given up without the person seeing it.
   */
  _processMutationQueue() {
    if (this._queueRun) { this._queueAgain = true; return this._queueRun; }
    this._queueRun = (async () => {
      do { this._queueAgain = false; await this._uploadWaiting(); } while (this._queueAgain);
    })().finally(() => { this._queueRun = null; });
    return this._queueRun;
  }

  async _uploadWaiting() {
    const userAccountService = await this.appServer?.getService?.("UserAccountService");
    const looked = new Set(); // each change once in a run
    const waiting = new Set(); // accounts that can't be reached now
    for (;;) {
      const batch = (await this.storage.getPendingMutations(200)).filter((mut) => !looked.has(mut.id));
      if (!batch.length) return;
      for (const mut of batch) {
        looked.add(mut.id);
        await this._uploadOne(mut, userAccountService, waiting);
      }
    }
  }

  async _uploadOne(mut, userAccountService, waiting) {
    const calendar = await this.storage.getCalendar(mut.calendarId);
    if (!calendar || !calendar.accountId) return this.storage.deleteMutation(mut.id);
    // Nothing is uploaded to a hidden calendar; a change queued before it was hidden waits.
    if (!calendarShown(calendar) || waiting.has(calendar.accountId)) return;

    const account = userAccountService?.getAccount?.(calendar.accountId);
    const provider = account ? accountProviderRegistry.getProvider(account.providerId) : null;
    // A sign-in that can't be read concerns this account; the others go on.
    const credentials = provider ? await Promise.resolve(userAccountService.getCredentials(calendar.accountId)).catch((error) => this.log.warn("The sign-in of a calendar account can't be read", { message: error.message })) : null;
    if (!credentials) { waiting.add(calendar.accountId); return; }

    // Changed here and there: it waits until the person chose (resolveConflict).
    if ((await this.storage.getEvent(mut.eventId))?.syncState === "conflict") return;
    if (!(await this.storage.hasMutation(mut.id))) return; // taken back since the list was read

    if (mut.operation === "delete" && !mut.payload?.confirmed && mut.payload?.providerEventId && await this.losses.holdDeletes(calendar.id)) return;

    this._uploading = mut.id;
    try {
      if (mut.operation === "create") await this.storage.updateMutation(mut.id, { state: "sending" });
      const renew = async (renewed) => { Object.assign(credentials, renewed); await userAccountService.storeCredentials(calendar.accountId, renewed); };
      if (await this._lookFirst(mut, calendar, provider, credentials, renew, account)) {
        if (!userAccountService.getAccount(calendar.accountId)) { waiting.add(calendar.accountId); return; } // removed since: the person agreed to lose it
        await this._upload(mut, calendar, provider, credentials, renew);
        await this.storage.deleteMutation(mut.id);
        if (mut.operation === "delete" && !mut.payload?.confirmed) await this.losses.deleteSent(calendar.id);
        // "Clean" only when nothing of it is left: the next sync overwrites a clean event with the account's.
        if (mut.operation !== "delete" && !(await this.storage.hasMutations(mut.eventId))) await this.storage.setSyncState(mut.eventId, "clean");
      }
    } catch (err) {
      let failure = uploadFailure(err);
      if (failure === "later" && !stopsAccount(err)) failure = mut.attemptCount + 1 >= UNKNOWN_FAULT_TRIES ? "refused" : "unknown"; // about this one change: the others go on
      const again = mut.operation !== "occurrence" && mut.state !== "sending" && (mut.operation !== "create" || neverArrived(err)) ? "retry" : "sending";
      this.log.warn("Calendar change not uploaded", { mutationId: mut.id, operation: mut.operation, failure, message: err.message });
      if (failure === "later") {
        waiting.add(calendar.accountId);
        await this.storage.updateMutation(mut.id, { state: again, lastError: err.message });
      } else if (failure === "busy" || failure === "unknown") {
        const wait = Math.min(BUSY_LONGEST_MS, BUSY_FIRST_MS * 2 ** Math.min(mut.attemptCount, 20));
        await this.storage.updateMutation(mut.id, { state: again, attemptCount: mut.attemptCount + 1, lastError: err.message, nextAttemptAt: new Date(Date.now() + wait).toISOString() });
      } else if (await this.storage.isDeleting(mut.eventId, mut.id)) {
        await this.storage.deleteMutation(mut.id); // deleted here meanwhile: the delete is what counts
        this._queueAgain = true;
      } else {
        await this.storage.updateMutation(mut.id, { state: "failed", attemptCount: mut.attemptCount + 1, lastError: err.message });
        await this.storage.setSyncState(mut.eventId, "upload_failed", { restore: true });
        // A refused removal of one day shows the day again.
        if (mut.payload?.change === "delete") await this.storage.updateEvent(mut.eventId, { status: mut.payload.status || "confirmed" });
      }
    } finally {
      this._uploading = null;
    }
    this._broadcast("calendar-events-changed", { calendarIds: [mut.calendarId], eventIds: [mut.eventId] });
  }

  async _upload(mut, calendar, provider, credentials, onTokenRefreshed) {
    // The person's choice about mailing the guests, and the guests their change was made on.
    const told = { notifyAttendees: mut.notifyAttendees, guestsBefore: mut.baseSnapshot?.attendees ?? null };
    const at = calendar.providerCalendarId;
    if (mut.operation === "create") {
      const localEvent = await this.storage.getEvent(mut.eventId);
      if (!localEvent || localEvent.providerEventId) return;
      // timed: an event of an earlier version may have no time, or no end.
      const remoteEvent = await provider.createCalendarEvent(credentials, at, timed(localEvent), onTokenRefreshed, told);
      await this.storage.setProviderIds(localEvent.id, remoteEvent);
    } else if (mut.operation === "update") {
      const localEvent = await this.storage.getEvent(mut.eventId);
      if (!localEvent?.providerEventId) return;
      const remoteEvent = await provider.updateCalendarEvent(credentials, at, localEvent.providerEventId, this._remotePatch(localEvent, mut.payload), mut.scope, onTokenRefreshed, told);
      await this.storage.setProviderIds(localEvent.id, { providerEventId: localEvent.providerEventId, providerEtag: remoteEvent.providerEtag }); // also when it was deleted here meanwhile
    } else if (mut.operation === "occurrence") {
      await this._uploadDay(mut, provider, credentials, at, onTokenRefreshed, told);
    } else if (mut.operation === "delete") {
      // Asked for now: the event may have got its id after it was deleted here.
      const providerEventId = mut.payload?.providerEventId || await this.storage.providerIdOf(mut.eventId);
      if (providerEventId) {
        try { await provider.deleteCalendarEvent(credentials, at, providerEventId, onTokenRefreshed, told); }
        catch (err) { if (![404, 410].includes(err.status)) throw err; } // gone already
      }
      await this.storage.deleteEvent(mut.eventId, true);
    } else if (mut.operation === "respond" && mut.payload?.providerEventId && mut.payload?.response) {
      await provider.respondCalendarEvent(credentials, at, mut.payload.providerEventId, mut.payload.response, onTokenRefreshed);
    }
  }

  /** The change of one day: named to the account by its series and its original start, which stays the same when it moves. */
  async _uploadDay(mut, provider, credentials, at, onTokenRefreshed, told) {
    const { seriesId, key, change, patch, response } = mut.payload;
    const series = await this.storage.providerIdOf(seriesId), day = await this.storage.getEvent(mut.eventId);
    if (!series || !day) return;
    const where = [credentials, at, { seriesId: series, key, allDay: isDate(key) }];
    if (change === "delete") {
      try { await provider.deleteCalendarOccurrence(...where, onTokenRefreshed, told); }
      catch (err) { if (![404, 410].includes(err.status)) throw err; } // gone already
      return;
    }
    const remote = change === "respond" ? await provider.respondCalendarOccurrence(...where, response, onTokenRefreshed) : await provider.updateCalendarOccurrence(...where, this._remotePatch(day, patch), onTokenRefreshed, told);
    await this.storage.setProviderIds(day.id, remote);
  }

  /** Changes an account refused, which are still only on this computer. */
  async listFailedUploads() {
    return this.storage.getFailedUploads();
  }

  /** Send refused changes again: of one event, or all. Resolves after they were tried, with what is still refused. */
  async retryUploads({ eventId = null } = {}) {
    const retried = await this.storage.retryMutations(eventId);
    if (retried) await this._processMutationQueue();
    const failed = (await this.storage.getFailedUploads(eventId)).length;
    return { retried, failed };
  }

  /**
   * Looks at the event in the account before a change of it is sent: it may have changed there since this computer read it, most of all
   * after a time without a connection. False when the change isn't to be sent now: the person is asked, or the account has it already.
   */
  async _lookFirst(mut, calendar, provider, credentials, onTokenRefreshed, account = null) {
    const { change, seriesId, key } = mut.operation === "occurrence" ? mut.payload : {}, removing = mut.operation === "delete" || change === "delete";
    if (!provider.fetchCalendarEvent || !(removing || mut.operation === "update" || change === "update")) return true;
    let event = await this.storage.getEvent(mut.eventId, { deleted: true });
    const where = seriesId ? { seriesId: await this.storage.providerIdOf(seriesId), key, allDay: isDate(key) } : event?.providerEventId;
    if (!event || !where || where.seriesId === null) return true;
    // Whose words the account's version holds is found out here as in a sync: they may come into the event below.
    const read = async (place, here) => {
      const found = await provider.fetchCalendarEvent(credentials, calendar.providerCalendarId, place, onTokenRefreshed);
      return found && { ...found, own: here?.own !== false && accountWrote(found, [account?.email, credentials?.email]) };
    };
    if (mut.payload?.split) {
      // A day taken away because its series was split: not before the series' own change is sure to go.
      const series = await this.storage.getEvent(seriesId);
      if (series?.syncState === "conflict") return false;
      const now = series && await read(where.seriesId, series);
      if (series && !now) { await this._goneThere(series); return false; }
      if (series && await this._detectConflict(series, now) === "conflict") return false;
    }
    const there = await read(where, event);
    if (!(await this.storage.hasMutation(mut.id))) return false;
    if (!removing && await this.storage.isDeleting(mut.eventId, mut.id)) { await this.storage.deleteMutation(mut.id); return false; } // deleted here while the account was read
    event = await this.storage.getEvent(mut.eventId, { deleted: true }) || event; // changed again meanwhile, maybe
    if (!there) {
      if (removing) return true; // gone already
      await this._goneThere(event);
      this._queueAgain = true;
      return false;
    }
    if (removing) return !(await this._changedBeforeDelete(mut, event, there));
    const met = await this._detectConflict(event, there);
    if (met === "arrived") { await this.storage.deleteMutation(mut.id); this._queueAgain = true; } // what waited for it may go now
    return ["same", "joined"].includes(met);
  }

  /**
   * An event with a change waiting here that isn't in the account any more: it isn't thrown away with it, the person chooses whether to
   * make it again.
   */
  async _goneThere(event) {
    const { base } = await this.storage.getWaitingChange(event.id);
    if ((await this.storage.getConflicts()).some((item) => item.eventId === event.id && item.remote.deleted)) return;
    await this.storage.dropConflicts(event.id);
    const conflictId = await this.storage.recordConflict({ eventId: event.id, mutationId: "pending", base: base || event, local: event, remote: { deleted: true }, conflictingFields: ["deleted"] });
    await this.storage.setSyncState(event.id, "conflict");
    this._broadcast("calendar-conflict", { conflictId, eventId: event.id });
  }

  /** An event deleted here stays after all. What was changed in it before the delete and never went up waits for its upload again. */
  async _bringBack({ id, eventId }) {
    const { base } = await this.storage.getWaitingChange(eventId);
    await this.storage.deleteMutation(id);
    await this.storage.setSyncState(eventId, "clean", { restore: true });
    const event = await this.storage.getEvent(eventId), changed = event && base ? [...askedDifferences(event, base), ...(differs("attendees", event, base) ? ["attendees"] : [])] : [];
    if (!changed.length) return;
    await this.storage.setSyncState(eventId, "pending_update");
    await this.storage.enqueueMutation({ eventId, calendarId: event.calendarId, operation: "update", scope: event.isRecurringMaster ? "series" : "event", payload: Object.fromEntries(changed.map((name) => [name, event[name]])),
      baseProviderEtag: event.providerEtag, baseSnapshot: base, notifyAttendees: this._quiet(await this.storage.getCalendar(event.calendarId), "all") });
  }

  /** Takes away an event that is gone at the account. */
  async _goneFromHere(eventId) {
    const event = await this.storage.getEvent(eventId);
    if (!event) return; // a day that went with its series
    await this._keepWaitingDays(event);
    await this.storage.deleteEvent(eventId, true);
  }

  /** The days of a series that is gone at the account: one with a change waiting here stays, on its own, until the person chose. */
  async _keepWaitingDays(series) {
    if (!series.isRecurringMaster) return;
    for (const day of await this.storage.getExceptionsForMaster(series.providerEventId, series.calendarId, series.id)) {
      if (day.status === "cancelled" || !(await this.storage.getWaitingChange(day.id)).edited) continue;
      await this._goneThere(day);
      await this.storage.updateEvent(day.id, { isRecurrenceException: false, recurringParentProviderId: null, originalStartAt: null, originalStartDate: null });
    }
  }

  /** Whether somebody else invited to it. An organiser who can't be told is somebody else. */
  _othersMeeting(event) {
    const organizer = event.attendees?.find((guest) => guest.isOrganizer);
    return organizer ? !organizer.isSelf : Boolean(event.organizerEmail && event.attendees?.length);
  }

  /** What becomes of the guests when an event that is gone in the account is made there again: "invited-again", "left-out", or null. */
  _guestsMadeAgain(event, calendar) {
    if (!event.attendees?.some((guest) => !guest.isSelf)) return null;
    if (this._othersMeeting(event)) return "left-out";
    return this._quiet(calendar, "all") === "all" ? "invited-again" : null;
  }

  /**
   * The person keeps an event the account no longer has: it is made there again as a new one, a series with its changed days. Somebody
   * else's meeting comes back without its guests: they were told that it is off, and it isn't this person's to invite to.
   */
  async _makeAgain(event) {
    const others = this._othersMeeting(event), own = (item) => (others ? { ...item, attendees: [], organizerName: null, organizerEmail: null, userResponse: null } : item);
    const calendar = await this.storage.getCalendar(event.calendarId), notifyAttendees = this._quiet(calendar, "all");
    const days = event.isRecurringMaster ? await this.storage.getExceptionsForMaster(event.providerEventId, event.calendarId, event.id) : [], key = (day) => day.originalStartAt || day.originalStartDate;
    const out = days.filter((day) => day.status === "cancelled").map(key), { exdate } = RecurrenceEngine.recurrenceOf(event);
    const recurrence = event.isRecurringMaster ? { ...event.recurrence, ...(out.length ? { exdate: [...new Set([...exdate, ...out])].sort() } : {}) } : null;
    await this._dropWaiting(event, { split: false });
    const made = await this.createEvent({ ...own(this._newInvitation(this._occurrenceBase(event))), recurrence, recurringParentProviderId: null, isRecurrenceException: false, originalStartAt: null, originalStartDate: null, notifyAttendees }, { quiet: true, own: event.own ?? null });
    await this._carryDays(calendar, made, days.filter((day) => day.status !== "cancelled").map(own), (day) => day, notifyAttendees);
    await this._forget(event);
    return made;
  }

  /** An event with what the person wrote in its place; it stays in its calendar. */
  _written(event, patch) {
    const { calendarId: _calendar, ...fields } = withRule(event, withoutMark(patch || {}));
    for (const kind of ["allDay", "visibility", "availability"]) if (fields[kind] === null) delete fields[kind]; // null says nothing about these
    return { ...event, ...fields, ...ownAfter(fields) };
  }

  /** Takes away an event the account doesn't have: a day leaves its series. */
  async _forget(event) {
    await this.storage.dropMutations(event.id, this._uploading);
    if (event.isRecurrenceException && event.recurringParentProviderId) await this.storage.updateEvent(event.id, { status: "cancelled", syncState: "clean" });
    else await this.storage.deleteEvent(event.id, true);
  }

  /**
   * Forgets what waits to be sent for an event. When "this and following" had split it (`split`), the second part, which isn't in the
   * account yet, and the days taken away for it belong to the same change and go back too.
   */
  async _dropWaiting(event, { split = true } = {}) {
    // Once the shortened series is in the account, its second part has to follow.
    if (split && (await this.storage.getWaitingChange(event.id)).fields.includes("recurrence")) {
      for (const { id, eventId, operation, payload, baseSnapshot } of await this.storage.getSplit(event.id)) {
        await this.storage.deleteMutation(id);
        if (operation === "create") { await this.storage.dropMutations(eventId); await this.storage.deleteEvent(eventId, true); }
        else if (baseSnapshot?.isRecurrenceException) await this.storage.updateEvent(eventId, { status: payload.status || "confirmed", syncState: "clean" });
        else await this.storage.deleteEvent(eventId, true);
      }
    }
    await this.storage.dropChanges(event.id, this._uploading);
  }

  /** An event deleted here that somebody changed in the account since: it is shown again, and the person chooses. */
  async _changedBeforeDelete(mut, event, there) {
    const base = mut.baseSnapshot;
    // Our own change, sent just before the delete, is the version here: nobody else's.
    if (!base || (there.providerEtag && [base.providerEtag, event.providerEtag].includes(there.providerEtag))) return false;
    const changed = askedDifferences(there, base, { contentOnly: true }).filter((name) => differs(name, there, event));
    if (!changed.length) return false;
    await this.storage.dropConflicts(event.id);
    const conflictId = await this.storage.recordConflict({ eventId: event.id, mutationId: mut.id, base, local: { ...base, deleted: true }, remote: there, conflictingFields: ["deleted", ...changed] });
    await this.storage.setSyncState(event.id, "conflict", { restore: true });
    if (mut.payload?.change === "delete") await this.storage.updateEvent(event.id, { status: mut.payload.status || "confirmed" });
    this._broadcast("calendar-conflict", { conflictId, eventId: event.id });
    return true;
  }

  /**
   * Brings a change that waits here together with the account's version of the event. "same": nothing happened there. "joined": what
   * only the account changed is here now. "arrived": the account has the change already. "conflict": the person has to choose.
   */
  async _detectConflict(localEvent, remoteEvent) {
    // The same version our change was made on: nothing happened there meanwhile.
    const asked = localEvent.syncState === "conflict" ? (await this.storage.getConflicts()).find((item) => item.eventId === localEvent.id)?.remote : localEvent;
    if (remoteEvent.providerEtag && remoteEvent.providerEtag === asked?.providerEtag) return localEvent.syncState === "conflict" ? "conflict" : "same";
    const { base, fields, ids, onlyEdits } = await this.storage.getWaitingChange(localEvent.id);
    // Only what both sides changed, to different things, is a question for the person.
    const theirs = base ? askedDifferences(remoteEvent, base) : null, mine = base ? askedDifferences(localEvent, base) : null;
    const conflictingFields = askedDifferences(localEvent, remoteEvent).filter((name) => !base || (theirs.includes(name) && mine.includes(name)));
    await this.storage.dropConflicts(localEvent.id);

    if (conflictingFields.length > 0) {
      const conflictId = await this.storage.recordConflict({
        eventId: localEvent.id,
        mutationId: "pending",
        base: base || localEvent,
        local: localEvent,
        remote: remoteEvent,
        conflictingFields
      });
      await this.storage.updateEvent(localEvent.id, { syncState: "conflict" });
      this._broadcast("calendar-conflict", { conflictId, eventId: localEvent.id });
      return "conflict";
    }
    if (onlyEdits && hasAlready(fields, localEvent, remoteEvent)) {
      // Sent before, and the answer was lost; sending it again could mail the guests again.
      for (const id of ids) if (id !== this._uploading) await this.storage.deleteMutation(id); // not one that came since
      await this.storage.updateEvent(localEvent.id, { ...remoteEvent, status: undefined, syncState: "clean" });
      return "arrived";
    }
    // What only the account changed is taken over; what was changed here stays and is still sent. The status stays: it may have been deleted here just now.
    await this.storage.updateEvent(localEvent.id, { ...this._takenOver(fields, localEvent, remoteEvent, base), syncState: "pending_update" });
    return "joined";
  }

  /** The account's version without `fields`, the ones changed here, except for what can be joined. */
  _takenOver(fields, here, there, base) {
    const TIMES = ["allDay", "startAtUtc", "endAtUtc", "startDate", "endDate", "startTimezone", "endTimezone"], timed = TIMES.some((name) => name !== "startTimezone" && name !== "endTimezone" && name !== "allDay" && fields.includes(name));
    return { ...Object.fromEntries(Object.entries(there).filter(([name]) => name !== "status" && !fields.includes(name) && !(timed && TIMES.includes(name)))), ...this._joined(fields, here, there, base) };
  }

  /** Lists that both sides may have changed at different places: the guests, and the days taken out of a series. */
  _joined(fields, here, there, base) {
    const attendees = fields.includes("attendees") && base ? { attendees: guestsAfter(there.attendees || [], here.attendees || [], base.attendees || []).map(({ id: _row, eventId: _event, ...guest }) => guest) } : {};
    return { ...attendees, ...this._joinedDays(fields, here, there, base) };
  }

  _joinedDays(fields, here, there, base) {
    if (!fields.includes("recurrence") || !here.recurrence || !there.recurrence) return {};
    const out = RecurrenceEngine.recurrenceOf(here).exdate, before = base ? RecurrenceEngine.recurrenceOf(base).exdate : [];
    const added = RecurrenceEngine.recurrenceOf(there).exdate.filter((key) => !out.includes(key) && !before.includes(key));
    return added.length ? { recurrence: { ...here.recurrence, exdate: [...out, ...added].sort() } } : {};
  }

  /** Events changed here and in the account, about the same thing, that wait for the person's choice: each with both versions of it. */
  async listConflicts() {
    const out = [];
    for (const { id, eventId, conflictingFields, local, remote } of await this.storage.getConflicts()) {
      const event = await this.storage.getEvent(eventId);
      if (event?.syncState !== "conflict") continue;
      const calendar = await this.storage.getCalendar(event.calendarId);
      const version = (item) => Object.fromEntries(["title", "location", "description", "allDay", "startAtUtc", "endAtUtc", "startDate", "endDate", "startTimezone", "recurrence", "reminders", "visibility", "availability", "conference"].map((name) => [name, item[name] ?? null]));
      out.push({ id, eventId, title: event.title, calendarName: calendar?.name || null, fields: conflictingFields, here: { ...version(event), deleted: Boolean(local.deleted) }, account: { ...version(remote), deleted: Boolean(remote.deleted) }, guests: remote.deleted ? this._guestsMadeAgain(event, calendar) : null });
    }
    return out;
  }

  /** What a person is asked about a calendar as a whole, because a sync would delete many events: [{ calendarId, calendarName, kind, count, text, choices }]. */
  async listSyncQuestions() {
    const online = (await this.storage.getCalendars()).filter((calendar) => calendar.providerType !== "local");
    return (await Promise.all(online.map(async (calendar) => (await this._questions(calendar)).map((question) => ({ calendarId: calendar.id, calendarName: calendar.name, ...question }))))).flat();
  }

  async _questions(calendar) {
    if (await this._leftBehind(calendar)) return [{ kind: "account-gone", count: await this.storage.countEvents(calendar.id), ...CALENDAR_QUESTIONS["account-gone"] }];
    return this.losses.questions(calendar.id);
  }

  /** A question about a whole calendar is told once; it stays in Calendar until it is answered. */
  async _notifyQuestion(calendarId, kind) {
    try {
      const question = (await this.losses.questions(calendarId)).find((item) => item.kind === kind); // after the count is kept
      if (!question) return;
      this._broadcast("calendar-events-changed", { calendarIds: [calendarId], eventIds: [] });
      const notifications = await this.appServer?.getService?.("OSNotificationService");
      if (!notifications?.addNotification) return;
      const t = await serverText(this.appServer), calendar = await this.storage.getCalendar(calendarId);
      await notifications.addNotification({ title: t("Calendar"), text: t(CALENDAR_QUESTIONS[kind].text, { calendar: calendar?.name || t("Calendar"), count: question.count }),
        appName: "Calendar", icon: "appmage-calendar", appId: "org.appmage.Calendar", category: "calendar" });
    } catch (error) { this.log?.warn?.("The question about a calendar was not shown", { error: error?.message }); }
  }

  answerSyncQuestion(answer) { return this.changesBegun.run(() => this._answerSyncQuestion(answer)); }
  async _answerSyncQuestion({ calendarId, choice }) {
    const calendar = await this.storage.getCalendar(calendarId);
    const question = calendar && (await this._questions(calendar)).find((item) => item.choices.includes(choice));
    if (!question) throw Object.assign(new Error("There is no such question about this calendar any more. Nothing was changed."), { code: "NO_SUCH_QUESTION" });
    if (question.kind === "account-gone") return { calendarId, choice, count: await this._answerLeftBehind(calendar, choice) };
    await this._assertStays(calendar);
    const count = await this.losses.answer(calendarId, choice);
    this._processMutationQueue().catch(() => {});
    this.reminderEngine?.reschedule().catch(() => {});
    this._broadcast("calendar-events-changed", { calendarIds: [calendarId], eventIds: [] });
    return { calendarId, choice, count };
  }

  resolveConflict(...answer) { return this.changesBegun.run(() => this._resolveConflict(...answer)); }
  async _resolveConflict(conflictId, resolution, manualPayload = null) {
    const conflicts = await this.storage.getConflicts("unresolved");
    const conflict = conflicts.find(c => c.id === conflictId);
    if (!conflict) throw new Error(`Conflict not found: ${conflictId}`);
    await this._assertStays(await this.storage.getCalendar((await this.storage.getEvent(conflict.eventId))?.calendarId));

    if (conflict.remote.deleted) {
      const event = await this.storage.getEvent(conflict.eventId);
      if (event && resolution === "remote") { await this._dropWaiting(event); await this._forget(event); }
      else if (event) await this._makeAgain(resolution === "manual" ? this._written(event, manualPayload) : event);
      this._processMutationQueue().catch(() => {});
    } else if (conflict.local.deleted && resolution === "local") {
      // Deleted all the same. The account's version is known now, and only a newer one is a question again.
      const { isRecurrenceException: day } = await this.storage.getEvent(conflict.eventId);
      await this.storage.updateMutation(conflict.mutationId, { baseSnapshot: conflict.remote });
      if (day) await this.storage.updateEvent(conflict.eventId, { status: "cancelled", syncState: "pending_update" });
      else await this.storage.deleteEvent(conflict.eventId, false);
      this._processMutationQueue().catch(() => {});
    } else if (resolution === "local") {
      // The account's version is known now; asking again about the same one would never end. What only the account changed comes here: the
      // question didn't show it, and our change would undo it there.
      const event = await this.storage.getEvent(conflict.eventId), { base, fields } = await this.storage.getWaitingChange(conflict.eventId);
      if (event) await this.storage.updateEvent(event.id, { ...(fields.length ? this._takenOver(fields, event, conflict.remote, base) : {}), syncState: "pending_update", providerEtag: conflict.remote.providerEtag });
      this._processMutationQueue().catch(() => {});
    } else if (resolution === "remote") {
      await this._dropWaiting({ id: conflict.eventId }); // or our change would still go up
      await this.storage.updateEvent(conflict.eventId, { ...conflict.remote, own: conflict.remote.own === true, syncState: "clean" });
    } else if (resolution === "manual" && manualPayload) {
      if (conflict.local.deleted) { // it stays after all, so the delete doesn't go up
        await this._dropWaiting({ id: conflict.eventId });
        await this.storage.updateEvent(conflict.eventId, { ...conflict.remote, own: conflict.remote.own === true, syncState: "clean" });
      } else await this.storage.updateEvent(conflict.eventId, { syncState: "pending_update" });
      const event = await this.storage.getEvent(conflict.eventId);
      await this.updateEvent(conflict.eventId, manualPayload, event.isRecurringMaster ? "series" : "event", this._quiet(await this.storage.getCalendar(event.calendarId), "all"));
    }

    await this.storage.resolveConflict(conflictId, resolution, manualPayload);
    this._broadcast("calendar-events-changed", { eventIds: [conflict.eventId] });
  }

  // --- ICS IMPORT & EXPORT ---

  importIcs(...file) { return this.changesBegun.run(() => this._importIcs(...file)); }
  async _importIcs(icsContent, targetCalendarId) {
    const { events: parsedEvents, withoutTime } = IcsParserSerializer.readIcs(icsContent);
    if (parsedEvents.length === 0) return { count: 0, withoutTime, events: [] };

    let calId = targetCalendarId;
    if (!calId) {
      const defaultCal = await this.storage.ensureDefaultLocalCalendar();
      calId = defaultCal.id;
    }

    const created = [];
    try {
      // Keeping a copy of somebody's file invites nobody again.
      for (const evt of parsedEvents) created.push(await this.createEvent({ ...withoutEarlyEnd(evt), calendarId: calId, notifyAttendees: "none" }, { own: false, quiet: true }).catch((error) => {
        throw error.code === "EVENT_TIME_INVALID" ? Object.assign(new Error(`"${evt.title}": ${error.message}`), { code: error.code }) : error;
      }));
    } catch (error) {
      // The whole file or nothing: trying again would otherwise add the first part twice.
      for (const { id } of created) await this.storage.deleteEvent(id, true).catch(() => {});
      throw error;
    }
    // Told once for the whole file, not for each of its events.
    this._processMutationQueue().catch(() => {});
    this.reminderEngine?.reschedule().catch(() => {});
    this._broadcast("calendar-events-changed", { calendarIds: [calId], eventIds: created.slice(0, 50).map((event) => event.id) });
    return { count: created.length, withoutTime, events: created.slice(0, 50) };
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
    // Without a calendar: the ones shown, as the window's choice says.
    const shown = await this._queryCalendarIds();
    const allEvents = shown.length ? await this.storage.getEventsInRange({ calendarIds: shown }) : [];
    return IcsParserSerializer.serializeIcs(allEvents);
  }

  /** Tells every open window and the panel (shared/event-topics.js). */
  // events: calendar-calendars-changed, calendar-events-changed, calendar-sync-state-changed, calendar-conflict
  _broadcast(eventName, payload) { this.appServer?.io?.emit?.(eventName, payload); }
}
