// An iCalendar object of an online calendar (RFC 5545), read and changed without losing what this program doesn't know: every
// component, property and parameter that isn't changed is written back as it was. For .ics files a person opens or
// exports see calendar/IcsParserSerializer.js.
import { guestsAfter } from "../guestList.js";
import { RecurrenceEngine } from "../../calendar/RecurrenceEngine.js";
import { systemTimeZone } from "../../helpers/system-time-zone.js";
import { Component, Property, escapeText as escape, fold, readComponent, unescapeText as unescape } from "../dav/contentLines.js";
import { zoneDefinition, zoneLike, zoneNamed } from "./zoneNames.js";

const bare = (text) => String(text ?? "").replace(/[\u0000-\u001f\u007f]/gu, "");
const quoted = (text) => `"${bare(text).replaceAll("\"", "'")}"`;
const otherDay = (date, days) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const dateText = (value) => `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`;
const basicUtc = (iso) => new Date(iso).toISOString().replace(/[-:]|\.\d{3}/gu, "");
const ANSWERS = { ACCEPTED: "accepted", DECLINED: "declined", TENTATIVE: "tentative" };
const VIDEO = ["CONFERENCE", "X-GOOGLE-CONFERENCE", "X-MICROSOFT-SKYPETEAMSMEETINGURL"];

