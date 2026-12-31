// The calendars of a Microsoft account, over Microsoft Graph v1.0. Graph lists changes only for a stretch of the main calendar
// (calendarView/delta), so every calendar is read by the versions of its events: `changeKey` names one, and the changed days of a series
// change the series' own.
import { guestsAfter } from "../guestList.js";
import { requireList } from "../../helpers/sync-loss-guard.js";
import { RecurrenceEngine } from "../../calendar/RecurrenceEngine.js";
import { graphRecurrence, ruleOf, zoneOfGraph } from "./graphRecurrence.js";
import { windowsZone, zoneNamed } from "./zoneNames.js";

/** Names of this program's own values on an event (named MAPI properties in the public strings set). */
const own = (name) => `String {00020329-0000-0000-C000-000000000046} Name ${name}`;
const OWN_ID = own("appmageEventId"), OWN_LINK = own("appmageMeetingUrl");
const FIELDS = "id,changeKey,type,subject,body,location,start,end,isAllDay,originalStartTimeZone,originalEndTimeZone,recurrence,seriesMasterId,originalStart,organizer,isOrganizer,attendees,responseStatus,isCancelled,showAs,sensitivity,isReminderOn,reminderMinutesBeforeStart,isOnlineMeeting,onlineMeeting,iCalUId,lastModifiedDateTime,occurrenceId";
const OWN_VALUES = `singleValueExtendedProperties($filter=id eq '${OWN_ID}' or id eq '${OWN_LINK}')`;
// Ids stay the same when an event moves to another calendar; text instead of HTML.
const PREFER = { Prefer: "IdType=\"ImmutableId\", outlook.body-content-type=\"text\"" };
const AT_ONCE = 4;
const DAY_MS = 86_400_000;
const ANSWERS = { accepted: "accepted", organizer: "accepted", tentativelyaccepted: "tentative", declined: "declined" };
const ACTIONS = { accepted: "accept", tentative: "tentativelyAccept", declined: "decline" };

const enc = encodeURIComponent;
const utc = (time) => { const value = time?.dateTime?.replace(/(\.\d{3})\d*$/u, "$1"); return value ? new Date(/Z$/u.test(value) ? value : `${value}Z`).toISOString() : null; };
const otherDay = (date, days) => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
const same = (address) => String(address || "").toLowerCase();
const sameTime = (wanted, there) => RecurrenceEngine.moment(Temporal.PlainDateTime.from(wanted.dateTime), zoneNamed(wanted.timeZone) || "UTC") === Date.parse(utc(there));
const gone = () => Object.assign(new Error("The account no longer has this day of the event"), { status: 404 });

export class GraphCalendars {
  /** @param {import("../providers/MicrosoftProvider.js").default} provider its `graph(credentials, onTokenRefreshed)` makes the requests */
  constructor(provider) { this.provider = provider; }

