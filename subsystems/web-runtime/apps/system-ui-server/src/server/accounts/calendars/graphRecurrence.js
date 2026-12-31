// How an event repeats, between iCalendar rules (RFC 5545) and Microsoft Graph's patternedRecurrence.
import { RecurrenceEngine } from "../../calendar/RecurrenceEngine.js";
import { validZone } from "../../helpers/system-time-zone.js";
import { windowsZone, zoneNamed } from "./zoneNames.js";

const DAYS = { MO: "monday", TU: "tuesday", WE: "wednesday", TH: "thursday", FR: "friday", SA: "saturday", SU: "sunday" };
const CODES = Object.fromEntries(Object.entries(DAYS).map(([code, name]) => [name, code]));
const INDEX = ["first", "second", "third", "fourth"];
const unsupported = () => Object.assign(new Error("Microsoft calendars can't repeat an event this way"), { status: 400, code: "RECURRENCE_UNSUPPORTED" });

/** The rule of a Graph recurrence as an RRULE line, or null. */
export function ruleOf(recurrence) {
  const { pattern, range } = recurrence || {};
  if (!pattern || !range) return null;
  const days = (pattern.daysOfWeek || []).map((name) => CODES[name.toLowerCase()]).filter(Boolean), nth = pattern.index === "last" ? -1 : INDEX.indexOf(pattern.index) + 1 || 1;
  // The 31st is the last day of a shorter month at Microsoft; in an RRULE that month would be left out.
  const date = pattern.dayOfMonth > 28 ? [`BYMONTHDAY=${Array.from({ length: pattern.dayOfMonth - 27 }, (_, index) => 28 + index).join()}`, "BYSETPOS=-1"] : [`BYMONTHDAY=${pattern.dayOfMonth}`];
  const nthDay = days.length === 1 ? [`BYDAY=${nth}${days[0]}`] : [`BYDAY=${days.join()}`, `BYSETPOS=${nth}`], month = [`BYMONTH=${pattern.month}`];
  const parts = { daily: ["DAILY"], weekly: ["WEEKLY", `BYDAY=${days.join()}`, ...(CODES[pattern.firstDayOfWeek] ? [`WKST=${CODES[pattern.firstDayOfWeek]}`] : [])], absoluteMonthly: ["MONTHLY", ...date], relativeMonthly: ["MONTHLY", ...nthDay],
    absoluteYearly: ["YEARLY", ...month, ...date], relativeYearly: ["YEARLY", ...month, ...nthDay] }[pattern.type];
  if (!parts) return null;
  const end = range.type === "numbered" ? [`COUNT=${range.numberOfOccurrences}`] : range.type === "endDate" ? [`UNTIL=${range.endDate.replaceAll("-", "")}`] : [];
  return `RRULE:FREQ=${[...parts.slice(0, 1), ...(pattern.interval > 1 ? [`INTERVAL=${pattern.interval}`] : []), ...parts.slice(1), ...end].join(";")}`;
}

