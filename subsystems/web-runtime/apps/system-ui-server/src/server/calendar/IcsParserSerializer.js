import crypto from "crypto";
import { RecurrenceEngine } from "./RecurrenceEngine.js";
import { systemTimeZone, validZone } from "../helpers/system-time-zone.js";

/** An all-day event's end is its last day here, and the day after it in a file. */
const otherDay = (date, days) => new Date(Date.parse(`${date.slice(0, 10)}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/** The milliseconds of a DURATION (P1DT2H, PT45M, P2W, -PT10M); null for anything else. */
function durationMs(value) {
  const parts = /^([+-]?)P(?=[\dT])(?:(\d+)W)?(?:(\d+)D)?(?:T(?=\d)(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/iu.exec(value.trim());
  if (!parts) return null;
  const [weeks, days, hours, minutes, seconds] = parts.slice(2).map((part) => Number(part || 0));
  return (parts[1] === "-" ? -1 : 1) * ((((weeks * 7 + days) * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000;
}

/** A content line in its parts (RFC 5545, 3.1): a quoted parameter value may hold ":" and ";". Null when it isn't one. */
function contentLine(line) {
  const [, name, given, value] = /^([\w-]+)((?:;[^=;:"]+=(?:"[^"]*"|[^";:])*)*):(.*)$/su.exec(line) || /^([\w-]+)()[^:]*:(.*)$/su.exec(line) || []; // a badly quoted line still says its value
  if (!name) return null;
  const params = {};
  for (const [, key, text] of given.matchAll(/;([^=;:"]+)=((?:"[^"]*"|[^";:])*)/gu)) params[key.toUpperCase()] ??= text.replace(/"/gu, "");
  return { name: name.toUpperCase(), params, value };
}

/** A text value as it was before it was written in the file: \\n is a line break, any other character after a backslash is itself. */
const plainText = (value) => value.replace(/\\(.)/gsu, (_all, character) => (/n/iu.test(character) ? "\n" : character));

/** The programs whose meeting link stands in the plain URL of an event. */
const MEETINGS = [["google_meet", /^meet\.google\.com$/u], ["zoom", /(?:^|\.)zoom\.us$/u], ["teams", /^teams\.(?:microsoft|live)\.com$/u]];
/** A meeting's link; only an https address is one. `named`: the file itself says that it is a meeting. */
function meeting(value, named) {
  const url = URL.canParse(value.trim()) ? new URL(value.trim()) : null;
  const [type] = MEETINGS.find(([, host]) => host.test(url?.hostname || "")) || [];
  return url?.protocol === "https:" && (type || named) ? { type: type === "google_meet" ? type : "link", joinUrl: url.href } : null;
}

export class IcsParserSerializer {
  /** The events of an RFC 5545 .ics text. */
  static parseIcs(icsText) { return this.readIcs(icsText).events; }

  /** Its events, and how many it has that say no day (`withoutTime`): those are left out, since any time for them would be made up. */
  static readIcs(icsText) {
    if (!icsText || typeof icsText !== "string") return { events: [], withoutTime: 0 };

    // Unfold multi-line RFC 5545 headers (line starting with space or tab continues previous line)
    const unfolded = icsText.replace(/\r\n[ \t]/g, "").replace(/\n[ \t]/g, "");
    const lines = unfolded.split(/\r?\n/);

    // Times without a zone (or with a name only the sending program knows) are in the file's zone, else this computer's.
    const fileZone = validZone(/^X-WR-TIMEZONE:(.+)$/mu.exec(unfolded)?.[1]) || systemTimeZone();
    const zoneIn = (params) => validZone(params.TZID) || fileZone;

    const events = [];
    let withoutTime = 0;
    let currentEvent = null;
    let inAlarm = false;
    let trigger = null;

    for (const rawLine of lines) {
      const line = rawLine.trimStart(); // a space at the end belongs to the text
      if (!line.trim()) continue;

      if (line.trim() === "BEGIN:VEVENT") {
        currentEvent = {
          id: crypto.randomUUID(),
          title: "",
          description: "",
          location: "",
          allDay: false,
          startAtUtc: null,
          endAtUtc: null,
          startDate: null,
          endDate: null,
          startTimezone: null,
          endTimezone: null,
          organizerName: null,
          organizerEmail: null,
          status: "confirmed",
          recurrence: null,
          attendees: [],
          reminders: [],
          links: []
        };
        inAlarm = false;
        continue;
      }

      if (line.trim() === "END:VEVENT") {
        if (currentEvent && !currentEvent.startAtUtc && !currentEvent.startDate) {
          withoutTime += 1;
          currentEvent = null;
        } else if (currentEvent) {
          if (!currentEvent.title) currentEvent.title = "(Untitled Event)";
          if (currentEvent.recurrence) {
            const { rrule, exdate, rdate } = RecurrenceEngine.recurrenceOf({ ...currentEvent, recurrence: { rrule: [...currentEvent.recurrence.rrule, ...(currentEvent._listed || [])] } });
            currentEvent.recurrence = { rrule, ...(exdate.length ? { exdate } : {}), ...(rdate.length ? { rdate } : {}) };
          }
          delete currentEvent._listed;
          // Without an end or a length an event is one day long, or a moment (RFC 5545, 3.6.1).
          const length = Math.max(0, durationMs(currentEvent._length || "") ?? 0);
          delete currentEvent._length;
          if (currentEvent.startDate) {
            const end = currentEvent.endDate || otherDay(currentEvent.startDate, Math.max(1, Math.round(length / 86_400_000)));
            currentEvent.endDate = [currentEvent.startDate, otherDay(end, -1)].sort()[1];
          } else if (currentEvent.startAtUtc && !currentEvent.endAtUtc) {
            currentEvent.endAtUtc = new Date(Date.parse(currentEvent.startAtUtc) + length).toISOString();
          }
          for (const alarm of currentEvent._alarms || []) {
            const minutesBefore = this._minutesBefore(alarm, currentEvent, zoneIn);
            if (minutesBefore === null || currentEvent.reminders.some((item) => item.minutesBefore === minutesBefore)) continue;
            currentEvent.reminders.push({ id: crypto.randomUUID(), method: "os_notification", minutesBefore, providerManaged: false });
          }
          delete currentEvent._alarms;
          events.push(currentEvent);
          currentEvent = null;
        }
        continue;
      }

      if (!currentEvent) continue;

      if (line.trim() === "BEGIN:VALARM") {
        inAlarm = true;
        trigger = null;
        continue;
      }

      if (line.trim() === "END:VALARM") {
        inAlarm = false;
        if (trigger) (currentEvent._alarms ||= []).push(trigger); // read when the event's times are known
        continue;
      }

      const read = contentLine(line);
      if (!read) continue;
      const { name: propName, params } = read, value = ["SUMMARY", "DESCRIPTION", "LOCATION"].includes(propName) ? read.value : read.value.trim(), isDate = params.VALUE?.toUpperCase() === "DATE";

      if (inAlarm) {
        if (propName === "TRIGGER") trigger = read;
        continue;
      }

      if (propName === "SUMMARY") {
        currentEvent.title = plainText(value);
      } else if (propName === "DESCRIPTION") {
        currentEvent.description = plainText(value);
      } else if (propName === "LOCATION") {
        currentEvent.location = plainText(value);
      } else if (propName === "STATUS") {
        currentEvent.status = value.toLowerCase() === "tentative" ? "tentative" : (value.toLowerCase() === "cancelled" ? "cancelled" : "confirmed");
      } else if (propName === "DTSTART") {
        if (isDate) {
          currentEvent.allDay = true;
          currentEvent.startDate = this._formatDateString(value);
        } else {
          currentEvent.allDay = false;
          currentEvent.startAtUtc = this._parseIcsDateTime(value, zoneIn(params));
          currentEvent.startTimezone = /Z$/iu.test(value) && !params.TZID ? "UTC" : zoneIn(params);
        }
      } else if (propName === "DTEND") {
        if (isDate) {
          currentEvent.endDate = this._formatDateString(value);
        } else {
          currentEvent.endAtUtc = this._parseIcsDateTime(value, zoneIn(params));
          currentEvent.endTimezone = /Z$/iu.test(value) && !params.TZID ? "UTC" : zoneIn(params);
        }
      } else if (propName === "DURATION") {
        currentEvent._length = value;
      } else if (propName === "EXDATE" || propName === "RDATE") {
        // Read with the event's start known (at END:VEVENT), in the line's own zone.
        const zone = params.TZID ? zoneIn(params) : fileZone;
        (currentEvent._listed ||= []).push(`${propName};TZID=${zone}:${value}`);
      } else if (propName === "RRULE") {
        currentEvent.recurrence = { rrule: [...(currentEvent.recurrence?.rrule || []), value] };
        currentEvent.isRecurringMaster = true;
      } else if (propName === "UID") {
        currentEvent._uid = value;
      } else if (propName === "RECURRENCE-ID") {
        currentEvent._replaces = `EXDATE;TZID=${zoneIn(params)}:${value}`;
      } else if (propName === "ORGANIZER") {
        const email = value.replace(/^mailto:/i, "").trim();
        currentEvent.organizerEmail = email;
        currentEvent.organizerName = params.CN || email;
      } else if (propName === "ATTENDEE") {
        const email = value.replace(/^mailto:/i, "").trim();
        const answer = params.PARTSTAT?.toLowerCase(), responseStatus = ["accepted", "declined", "tentative"].includes(answer) ? answer : "needs_action";

        currentEvent.attendees.push({
          id: crypto.randomUUID(),
          email,
          displayName: params.CN || email,
          role: params.ROLE?.toUpperCase() === "OPT-PARTICIPANT" ? "optional" : "required",
          responseStatus,
          isSelf: false,
          isOrganizer: false
        });
      } else if (["CONFERENCE", "X-GOOGLE-CONFERENCE"].includes(propName)) {
        currentEvent.conference ||= meeting(value, true);
      } else if (propName === "URL") {
        const link = meeting(value, false);
        if (link) currentEvent.conference ||= link;
        else currentEvent.links.push({ id: crypto.randomUUID(), type: "website", url: value, label: "Website" });
      }
    }

    // An occurrence changed in the file (RECURRENCE-ID) is an event of its own; its series leaves that one out.
    for (const event of events) {
      const series = event._replaces && events.find((item) => item._uid === event._uid && item.recurrence);
      if (!series) continue;
      const { exdate } = RecurrenceEngine.recurrenceOf({ ...series, recurrence: { rrule: [event._replaces] } });
      series.recurrence.exdate = [...new Set([...(series.recurrence.exdate || []), ...exdate])].sort();
    }
    for (const event of events) { delete event._uid; delete event._replaces; }
    return { events, withoutTime };
  }

  /** How long before an event its alarm (a TRIGGER) comes; null for one after the start or that can't be read. */
  static _minutesBefore({ params, value }, event, zoneIn) {
    const day = (date) => RecurrenceEngine.moment(Temporal.PlainDateTime.from(`${date}T00:00:00`), systemTimeZone());
    const start = event.startAtUtc ? Date.parse(event.startAtUtc) : day(event.startDate);
    let at;
    if (params.VALUE?.toUpperCase() === "DATE-TIME") {
      at = Date.parse(this._parseIcsDateTime(value, zoneIn(params)) ?? "");
    } else {
      const length = durationMs(value);
      if (length === null) return null;
      at = length + (params.RELATED?.toUpperCase() !== "END" ? start : event.endAtUtc ? Date.parse(event.endAtUtc) : day(otherDay(event.endDate, 1)));
    }
    return Number.isFinite(at) && at <= start ? Math.round((start - at) / 60_000) : null;
  }

  /**
   * Serialize canonical events into standard RFC 5545 iCalendar string
   */
  static serializeIcs(eventsList, calendar = null) {
    const events = Array.isArray(eventsList) ? eventsList : [eventsList];
    const lines = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//AppMageOS//Unified Calendar 1.0//EN",
      "CALSCALE:GREGORIAN",
      "METHOD:PUBLISH"
    ];

    if (calendar?.name) {
      lines.push(`X-WR-CALNAME:${this._escapeIcs(calendar.name)}`);
    }
    if (calendar?.timezone) {
      lines.push(`X-WR-TIMEZONE:${this._value(calendar.timezone)}`);
    }

    const series = new Map(events.filter((evt) => evt.isRecurringMaster && evt.providerEventId).map((evt) => [evt.providerEventId, evt]));
    for (const evt of events) {
      const parent = evt.isRecurrenceException ? series.get(evt.recurringParentProviderId) : null;
      lines.push("BEGIN:VEVENT");
      lines.push(`UID:${this._value((parent || evt).icalUid || (parent || evt).id)}@appmage.online`);
      if (parent && (evt.originalStartAt || evt.originalStartDate)) {
        lines.push(evt.originalStartAt ? `RECURRENCE-ID:${this._formatUtcDateTime(evt.originalStartAt)}` : `RECURRENCE-ID;VALUE=DATE:${evt.originalStartDate.replace(/-/g, "")}`);
      }
      lines.push(`DTSTAMP:${this._formatUtcDateTime(new Date().toISOString())}`);

      if (evt.allDay && evt.startDate) {
        lines.push(`DTSTART;VALUE=DATE:${evt.startDate.replace(/-/g, "")}`);
        lines.push(`DTEND;VALUE=DATE:${otherDay(evt.endDate || evt.startDate, 1).replace(/-/g, "")}`);
      } else if (evt.startAtUtc) {
        // A series is written in its own zone, so it keeps its clock time where it is read.
        const zone = evt.recurrence && RecurrenceEngine.zoneOf(evt);
        if (zone && zone !== "UTC") lines.push(`DTSTART;TZID=${this._value(zone)}:${RecurrenceEngine.wallTime(Date.parse(evt.startAtUtc), zone).toString({ smallestUnit: "second" }).replace(/[-:]/g, "")}`);
        else lines.push(`DTSTART:${this._formatUtcDateTime(evt.startAtUtc)}`);
        if (evt.endAtUtc) {
          lines.push(`DTEND:${this._formatUtcDateTime(evt.endAtUtc)}`);
        }
      }

      lines.push(`SUMMARY:${this._escapeIcs(evt.title || "Untitled")}`);
      if (evt.description) lines.push(`DESCRIPTION:${this._escapeIcs(evt.description)}`);
      if (evt.location) lines.push(`LOCATION:${this._escapeIcs(evt.location)}`);
      lines.push(`STATUS:${(evt.status || "confirmed").toUpperCase()}`);

      for (const line of RecurrenceEngine.recurrenceLines(evt)) lines.push(this._value(line));

      if (evt.organizerEmail) {
        lines.push(`ORGANIZER;CN="${this._param(evt.organizerName || evt.organizerEmail)}":mailto:${this._value(evt.organizerEmail)}`);
      }

      if (Array.isArray(evt.attendees)) {
        for (const a of evt.attendees) {
          let stat = "NEEDS-ACTION";
          if (a.responseStatus === "accepted") stat = "ACCEPTED";
          else if (a.responseStatus === "declined") stat = "DECLINED";
          else if (a.responseStatus === "tentative") stat = "TENTATIVE";

          lines.push(`ATTENDEE;CN="${this._param(a.displayName || a.email)}";ROLE=${a.role === "optional" ? "OPT-PARTICIPANT" : "REQ-PARTICIPANT"};PARTSTAT=${stat}:mailto:${this._value(a.email)}`);
        }
      }

      if (Array.isArray(evt.reminders)) {
        for (const r of evt.reminders) {
          lines.push("BEGIN:VALARM");
          lines.push("ACTION:DISPLAY");
          lines.push(`DESCRIPTION:${this._escapeIcs(evt.title || "Reminder")}`);
          lines.push(`TRIGGER:-PT${r.minutesBefore ?? 10}M`);
          lines.push("END:VALARM");
        }
      }

      if (evt.conference?.joinUrl) {
        lines.push(`CONFERENCE;VALUE=URI:${this._value(evt.conference.joinUrl)}`, `URL:${this._value(evt.conference.joinUrl)}`);
      }

      lines.push("END:VEVENT");
    }

    lines.push("END:VCALENDAR");
    return lines.join("\r\n");
  }

  /** A time as UTC, or null for one that can't be read: an empty or broken line never stops the rest of the file. */
  static _parseIcsDateTime(val, zone) {
    const [day, time = ""] = String(val).trim().toUpperCase().replace(/[-:]/g, "").split("T");
    try {
      const wall = Temporal.PlainDateTime.from(`${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}T${time.slice(0, 2) || "00"}:${time.slice(2, 4) || "00"}:${time.slice(4, 6).padStart(2, "0")}`);
      return new Date(RecurrenceEngine.moment(wall, time.endsWith("Z") ? "UTC" : zone)).toISOString();
    } catch { return null; }
  }

  static _formatDateString(val) {
    const clean = val.replace(/[-:]/g, "");
    try { return Temporal.PlainDate.from(`${clean.slice(0, 4)}-${clean.slice(4, 6)}-${clean.slice(6, 8)}`).toString(); } catch { return null; }
  }

  static _formatUtcDateTime(isoString) {
    return new Date(isoString).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  }

  // Exported text is built so no field can add lines or properties (calendar docs/usage.md, iCalendar trust rules).
  static _escapeIcs(text) {
    return String(text ?? "").replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r\n|\r|\n/g, "\\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
  }

  /** A raw property value (address, rule, link, id): line breaks and other controls are removed, never escaped into new lines. */
  static _value(text) {
    return String(text ?? "").replace(/[\u0000-\u001f\u007f]/g, "");
  }

  /** A quoted parameter value (RFC 5545 3.2): it may not contain a double quote or control characters. */
  static _param(text) {
    return String(text ?? "").replace(/[\u0000-\u001f\u007f"]/g, "");
  }
}