  #graph(credentials, onTokenRefreshed) {
    const graph = this.provider.graph(credentials, onTokenRefreshed);
    return (method, place, body = null) => graph.request(method, place, { body, headers: PREFER });
  }

  /** All pages of a list. */
  async #all(ask, place) {
    const out = [], seen = new Set();
    for (let link = place; link;) {
      if (seen.has(link)) throw new Error("The account sent the same page twice");
      seen.add(link);
      const page = await ask("GET", link);
      out.push(...requireList(page?.value, "Microsoft's answer"));
      link = page["@odata.nextLink"];
    }
    return out;
  }

  async fetchCalendars(credentials, onTokenRefreshed = null) {
    const list = await this.#all(this.#graph(credentials, onTokenRefreshed), "me/calendars?$top=100");
    return list.map((item) => {
      const change = item.canEdit === true;
      return {
        providerCalendarId: item.id, name: item.name || "Calendar", description: null, timezone: "UTC", color: /^#[0-9a-f]{6}$/iu.test(item.hexColor || "") ? item.hexColor : "#0078d4", foregroundColor: "#ffffff",
        isPrimary: item.isDefaultCalendar === true, isVisible: true, isHidden: false, accessRole: change ? "owner" : "reader",
        capabilities: { read: true, create: change, update: change, delete: change, respondToInvites: change, inviteAttendees: change, recurrence: change, editOccurrence: change, editFollowingOccurrences: change, reminders: true, conferenceLinks: true, createConference: false, attachments: false, freeBusy: true, specialEventTypes: ["default"], mailsGuests: true },
      };
    });
  }

  /** What changed since `cursor` (the versions of all events then), or everything. */
  async fetchCalendarEvents(credentials, calendarId, cursor = null, onTokenRefreshed = null) {
    const ask = this.#graph(credentials, onTokenRefreshed), before = cursor ? JSON.parse(cursor) : null, me = await this.#me(ask, credentials);
    const list = await this.#all(ask, `me/calendars/${enc(calendarId)}/events?$top=${before ? 500 : 50}&$select=${before ? "id,changeKey,type" : FIELDS}${before ? "" : `&$expand=${enc(OWN_VALUES)}`}`);
    const now = Object.fromEntries(list.map((item) => [item.id, item.changeKey]));
    const changed = list.filter((item) => before?.[item.id] !== item.changeKey), missing = Object.keys(before || {}).filter((id) => !(id in now)), removed = [];
    // Missing in the list is not gone: the calendar is asked for each of them.
    for (let from = 0; from < missing.length; from += AT_ONCE) {
      await Promise.all(missing.slice(from, from + AT_ONCE).map(async (id) => {
        const there = await ask("GET", `me/calendars/${enc(calendarId)}/events/${enc(id)}?$select=id`).catch((error) => { if (error.status === 404) return null; throw error; });
        if (there) now[id] = before[id]; else removed.push(id);
      }));
    }
    const events = [], replacedSeries = [...removed];
    for (let from = 0; from < changed.length; from += AT_ONCE) {
      await Promise.all(changed.slice(from, from + AT_ONCE).map(async (item) => {
        // The list has no days of a series; the series itself names those that were changed or cancelled.
        const event = before || item.type === "seriesMaster" ? await this.#read(ask, item.id).catch((error) => { if (error.status === 404) return null; throw error; }) : item;
        if (!event) { delete now[item.id]; removed.push(item.id); }
        else events.push(...this.#canonical(event, me));
        replacedSeries.push(item.id);
      }));
    }
    for (const id of new Set(removed)) events.push({ providerEventId: id, status: "cancelled", deletedAt: new Date().toISOString() });
    return { events, replacedSeries, nextSyncToken: JSON.stringify(now), nextPageToken: null, isFullResync: false };
  }

  /** One event, or one day of a series ({ seriesId, key }), as it is in the account now; null when it isn't there any more. */
  async fetchCalendarEvent(credentials, _calendarId, where, onTokenRefreshed = null) {
    const ask = this.#graph(credentials, onTokenRefreshed), me = await this.#me(ask, credentials);
    try {
      const event = await this.#read(ask, where.seriesId ? (await this.#day(ask, where.seriesId, where.key)).id : where);
      if (event.isCancelled) return null;
      if (!where.seriesId) return this.#canonical(event, me)[0];
      return { ...this.#one(event, me), recurringParentProviderId: where.seriesId, isRecurrenceException: true, ...(where.allDay ? { originalStartDate: where.key } : { originalStartAt: where.key }) };
    } catch (error) { if ([404, 410].includes(error.status)) return null; throw error; }
  }

  async #me(ask, credentials) {
    if (credentials?.email) return same(credentials.email);
    const me = await ask("GET", "me?$select=mail,userPrincipalName");
    return same(me.mail || me.userPrincipalName);
  }

  /** An event in full, a series with its changed (exceptionOccurrences) and cancelled days (cancelledOccurrences). */
  #read(ask, id) {
    return ask("GET", `me/events/${enc(id)}?$select=${FIELDS},cancelledOccurrences,exceptionOccurrences&$expand=${enc(`exceptionOccurrences,${OWN_VALUES}`)}`);
  }

  /** The event, then its changed days, as the calendar keeps them. */
  #canonical(event, me) {
    const zone = zoneOfGraph(event), rule = ruleOf(event.recurrence), allDay = event.isAllDay === true, master = this.#one(event, me);
    if (!rule) return [master];
    const exdate = (event.cancelledOccurrences || []).map((id) => this.#keyOf(/(\d{4}-\d{2}-\d{2})$/u.exec(id)?.[1], master, zone)).filter(Boolean).sort();
    const days = (event.exceptionOccurrences || []).filter((day) => day.originalStart).map((day) => ({ ...this.#one({ ...day, isAllDay: day.isAllDay ?? allDay }, me), recurringParentProviderId: event.id, isRecurrenceException: true,
      ...(allDay ? { originalStartDate: this.#originalDate(day.originalStart, zone) } : { originalStartAt: new Date(day.originalStart).toISOString() }) }));
    return [{ ...master, isRecurringMaster: true, recurrence: { rrule: [rule], ...(exdate.length ? { exdate } : {}) } }, ...days];
  }

  /** The original start of the day a series has on a date, in its own zone. */
  #keyOf(date, master, zone) {
    if (!date || master.allDay) return date || null;
    return new Date(RecurrenceEngine.moment(Temporal.PlainDate.from(date).toPlainDateTime(RecurrenceEngine.wallTime(Date.parse(master.startAtUtc), zone).toPlainTime()), zone)).toISOString();
  }

  /** The date of an all-day event's original start: midnight in the event's own zone, or in UTC. */
  #originalDate(at, zone) {
    const iso = new Date(at).toISOString();
    return iso.includes("T00:00:00.000") ? iso.slice(0, 10) : RecurrenceEngine.wallTime(Date.parse(iso), zone).toPlainDate().toString();
  }

  #one(event, me) {
    const allDay = event.isAllDay === true, startAt = utc(event.start), endAt = utc(event.end), zone = zoneNamed(event.recurrence?.range?.recurrenceTimeZone) || zoneNamed(event.originalStartTimeZone) || "UTC";
    const startDate = allDay ? this.#originalDate(startAt, zone) : null, value = (name) => event.singleValueExtendedProperties?.find((item) => same(item.id) === same(name))?.value || null;
    const organizer = event.organizer?.emailAddress, response = ANSWERS[same(event.responseStatus?.response)] || "needs_action";
    const attendees = (event.attendees || []).filter((guest) => guest.type !== "resource").map(({ emailAddress = {}, type, status }) => ({
      providerAttendeeId: null, email: emailAddress.address || "", displayName: emailAddress.name || emailAddress.address || "", role: type === "optional" ? "optional" : "required",
      responseStatus: ANSWERS[same(status?.response)] || "needs_action", isSelf: Boolean(me) && same(emailAddress.address) === me, isOrganizer: same(emailAddress.address) === same(organizer?.address), comment: null, additionalGuests: 0 }));
    // Microsoft doesn't list the organiser among the guests; without them the event would ask its own maker "Going?".
    if (attendees.length && organizer?.address && !attendees.some((guest) => guest.isOrganizer)) attendees.unshift({ providerAttendeeId: null, email: organizer.address, displayName: organizer.name || organizer.address, role: "required", responseStatus: "accepted", isSelf: event.isOrganizer === true, isOrganizer: true, comment: null, additionalGuests: 0 });
    const self = attendees.find((guest) => guest.isSelf);
    if (self && !self.isOrganizer && response !== "needs_action") self.responseStatus = response;
    const link = event.onlineMeeting?.joinUrl || value(OWN_LINK);
    return {
      providerEventId: event.id, appmageEventId: value(OWN_ID), providerEtag: event.changeKey || null, providerSequence: 0, providerUpdatedAt: event.lastModifiedDateTime || null, icalUid: event.iCalUId || null, eventKind: "default",
      status: event.isCancelled ? "cancelled" : "confirmed", title: event.subject || "(No Title)", description: event.body?.content?.trim() || null, location: event.location?.displayName || null,
      allDay, startDate, endDate: allDay ? [startDate, otherDay(this.#originalDate(endAt, zone), -1)].sort()[1] : null, startAtUtc: allDay ? null : startAt, endAtUtc: allDay ? null : endAt, startTimezone: allDay ? null : zone, endTimezone: allDay ? null : zoneNamed(event.originalEndTimeZone) || zone,
      organizerName: organizer?.name || organizer?.address || null, organizerEmail: organizer?.address || null, creatorName: null, creatorEmail: null,
      visibility: { private: "private", personal: "private", confidential: "confidential" }[event.sensitivity] || "default", availability: event.showAs === "free" ? "free" : "busy",
      conference: link ? { type: event.onlineMeeting?.joinUrl ? "microsoft_teams" : "link", joinUrl: link } : null, recurrence: null, recurringParentProviderId: null, originalStartAt: null, originalStartDate: null, isRecurringMaster: false, isRecurrenceException: false,
      userResponse: self ? self.responseStatus : null, attendees, reminders: event.isReminderOn ? [{ method: "os_notification", minutesBefore: Number(event.reminderMinutesBeforeStart) || 0, providerManaged: true }] : [],
      deletedAt: event.isCancelled ? event.lastModifiedDateTime || new Date().toISOString() : null,
    };
  }

  /** The changed fields as Graph has them. `there` is the event as it is in the account now, null for a new one. */
  #toGraph(change, there = null, guestsBefore = null) {
    const g = {}, values = [];
    if (change.title !== undefined) g.subject = change.title || "";
    if (change.description !== undefined && (change.description || "").trim() !== (there?.body?.content || "").trim()) {
      // The text of an online meeting holds its link; replacing it would switch the meeting off.
      if (there?.isOnlineMeeting) throw Object.assign(new Error("The text of a Teams meeting can only be changed in Teams or Outlook"), { status: 400 });
      g.body = { contentType: "text", content: change.description || "" };
    }
    if (change.location !== undefined) g.location = { displayName: change.location || "" };
    if (change.availability !== undefined && (change.availability === "free") !== (there?.showAs === "free")) g.showAs = change.availability === "free" ? "free" : "busy";
    if (change.visibility !== undefined) g.sensitivity = { private: "private", confidential: "confidential" }[change.visibility] || "normal";
    if (change.allDay && change.startDate) {
      const time = (date) => ({ dateTime: `${date}T00:00:00`, timeZone: "UTC" });
      Object.assign(g, { isAllDay: true, start: time(change.startDate), end: time(otherDay(change.endDate || change.startDate, 1)) });
    } else if (change.startAtUtc) {
      const time = (at, zone) => ({ dateTime: RecurrenceEngine.wallTime(Date.parse(at), zone).toString({ smallestUnit: "second" }), timeZone: windowsZone(zone) }), zone = RecurrenceEngine.zoneOf(change);
      Object.assign(g, { isAllDay: false, start: time(change.startAtUtc, zone), end: time(change.endAtUtc || change.startAtUtc, change.endTimezone ? RecurrenceEngine.zoneOf({ startTimezone: change.endTimezone }) : zone) });
    }
    // A start sent again, though the same, can make Microsoft forget the changed days of a series.
    if (there && g.start && g.isAllDay === (there.isAllDay === true) && ["start", "end"].every((name) => sameTime(g[name], there[name]))) for (const name of ["start", "end", "isAllDay"]) delete g[name];
    if (Array.isArray(change.attendees)) {
      const maker = same(there?.organizer?.emailAddress?.address), wanted = change.attendees.filter((guest) => guest.email && !guest.isOrganizer && same(guest.email) !== maker && !(guest.isSelf && !there));
      const people = (there?.attendees || []).filter((guest) => guest.type !== "resource");
      g.attendees = [...guestsAfter(people, wanted, guestsBefore, (guest) => guest.emailAddress?.address).map((guest) => (guest.emailAddress ? guest : { emailAddress: { address: guest.email, name: guest.displayName || guest.email }, type: guest.role === "optional" ? "optional" : "required" })),
        ...(there?.attendees || []).filter((guest) => guest.type === "resource")];
    }
    if (Array.isArray(change.reminders)) {
      // Microsoft keeps one reminder: the earliest.
      g.isReminderOn = change.reminders.length > 0;
      if (g.isReminderOn) g.reminderMinutesBeforeStart = Math.max(...change.reminders.map((item) => item.minutesBefore ?? 10));
    }
    if (change.id) values.push({ id: OWN_ID, value: change.id });
    if (change.conference !== undefined && change.conference?.joinUrl !== there?.onlineMeeting?.joinUrl && (change.conference || there)) values.push({ id: OWN_LINK, value: change.conference?.joinUrl || " " });
    if (values.length) g.singleValueExtendedProperties = values;
    return g;
  }

  async createCalendarEvent(credentials, calendarId, event, onTokenRefreshed = null) {
    const ask = this.#graph(credentials, onTokenRefreshed), place = `me/calendars/${enc(calendarId)}/events`;
    const body = { ...this.#toGraph(event), recurrence: graphRecurrence(event) || undefined, transactionId: event.id };
    // A create whose answer was lost is sent again: its event is looked for first, by the id it got here.
    const [there] = requireList((await ask("GET", `${place}?$select=id,changeKey&$filter=${enc(`singleValueExtendedProperties/any(ep: ep/id eq '${OWN_ID}' and ep/value eq '${event.id}')`)}`))?.value, "Microsoft's answer");
    const made = there || await ask("POST", place, body);
    // The days taken out of a series are taken out one by one there.
    const { exdate } = body.recurrence ? RecurrenceEngine.recurrenceOf(event) : { exdate: [] };
    for (const key of exdate) await this.#deleteDay(ask, made.id, key);
    return { providerEventId: made.id, providerEtag: made.changeKey || null };
  }

  async updateCalendarEvent(credentials, _calendarId, id, patch, _scope = "event", onTokenRefreshed = null, { guestsBefore = null } = {}) {
    return this.#update(this.#graph(credentials, onTokenRefreshed), id, patch, guestsBefore);
  }

  async #update(ask, id, patch, guestsBefore = null) {
    const there = await this.#read(ask, id), body = this.#toGraph(patch, there, guestsBefore);
    if (patch.recurrence !== undefined && !there.seriesMasterId) {
      const wanted = graphRecurrence(patch), had = there.recurrence, plain = (item) => JSON.stringify(item && [ruleOf(item), item.range?.startDate]);
      if (plain(wanted) !== plain(had || null)) body.recurrence = wanted;
    }
    const made = Object.keys(body).length ? await ask("PATCH", `me/events/${enc(id)}`, body) : there;
    const wanted = patch.recurrence ? RecurrenceEngine.recurrenceOf(patch).exdate : [];
    if (body.recurrence) await this.#restoreDays(ask, there, wanted);
    else if (wanted.length) { const [{ recurrence }] = this.#canonical(there, ""); for (const key of wanted) if (!recurrence?.exdate?.includes(key)) await this.#deleteDay(ask, id, key); }
    return { providerEventId: id, providerEtag: made.changeKey || null };
  }

  /** A new rule makes Microsoft forget the series' changed and cancelled days: those it still has get back what they had. */
  async #restoreDays(ask, before, wantedOut) {
    const now = await this.#read(ask, before.id), [series, ...days] = this.#canonical(now, ""), [old] = this.#canonical(before, "");
    const out = new Set([...wantedOut, ...(old.recurrence?.exdate || [])]);
    for (const key of out) if (!series.recurrence?.exdate?.includes(key)) await this.#deleteDay(ask, before.id, key);
    for (const day of before.exceptionOccurrences || []) {
      const key = series.allDay ? this.#originalDate(day.originalStart, zoneOfGraph(before)) : new Date(day.originalStart).toISOString();
      if (out.has(key) || days.some((item) => (item.originalStartAt || item.originalStartDate) === key)) continue;
      const found = await this.#day(ask, before.id, key).catch((error) => { if (error.status === 404) return null; throw error; });
      if (found) await ask("PATCH", `me/events/${enc(found.id)}`, Object.fromEntries(["subject", "body", "location", "start", "end", "isAllDay", "attendees", "showAs", "sensitivity", "isReminderOn", "reminderMinutesBeforeStart"].filter((name) => day[name] !== undefined && day[name] !== null).map((name) => [name, day[name]])));
    }
  }

  /** The account's own event for one day of a series, named by its original start; 404 when the series has no such day. */
  async #day(ask, seriesId, key) {
    const allDay = !key.includes("T"), at = allDay ? Date.parse(`${key}T00:00:00Z`) : Date.parse(key), time = (ms) => new Date(ms).toISOString().slice(0, 19);
    const is = (item) => { const start = item.originalStart || utc(item.start); return allDay ? this.#originalDate(start, zoneOfGraph(item)) === key : Date.parse(start) === at; };
    const inWindow = await this.#all(ask, `me/events/${enc(seriesId)}/instances?startDateTime=${time(at - DAY_MS)}&endDateTime=${time(at + 2 * DAY_MS)}&$select=id,originalStart,start,isAllDay,originalStartTimeZone,isCancelled`);
    const found = inWindow.find((item) => !item.isCancelled && is(item)) || ((await this.#read(ask, seriesId)).exceptionOccurrences || []).find(is); // moved far away
    if (!found) throw gone();
    return found;
  }

  async #deleteDay(ask, seriesId, key) {
    try { await ask("DELETE", `me/events/${enc((await this.#day(ask, seriesId, key)).id)}`); }
    catch (error) { if (![404, 410].includes(error.status)) throw error; } // not there any more
  }

  async deleteCalendarEvent(credentials, _calendarId, id, onTokenRefreshed = null) {
    await this.#graph(credentials, onTokenRefreshed)("DELETE", `me/events/${enc(id)}`);
  }

  async respondCalendarEvent(credentials, _calendarId, id, response, onTokenRefreshed = null) {
    return this.#respond(this.#graph(credentials, onTokenRefreshed), id, response);
  }

  async #respond(ask, id, response) {
    const missing = (error) => { if (error.status === 404) return null; throw error; };
    // Sent before, and the answer was lost: the organiser isn't mailed twice. A declined event is gone from the calendar then.
    const before = await ask("GET", `me/events/${enc(id)}?$select=id,changeKey,responseStatus`).catch(missing);
    if (!before && response === "declined") return { providerEventId: id, providerEtag: null };
    if (before && ANSWERS[same(before.responseStatus?.response)] === response) return { providerEventId: id, providerEtag: before.changeKey || null };
    await ask("POST", `me/events/${enc(id)}/${ACTIONS[response]}`, { sendResponse: true });
    // A declined event is taken off the calendar at Microsoft.
    const now = await ask("GET", `me/events/${enc(id)}?$select=id,changeKey`).catch(missing);
    return { providerEventId: id, providerEtag: now?.changeKey || null };
  }

  async updateCalendarOccurrence(credentials, _calendarId, { seriesId, key }, patch, onTokenRefreshed = null, { guestsBefore = null } = {}) {
    const ask = this.#graph(credentials, onTokenRefreshed);
    return this.#update(ask, (await this.#day(ask, seriesId, key)).id, { ...patch, recurrence: undefined }, guestsBefore);
  }

  async deleteCalendarOccurrence(credentials, _calendarId, { seriesId, key }, onTokenRefreshed = null) {
    await this.#deleteDay(this.#graph(credentials, onTokenRefreshed), seriesId, key);
  }

  async respondCalendarOccurrence(credentials, _calendarId, { seriesId, key }, response, onTokenRefreshed = null) {
    const ask = this.#graph(credentials, onTokenRefreshed);
    return this.#respond(ask, (await this.#day(ask, seriesId, key)).id, response);
  }
}