function durationMs(text) {
  const parts = /^([+-]?)P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/iu.exec(String(text).trim());
  if (!parts) return null;
  const [weeks, days, hours, minutes, seconds] = parts.slice(2).map((value) => Number(value || 0));
  return (parts[1] === "-" ? -1 : 1) * ((((weeks * 7 + days) * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000;
}

/** One calendar object: an event, with the days of it that were changed on their own. `self` are the person's own addresses. */
export class IcsDocument {
  constructor(calendar, self = []) { this.calendar = calendar; this.self = new Set(self.map((address) => address.toLowerCase())); this._zones = new Map(); }

  /** Whether the text is no whole calendar object: empty, cut off, another page, or an event without a start. Not the same as "no event". */
  static unreadable(text) { return !/BEGIN:VCALENDAR/iu.test(text) || !/^END:VCALENDAR\s*$/imu.test(text) || (/^BEGIN:VEVENT\s*$/imu.test(text) && !IcsDocument.parse(text)); }

  /** null for an object that holds no event (a task, a note) or can't be read. */
  static parse(text, self) {
    const calendar = readComponent(text, "VCALENDAR");
    return calendar?.parts.some((part) => part.name === "VEVENT" && part.get("DTSTART")) ? new IcsDocument(calendar, self) : null;
  }

  static create(uid, self) {
    const calendar = new Component("VCALENDAR"), event = new Component("VEVENT");
    calendar.props = ["VERSION:2.0", "PRODID:-//AppMageOS//Calendar//EN", "CALSCALE:GREGORIAN"].map((line) => Property.read(line));
    calendar.parts = [event];
    event.set("UID", bare(uid));
    return new IcsDocument(calendar, self);
  }

  toString() { return `${this.calendar.lines().map(fold).join("\r\n")}\r\n`; }

  get events() { return this.calendar.parts.filter((part) => part.name === "VEVENT"); }
  get master() { return this.events.find((part) => !part.get("RECURRENCE-ID")) || null; }
  get uid() { return this.events[0]?.get("UID")?.value || null; }
  day(key) { return this.events.find((part) => part.get("RECURRENCE-ID") && this.keyOf(part) === key) || null; }

  /** The IANA zone a TZID in this object means. */
  zone(tzid) {
    if (!tzid) return systemTimeZone();
    if (!this._zones.has(tzid)) {
      const described = this.calendar.parts.find((part) => part.name === "VTIMEZONE" && part.get("TZID")?.value === tzid);
      const last = (name) => described?.parts.filter((part) => part.name === name).sort((a, b) => ((a.get("DTSTART")?.value || "") < (b.get("DTSTART")?.value || "") ? 1 : -1))[0];
      const standard = last("STANDARD") || last("DAYLIGHT"), daylight = last("DAYLIGHT");
      const like = () => (standard ? zoneLike({ standard: standard.get("TZOFFSETTO")?.value.slice(0, 5), daylight: (daylight || standard).get("TZOFFSETTO")?.value.slice(0, 5), rules: [standard, daylight].map((part) => part?.get("RRULE")?.value).filter(Boolean) }) : "");
      this._zones.set(tzid, zoneNamed(tzid) || zoneNamed(described?.get("X-LIC-LOCATION")?.value) || like() || systemTimeZone());
    }
    return this._zones.get(tzid);
  }

  /** A date or time property: { date } or { at, zone }. */
  _time(property) {
    const value = property?.value.trim().toUpperCase().replace(/[-:]/gu, "");
    if (!/^\d{8}(T\d{6}Z?)?$/u.test(value || "")) return null;
    if (value.length === 8) return { date: dateText(value) };
    const utc = value.endsWith("Z"), zone = utc ? "UTC" : this.zone(property.param("TZID"));
    const wall = Temporal.PlainDateTime.from(`${dateText(value)}T${value.slice(9, 11)}:${value.slice(11, 13)}:${value.slice(13, 15).replace("60", "59")}`);
    return { at: new Date(RecurrenceEngine.moment(wall, zone)).toISOString(), zone };
  }

  /** The original start of a changed day, as the calendar names it: an instant, or a date for an all-day event. */
  keyOf(part) {
    const time = this._time(part.get("RECURRENCE-ID")), master = this.master, start = master && this._time(master.get("DTSTART"));
    if (!time) return null;
    // Some programs write only the date for a day of a timed event.
    if (time.date && start?.at) return new Date(RecurrenceEngine.moment(Temporal.PlainDate.from(time.date).toPlainDateTime(RecurrenceEngine.wallTime(Date.parse(start.at), start.zone).toPlainTime()), start.zone)).toISOString();
    if (time.at && start?.date) return RecurrenceEngine.wallTime(Date.parse(time.at), time.zone).toPlainDate().toString();
    return time.date || time.at;
  }

  /** All events of the object: the event, then its changed days. `id` names the object at the account. */
  toCanonical(id, etag) {
    const master = this.master;
    return this.events.map((part) => this._event(part, id, etag, master)).filter(Boolean);
  }

  _event(part, id, etag, master) {
    const start = this._time(part.get("DTSTART")), day = part !== master, key = day ? this.keyOf(part) : null;
    if (!start || (day && !key)) return null;
    const allDay = Boolean(start.date), end = this._time(part.get("DTEND")), length = durationMs(part.get("DURATION")?.value || "") ?? (allDay ? 86_400_000 : 0);
    const text = (name) => { const value = part.get(name)?.value; return value ? unescape(value) : null; };
    const endDate = allDay ? [start.date, otherDay(end?.date || otherDay(start.date, Math.max(1, Math.round(length / 86_400_000))), -1)].sort()[1] : null;
    const event = { allDay, startDate: start.date || null, startAtUtc: start.at || null, startTimezone: start.zone || null };
    const rules = day ? [] : part.props.filter((item) => ["RRULE", "RDATE", "EXDATE"].includes(item.name)).map((item) => `${item.name === "RRULE" ? "RRULE" : `${item.name};TZID=${this._listZone(item)}`}:${item.value}`);
    const { rrule, exdate, rdate } = RecurrenceEngine.recurrenceOf({ ...event, recurrence: { rrule: rules } });
    const repeats = rrule.length || rdate.length, organizer = part.get("ORGANIZER"), organizerEmail = this._address(organizer);
    const attendees = part.all("ATTENDEE").map((guest) => {
      const email = this._address(guest);
      return { providerAttendeeId: null, email, displayName: guest.param("CN") || email, role: guest.param("ROLE") === "OPT-PARTICIPANT" ? "optional" : "required", responseStatus: ANSWERS[guest.param("PARTSTAT").toUpperCase()] || "needs_action",
        isSelf: this.self.has(email.toLowerCase()), isOrganizer: Boolean(email) && email.toLowerCase() === organizerEmail.toLowerCase(), comment: null, additionalGuests: 0 };
    });
    const link = VIDEO.map((name) => part.all(name).map((item) => item.value.trim()).find((value) => /^https?:\/\//iu.test(value))).find(Boolean);
    const access = (part.get("CLASS")?.value || "").toLowerCase(), status = (part.get("STATUS")?.value || "").toLowerCase();
    const updated = this._time(part.get("LAST-MODIFIED")) || this._time(part.get("DTSTAMP"));
    return {
      ...event, providerEventId: day ? `${id}#${key}` : id, appmageEventId: day ? null : text("X-APPMAGE-EVENT-ID"), providerEtag: etag || null, providerSequence: Number(part.get("SEQUENCE")?.value) || 0, providerUpdatedAt: updated?.at || null,
      icalUid: this.uid, eventKind: "default", status: ["cancelled", "tentative"].includes(status) ? status : "confirmed", title: text("SUMMARY") || "(No Title)", description: text("DESCRIPTION"), location: text("LOCATION"),
      endDate, endAtUtc: allDay ? null : end?.at || new Date(Date.parse(start.at) + Math.max(0, length)).toISOString(), endTimezone: allDay ? null : end?.zone || start.zone,
      organizerName: organizer ? organizer.param("CN") || organizerEmail : null, organizerEmail: organizerEmail || null, creatorName: null, creatorEmail: null,
      visibility: ["private", "confidential", "public"].includes(access) ? access : "default", availability: part.get("TRANSP")?.value.toUpperCase() === "TRANSPARENT" ? "free" : "busy",
      conference: link ? { type: "link", joinUrl: link } : null,
      recurrence: repeats ? { rrule: rrule.map((rule) => `RRULE:${rule}`), ...(exdate.length ? { exdate } : {}), ...(rdate.length ? { rdate } : {}) } : null,
      recurringParentProviderId: day ? id : null, originalStartAt: key?.includes("T") ? key : null, originalStartDate: key && !key.includes("T") ? key : null, isRecurringMaster: Boolean(repeats), isRecurrenceException: day,
      userResponse: attendees.find((guest) => guest.isSelf)?.responseStatus || null, attendees, reminders: part.parts.filter((alarm) => alarm.name === "VALARM").map((alarm) => this._reminder(alarm)).filter(Boolean),
      // A whole event marked cancelled is one the organiser called off: it goes, as in the other online calendars.
      deletedAt: status === "cancelled" ? updated?.at || new Date().toISOString() : null,
    };
  }

  _listZone(property) { return property.param("TZID") ? this.zone(property.param("TZID")) : this._time(this.master.get("DTSTART"))?.zone || systemTimeZone(); }
  _address(property) { return property ? (/^mailto:/iu.test(property.value) ? property.value.slice(7) : property.param("EMAIL")).trim() : ""; }

  _reminder(alarm) {
    const trigger = alarm.get("TRIGGER"), before = trigger && trigger.param("RELATED").toUpperCase() !== "END" ? durationMs(trigger.value) : null;
    if (before === null || before > 0) return null; // at a fixed time, or after the start: kept at the account, not shown here
    return { method: alarm.get("ACTION")?.value.toUpperCase() === "EMAIL" ? "email" : "os_notification", minutesBefore: Math.round(-before / 60_000), providerManaged: true };
  }

  /** Whether the person's own copy is an invitation from somebody else. */
  isInvitation(part = this.master || this.events[0]) {
    const organizer = this._address(part?.get("ORGANIZER"));
    return Boolean(organizer) && !this.self.has(organizer.toLowerCase());
  }

  _writeTime(part, name, at, zone) {
    if (!at.includes("T")) return part.set(name, at.replaceAll("-", ""), [["VALUE", "DATE"]]);
    if (!zone || ["UTC", "Etc/UTC"].includes(zone)) return part.set(name, basicUtc(at));
    this._define(zone, Number(at.slice(0, 4)));
    const wall = RecurrenceEngine.wallTime(Date.parse(at), zone).toString({ smallestUnit: "second" }).replace(/[-:]/gu, "");
    return part.set(name, wall, [["TZID", /[:;,]/u.test(zone) ? quoted(zone) : zone]]);
  }

  _define(zone, year) {
    if (this.calendar.parts.some((part) => part.name === "VTIMEZONE" && part.get("TZID")?.value === zone)) return;
    this.calendar.parts.unshift(readComponent(["BEGIN:VCALENDAR", ...zoneDefinition(zone, year), "END:VCALENDAR"].join("\n"), "VCALENDAR").parts[0]);
  }

  /** Writes the changed fields (the calendar's own names) into the event, or one of its days. Fields that aren't there stay. */
  apply(part, change, guestsBefore = null) {
    const text = (name, value) => part.set(name, value ? escape(value) : null);
    if (change.title !== undefined) part.set("SUMMARY", escape(change.title || ""));
    if (change.description !== undefined) text("DESCRIPTION", change.description);
    if (change.location !== undefined) text("LOCATION", change.location);
    if (change.status !== undefined) part.set("STATUS", change.status.toUpperCase());
    if (change.visibility !== undefined) part.set("CLASS", change.visibility === "default" ? null : change.visibility.toUpperCase());
    if (change.availability !== undefined) part.set("TRANSP", change.availability === "free" ? "TRANSPARENT" : "OPAQUE");
    if (change.id) part.set("X-APPMAGE-EVENT-ID", bare(change.id));
    const moved = Boolean((change.allDay && change.startDate) || change.startAtUtc);
    if (moved) {
      part.drop("DURATION");
      this._writeTime(part, "DTSTART", change.allDay ? change.startDate : change.startAtUtc, change.startTimezone || systemTimeZone());
      this._writeTime(part, "DTEND", change.allDay ? otherDay(change.endDate || change.startDate, 1) : change.endAtUtc || change.startAtUtc, change.endTimezone || change.startTimezone || systemTimeZone());
    }
    if (change.recurrence !== undefined && !part.get("RECURRENCE-ID")) this._applyRules(part, change);
    if (change.conference !== undefined) { part.drop(...VIDEO); if (change.conference?.joinUrl) part.set("CONFERENCE", bare(change.conference.joinUrl), [["VALUE", "URI"], ["FEATURE", "VIDEO"]]); }
    if (Array.isArray(change.attendees)) this._applyGuests(part, change.attendees, guestsBefore);
    if (Array.isArray(change.reminders)) this._applyReminders(part, change);
    this._stamp(part, moved || change.recurrence !== undefined);
  }

  _applyRules(part, change) {
    const start = this._time(part.get("DTSTART"));
    part.drop("RRULE", "EXRULE", "RDATE", "EXDATE");
    for (const line of RecurrenceEngine.recurrenceLines({ allDay: Boolean(start.date), startDate: start.date, startAtUtc: start.at, startTimezone: start.zone, recurrence: change.recurrence })) part.props.push(Property.read(line));
  }

  /** Guests who are on the event already keep their entry, with the answer given there. */
  _applyGuests(part, wanted, before) {
    const guests = guestsAfter(part.all("ATTENDEE"), wanted.filter((item) => item.email), before, (guest) => this._address(guest));
    part.drop("ATTENDEE");
    for (const guest of guests) {
      if (guest instanceof Property) { part.props.push(guest); continue; }
      const status = Object.entries(ANSWERS).find(([, value]) => value === guest.responseStatus)?.[0] || "NEEDS-ACTION";
      part.props.push(new Property("ATTENDEE", [...(guest.displayName && guest.displayName !== guest.email ? [["CN", quoted(guest.displayName)]] : []), ["ROLE", guest.role === "optional" ? "OPT-PARTICIPANT" : "REQ-PARTICIPANT"],
        ["PARTSTAT", status], ...(status === "NEEDS-ACTION" ? [["RSVP", "TRUE"]] : [])], `mailto:${bare(guest.email)}`));
    }
    const [own] = this.self;
    if (!part.get("ATTENDEE")) { if (!this.isInvitation(part)) part.drop("ORGANIZER"); }
    else if (!part.get("ORGANIZER") && own) part.set("ORGANIZER", `mailto:${bare(own)}`);
  }

  _applyReminders(part, { reminders, title }) {
    part.parts = part.parts.filter((alarm) => alarm.name !== "VALARM" || !this._reminder(alarm));
    const about = escape(title || unescape(part.get("SUMMARY")?.value || "") || "Reminder");
    for (const { method, minutesBefore } of reminders) {
      const alarm = new Component("VALARM"), [own] = this.self, mail = method === "email" && own;
      alarm.set("ACTION", mail ? "EMAIL" : "DISPLAY"); alarm.set("TRIGGER", `-PT${Math.max(0, Math.round(minutesBefore ?? 10))}M`); alarm.set("DESCRIPTION", about);
      if (mail) { alarm.set("SUMMARY", about); alarm.set("ATTENDEE", `mailto:${bare(own)}`); }
      part.parts.push(alarm);
    }
  }

  _stamp(part, asksAgain) {
    const now = basicUtc(new Date().toISOString());
    part.set("DTSTAMP", now); part.set("LAST-MODIFIED", now);
    if (!part.get("CREATED")) part.set("CREATED", now);
    // Only the organiser counts the versions of an event (RFC 5546, 2.1.4).
    if (asksAgain && !this.isInvitation(part)) part.set("SEQUENCE", String((Number(part.get("SEQUENCE")?.value) || 0) + 1));
  }

  /** The entry of one day, made from the series when the day has none yet; null when the series has no such day. */
  ownDay(key) {
    const there = this.day(key), master = this.master;
    if (there || !master) return there;
    const series = this._event(master, "", null, master), at = key.includes("T") ? key : `${key}T00:00:00.000Z`;
    const plain = RecurrenceEngine.expandMasterOccurrences({ ...series, id: "series" }, at, at).find((item) => item.occurrenceId === `series_${key}`);
    if (!plain) return null;
    const part = master.copy(), start = this._time(master.get("DTSTART")), end = this._time(master.get("DTEND"));
    part.drop("RRULE", "EXRULE", "RDATE", "EXDATE", "DURATION", "X-APPMAGE-EVENT-ID");
    this._writeTime(part, "RECURRENCE-ID", key, start.zone);
    this._writeTime(part, "DTSTART", plain.allDay ? plain.startDate : plain.startAtUtc, start.zone);
    this._writeTime(part, "DTEND", plain.allDay ? otherDay(plain.endDate || plain.startDate, 1) : plain.endAtUtc || plain.startAtUtc, end?.zone || start.zone);
    this.calendar.parts.push(part);
    return part;
  }

  /** Takes one day out of the series. false when it wasn't in it. */
  removeDay(key) {
    const there = this.day(key), master = this.master;
    if (!there && !this.ownDay(key)) return false;
    this.calendar.parts = this.calendar.parts.filter((part) => part !== this.day(key));
    if (master) {
      master.props.push(key.includes("T") ? new Property("EXDATE", [], basicUtc(key)) : new Property("EXDATE", [["VALUE", "DATE"]], key.replaceAll("-", "")));
      this._stamp(master, true);
    }
    return true;
  }

  /** The person's own answer. false when they are not a guest. */
  answer(part, response) {
    const own = part.all("ATTENDEE").find((guest) => this.self.has(this._address(guest).toLowerCase()));
    if (!own) return false;
    own.setParam("PARTSTAT", Object.entries(ANSWERS).find(([, value]) => value === response)?.[0] || "NEEDS-ACTION");
    own.setParam("RSVP", null);
    this._stamp(part, false);
    return true;
  }
}
