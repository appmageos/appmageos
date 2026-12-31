// Repeating events (calendar docs/usage.md, "Repeating events"). The rules themselves are worked out by
// rrule-temporal (RFC 5545), in the event's own time zone: 09:00 in New York stays 09:00 there when the
// clocks change. This file only turns stored events into its input and its answers into occurrences.
// The library reads globalThis.Temporal when it is loaded, so the polyfill comes first.
import "temporal-polyfill/global";
import { RRuleTemporal } from "rrule-temporal";
import { Logger } from "../../../../user-session-server/src/runtime-kit/index.js";
import { systemTimeZone, validZone } from "../helpers/system-time-zone.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEKDAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
const dayMs = (date) => Date.parse(`${String(date).slice(0, 10)}T00:00:00Z`);
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const pad = (value, length = 2) => String(value).padStart(length, "0");
const lines = (value) => [value ?? []].flat().filter((line) => typeof line === "string" && line.trim()).map((line) => line.trim());
const ruleText = (line) => line.replace(/^RRULE:/iu, "");
/** 20260310T140000Z for a moment. */
const basicUtc = (ms) => new Date(ms).toISOString().replace(/[-:]|\.\d{3}/gu, "");
/** 20260310T100000 for a wall-clock time. */
const basicWall = (wall) => `${pad(wall.year, 4)}${pad(wall.month)}${pad(wall.day)}T${pad(wall.hour)}${pad(wall.minute)}${pad(wall.second)}`;

/** One RFC 5545 date or date-time value: { day } for a date, { ms } for a moment; `zone` for one without a Z. */
function readValue(value, zone) {
  const parts = /^(\d{4})-?(\d{2})-?(\d{2})(?:T(\d{2}):?(\d{2}):?(\d{2})?(?:\.\d+)?(Z)?)?$/iu.exec(String(value).trim());
  if (!parts) return null;
  const [, year, month, day, hour, minute, second = "00", utc] = parts;
  if (hour === undefined) return { day: `${year}-${month}-${day}` };
  try {
    return { ms: Temporal.PlainDateTime.from(`${year}-${month}-${day}T${hour}:${minute}:${second}`).toZonedDateTime(utc ? "UTC" : zone).epochMilliseconds };
  } catch { return null; }
}

const WORKDAYS = "MO,TU,WE,TH,FR";
const badRepeat = (message) => Object.assign(new Error(message), { code: "INVALID_COMMAND_INPUT" });
const log = Logger.getLogger("RecurrenceEngine");

export class RecurrenceEngine {

  /** The parts of an RRULE by their lower-case name, or null. */
  static parseRRule(input) {
    const line = lines(input).find((item) => !/^(EXDATE|RDATE|EXRULE)/iu.test(item));
    if (!line) return null;
    const part = Object.fromEntries(ruleText(line).split(";").map((item) => item.split("=")).filter(([key, value]) => key && value).map(([key, value]) => [key.toUpperCase(), value.toUpperCase()]));
    const numbers = (value) => (value ? value.split(",").map(Number) : null);
    return {
      freq: part.FREQ || "DAILY", interval: Number(part.INTERVAL) || 1, count: Number(part.COUNT) || null, until: part.UNTIL || null,
      byDay: part.BYDAY ? part.BYDAY.split(",") : null, byMonthDay: numbers(part.BYMONTHDAY), byMonth: numbers(part.BYMONTH), bySetPos: numbers(part.BYSETPOS),
    };
  }

  /** The time zone an event repeats in: its own, else this computer's. */
  static zoneOf(event) { return validZone(event?.startTimezone) || systemTimeZone(); }

  /** The wall-clock time of a moment in a zone, and back. A time the clocks skip is moved past the gap. */
  static wallTime(ms, zone) { return Temporal.Instant.fromEpochMilliseconds(ms).toZonedDateTimeISO(zone).toPlainDateTime(); }
  static moment(wall, zone) { return wall.toZonedDateTime(zone, { disambiguation: "compatible" }).epochMilliseconds; }