/** An event's rule for Graph; null when it doesn't repeat. What Microsoft can't do is refused, not sent as something else. */
export function graphRecurrence(event) {
  const { rrule, rdate } = RecurrenceEngine.recurrenceOf(event);
  if (!rrule.length && !rdate.length) return null;
  if (rrule.length !== 1 || rdate.length) throw unsupported();
  const rule = RecurrenceEngine.parseRRule(rrule[0]), zone = event.allDay ? "UTC" : RecurrenceEngine.zoneOf(event);
  const start = event.allDay ? Temporal.PlainDateTime.from(`${event.startDate}T00:00:00`) : RecurrenceEngine.wallTime(Date.parse(event.startAtUtc), zone);
  if (/\b(?:BYHOUR|BYMINUTE|BYSECOND|BYYEARDAY|BYWEEKNO)=/u.test(rrule[0]) || !["DAILY", "WEEKLY", "MONTHLY", "YEARLY"].includes(rule.freq)) throw unsupported();
  const today = Object.keys(DAYS)[start.dayOfWeek - 1], week = DAYS[/WKST=(\w\w)/u.exec(rrule[0])?.[1]] || "monday";
  const pattern = { interval: rule.interval }, byDay = rule.byDay?.map((day) => /^([+-]?\d+)?(\w\w)$/u.exec(day)), names = (list) => list.map((day) => DAYS[day[2]]);
  if (rule.freq === "DAILY" || rule.freq === "WEEKLY") {
    if (rule.byMonthDay || rule.byMonth || rule.bySetPos || byDay?.some((day) => day[1]) || (rule.freq === "DAILY" && byDay && rule.interval > 1)) throw unsupported();
    Object.assign(pattern, rule.freq === "DAILY" && !byDay ? { type: "daily" } : { type: "weekly", daysOfWeek: byDay ? names(byDay) : [DAYS[today]], firstDayOfWeek: week });
  } else {
    const yearly = rule.freq === "YEARLY";
    if (yearly ? (rule.byMonth?.length ?? 1) !== 1 || (byDay && !rule.byMonth) : rule.byMonth) throw unsupported();
    if (yearly) pattern.month = rule.byMonth?.[0] || start.month;
    if (byDay) {
      const places = [...new Set(byDay.map((day) => Number(day[1]) || 0))], place = places[0] || rule.bySetPos?.[0];
      if (places.length !== 1 || (places[0] && (rule.bySetPos || byDay.length > 1)) || rule.byMonthDay || (rule.bySetPos?.length ?? 1) !== 1 || ![1, 2, 3, 4, -1].includes(place)) throw unsupported();
      Object.assign(pattern, { type: yearly ? "relativeYearly" : "relativeMonthly", daysOfWeek: names(byDay), index: place === -1 ? "last" : INDEX[place - 1], ...(yearly ? {} : { firstDayOfWeek: week }) });
    } else {
      const dates = rule.byMonthDay || [start.day], lastOf = rule.bySetPos?.[0] === -1 && dates[0] === 28 && dates.every((date, index) => date === 28 + index);
      if ((dates.length > 1 && !lastOf) || (rule.bySetPos && !lastOf) || dates.some((date) => date < 1)) throw unsupported();
      Object.assign(pattern, { type: yearly ? "absoluteYearly" : "absoluteMonthly", dayOfMonth: dates.at(-1) });
    }
  }
  const range = { startDate: start.toPlainDate().toString(), recurrenceTimeZone: windowsZone(zone), type: "noEnd" };
  if (rule.count) Object.assign(range, { type: "numbered", numberOfOccurrences: rule.count });
  else if (rule.until) Object.assign(range, { type: "endDate", endDate: lastDate(rule.until, start, zone) });
  return { pattern, range };
}

/** The last date a series can fall on: UNTIL is a moment, and one before that day's start leaves the day out. */
function lastDate(until, start, zone) {
  const date = `${until.slice(0, 4)}-${until.slice(4, 6)}-${until.slice(6, 8)}`;
  if (!until.includes("T")) return date;
  const at = Temporal.PlainDateTime.from(`${date}T${until.slice(9, 11)}:${until.slice(11, 13)}:${until.slice(13, 15) || "00"}`);
  const wall = until.endsWith("Z") ? RecurrenceEngine.wallTime(at.toZonedDateTime("UTC").epochMilliseconds, zone) : at;
  return (Temporal.PlainTime.compare(wall.toPlainTime(), start.toPlainTime()) < 0 ? wall.subtract({ days: 1 }) : wall).toPlainDate().toString();
}

/** The IANA zone of a Graph event: the one it repeats in, else the one it was made in. */
export const zoneOfGraph = (event) => zoneNamed(event.recurrence?.range?.recurrenceTimeZone) || zoneNamed(event.originalStartTimeZone) || validZone("UTC");