  /**
   * A stored recurrence as { rrule: [rules], exdate: [keys], rdate: [keys] }. Accounts give one list of
   * RRULE, EXDATE and RDATE lines; a key is the original start as in an occurrence id.
   */
  static recurrenceOf(event) {
    const stored = event?.recurrence;
    const keys = (value) => (Array.isArray(value) ? value.filter((item) => typeof item === "string") : []);
    const out = { rrule: [], exdate: keys(stored?.exdate), rdate: keys(stored?.rdate) };
    for (const line of lines(stored?.rrule ?? (Array.isArray(stored) || typeof stored === "string" ? stored : null))) {
      const listed = /^(EXDATE|RDATE)([^:]*):(.*)$/iu.exec(line);
      if (!listed) { if (!/^EXRULE/iu.test(line)) out.rrule.push(ruleText(line)); continue; }
      const zone = validZone(/TZID="?([^;:"]+)/iu.exec(listed[2])?.[1]) || this.zoneOf(event);
      for (const item of listed[3].split(",")) {
        const value = readValue(item.split("/")[0], zone);
        const key = value && this._key(event, value, zone);
        if (key) out[listed[1].toLowerCase()].push(key);
      }
    }
    out.exdate = [...new Set(out.exdate)].sort();
    out.rdate = [...new Set(out.rdate)].sort();
    return out;
  }

  /** The recurrence as one list of iCalendar lines, for an account. */
  static recurrenceLines(event) {
    const { rrule, exdate, rdate } = this.recurrenceOf(event);
    const listed = (name, keys) => keys.map((key) => (key.includes("T") ? `${name}:${basicUtc(Date.parse(key))}` : `${name};VALUE=DATE:${key.replaceAll("-", "")}`));
    return [...rrule.map((rule) => `RRULE:${rule}`), ...listed("EXDATE", exdate), ...listed("RDATE", rdate)];
  }

  static _key(event, value, zone) {
    if (event?.allDay) return value.day || isoDay(this.wallTime(value.ms, zone).toZonedDateTime("UTC").epochMilliseconds);
    if (value.ms !== undefined) return new Date(value.ms).toISOString();
    // A date alone in a timed series names that day's occurrence.
    const start = Date.parse(event?.startAtUtc);
    if (!Number.isFinite(start)) return null;
    return new Date(this.moment(Temporal.PlainDate.from(value.day).toPlainDateTime(this.wallTime(start, zone).toPlainTime()), zone)).toISOString();
  }

  /** UNTIL the way the start is written: a day for all-day series, else a moment. A date ends with its day. */
  static _until(value, event, zone) {
    const until = readValue(value, zone);
    if (!until) return null;
    if (event.allDay) return (until.day || isoDay(this.wallTime(until.ms, zone).toZonedDateTime("UTC").epochMilliseconds)).replaceAll("-", "") + "T235959Z";
    return basicUtc(until.ms ?? this.moment(Temporal.PlainDate.from(until.day).toPlainDateTime({ hour: 23, minute: 59, second: 59 }), zone));
  }

  /** The original starts (epoch ms) between two moments, both included, before removals. */
  static _starts(event, fromMs, toMs) {
    const zone = event.allDay ? "UTC" : this.zoneOf(event);
    const first = event.allDay ? dayMs(event.startDate) : Date.parse(event.startAtUtc);
    if (!Number.isFinite(first) || !(toMs >= fromMs)) return [];
    const { rrule, rdate } = this.recurrenceOf(event);
    const starts = new Set();
    for (const rule of rrule) {
      const text = rule.split(";").filter(Boolean).map((part) => {
        if (!/^UNTIL=/iu.test(part)) return part;
        const until = this._until(part.slice(6), event, this.zoneOf(event));
        return until ? `UNTIL=${until}` : "";
      }).filter(Boolean).join(";");
      try {
        const series = new RRuleTemporal({ rruleString: `DTSTART;TZID=${zone}:${basicWall(this.wallTime(first, zone))}\nRRULE:${text}` });
        for (const at of series.between(new Date(fromMs), new Date(toMs), true)) starts.add(at.epochMilliseconds);
      } catch (error) {
        // A rule that can't be read never hides the event: its first day is still shown.
        log.warn("Repeat rule not understood; only the first occurrence is shown", { eventId: event.id, error: error?.message });
        starts.add(first);
      }
    }
    for (const key of rdate) starts.add(event.allDay ? dayMs(key) : Date.parse(key));
    return [...starts].filter((ms) => ms >= fromMs && ms <= toMs).sort((a, b) => a - b);
  }

  /** How many occurrences a series has before `key` (removed ones included, as COUNT counts them). */
  static countBefore(event, key) {
    const first = event.allDay ? dayMs(event.startDate) : Date.parse(event.startAtUtc);
    const rules = this.recurrenceOf(event).rrule;
    return this._starts({ ...event, recurrence: { rrule: rules } }, first, (event.allDay ? dayMs(key) : Date.parse(key)) - 1).length;
  }

  /** The occurrences of a series that touch the window. Changed ones (exceptions) take the place of their original. */
  static expandMasterOccurrences(masterEvent, windowStartUtc, windowEndUtc, exceptions = []) {
    if (!this.recurrenceOf(masterEvent).rrule.length && !this.recurrenceOf(masterEvent).rdate.length) return [];
    const allDay = Boolean(masterEvent.allDay);
    // The stored end of an all-day event is its last day.
    const span = allDay ? Math.max(0, dayMs(masterEvent.endDate || masterEvent.startDate) - dayMs(masterEvent.startDate))
      : Math.max(0, (Date.parse(masterEvent.endAtUtc) || 0) - Date.parse(masterEvent.startAtUtc));
    const length = allDay ? span + DAY_MS - 1 : span;
    const changed = new Map(exceptions.map((item) => [item.originalStartAt ? new Date(item.originalStartAt).toISOString() : item.originalStartDate, item]));
    const removed = new Set(this.recurrenceOf(masterEvent).exdate);
    const occurrences = [];
    for (const start of this._starts(masterEvent, Date.parse(windowStartUtc) - length, Date.parse(windowEndUtc))) {
      const key = allDay ? isoDay(start) : new Date(start).toISOString();
      if (removed.has(key)) continue;
      const occurrenceId = `${masterEvent.id}_${key}`;
      const exception = changed.get(key);
      if (exception) {
        if (exception.status !== "cancelled") occurrences.push({ ...exception, occurrenceId, masterEventId: masterEvent.id, isException: true });
        continue;
      }
      occurrences.push({
        ...masterEvent, id: occurrenceId, occurrenceId, masterEventId: masterEvent.id,
        startAtUtc: allDay ? null : key, endAtUtc: allDay ? null : new Date(start + span).toISOString(),
        startDate: allDay ? key : null, endDate: allDay ? isoDay(start + span) : null,
        isException: false, isOccurrence: true,
      });
    }
    return occurrences;
  }

  /**
   * The master's own start after one of its occurrences was moved from `from` to `to`: moved by the same
   * days and clock time in the series' zone, so a change over a clock change doesn't shift the others.
   */
  static shiftedStart(master, from, to) {
    if (master.allDay) return isoDay(dayMs(master.startDate) + dayMs(to) - dayMs(from));
    return this.shiftedKeys(master, from, to, [master.startAtUtc])[0];
  }

  /** Original starts (removed occurrences) moved the same way, so they still name the same occurrences. */
  static shiftedKeys(master, from, to, keys) {
    if (master.allDay) return keys.map((key) => isoDay(dayMs(key) + dayMs(to) - dayMs(from)));
    const zone = this.zoneOf(master);
    const by = this.wallTime(Date.parse(from), zone).until(this.wallTime(Date.parse(to), zone), { largestUnit: "day" });
    return keys.map((key) => new Date(this.moment(this.wallTime(Date.parse(key), zone).add(by), zone)).toISOString());
  }

  /** The rules after a move by whole days: weekly days move along. Null when the rule names days that can't. */
  static shiftedRules(master, from, to) {
    const zone = this.zoneOf(master);
    const day = (value) => (master.allDay ? dayMs(value) : this.wallTime(Date.parse(value), zone).toPlainDate().toZonedDateTime("UTC").epochMilliseconds);
    const days = Math.round((day(to) - day(from)) / DAY_MS);
    const { rrule } = this.recurrenceOf(master);
    if (!days) return rrule;
    const moved = rrule.map((rule) => {
      const parsed = this.parseRRule(rule);
      if (!parsed.byDay && !parsed.byMonthDay && !parsed.bySetPos && !/BY(?:YEARDAY|WEEKNO)=/iu.test(rule)) return rule;
      if (parsed.freq !== "WEEKLY" || !parsed.byDay || parsed.bySetPos) return null;
      const byDay = parsed.byDay.map((name) => WEEKDAYS[(((WEEKDAYS.indexOf(name) + days) % 7) + 7) % 7]);
      return rule.replace(/BYDAY=[^;]*/iu, `BYDAY=${byDay.join(",")}`);
    });
    return moved.includes(null) ? null : moved;
  }

  /**
   * The recurrence of `event` with what the person chose: { frequency (none, daily, weekdays, weekly, monthly, yearly), every, and its end: until
   * (a day, itself included), count or forever }. What isn't named stays, with the rule's other parts and the days taken out of it. null: no repeat.
   */
  static withRepeat(event, { frequency, every, until, count, forever }) {
    if (frequency === "none") return null;
    const { rrule: [first, ...more], exdate, rdate } = this.recurrenceOf(event), zone = this.zoneOf(event);
    let part = new Map((first ? ruleText(first).toUpperCase().split(";") : []).filter(Boolean).map((item) => item.split("=")));
    const same = !frequency || frequency === this.frequencyOf(part);
    if (!first && !frequency) throw badRepeat("Say how often the event repeats");
    if (!same) part = new Map([["FREQ", frequency === "weekdays" ? "WEEKLY" : frequency.toUpperCase()], ...(frequency === "weekdays" ? [["BYDAY", WORKDAYS]] : []), ...["UNTIL", "COUNT"].filter((name) => part.has(name)).map((name) => [name, part.get(name)])]);
    if (every) { if (every > 1) part.set("INTERVAL", every); else part.delete("INTERVAL"); }
    if ([until, count, forever].filter(Boolean).length > 1) throw badRepeat("A repeat ends on a day, after a number of times, or never: name one");
    if (until || count || forever) { part.delete("UNTIL"); part.delete("COUNT"); }
    const start = event.allDay ? null : this.wallTime(Date.parse(event.startAtUtc), zone), startDay = event.allDay ? event.startDate : start.toPlainDate().toString();
    if (until && until < startDay) throw badRepeat("The last day of the repeat is before the event");
    if (this.frequencyOf(part) === "weekdays" && [0, 6].includes(new Date(dayMs(startDay)).getUTCDay())) throw badRepeat("An event on every weekday starts on a weekday");
    if (until) part.set("UNTIL", event.allDay ? until.replaceAll("-", "") : basicUtc(this.moment(Temporal.PlainDate.from(until).toPlainDateTime({ hour: 23, minute: 59, second: 59 }), zone)));
    if (count) part.set("COUNT", count);
    const rule = `RRULE:${[...part].map((item) => item.join("=")).join(";")}`;
    return { rrule: [rule, ...(same ? more.map((line) => `RRULE:${ruleText(line)}`) : [])], ...(same && exdate.length ? { exdate } : {}), ...(same && rdate.length ? { rdate } : {}) };
  }

  static frequencyOf(part) { return part.get("FREQ") === "WEEKLY" && part.get("BYDAY") === WORKDAYS && !(part.get("INTERVAL") > 1) ? "weekdays" : part.get("FREQ")?.toLowerCase(); }

  /** The rules ended just before `key`; COUNT becomes UNTIL so the earlier occurrences stay as they were. */
  static rulesEndingBefore(master, key) {
    const until = key.includes("T") ? basicUtc(Date.parse(key) - 1000) : isoDay(dayMs(key) - DAY_MS).replaceAll("-", "");
    return this.recurrenceOf(master).rrule.map((rule) => `${rule.replace(/;?(UNTIL|COUNT)=[^;]*/giu, "").replace(/^;/u, "")};UNTIL=${until}`);
  }

  /** The rules of the series that goes on from `key`: what is left of COUNT, the same UNTIL. */
  static rulesFrom(master, key) {
    return this.recurrenceOf(master).rrule.map((rule) => {
      const count = this.parseRRule(rule)?.count;
      if (!count) return rule;
      const before = this.countBefore({ ...master, recurrence: { rrule: [rule] } }, key);
      return rule.replace(/COUNT=\d+/iu, `COUNT=${Math.max(1, count - before)}`);
    });
  }
}
