// What differs between two versions of an event: the one here, the account's, and the one both had before.
import { RecurrenceEngine } from "./RecurrenceEngine.js";

const text = (value) => String(value ?? "").replace(/\r\n?/gu, "\n").trim();
const moment = (value) => (value ? Date.parse(value) : 0);
const rules = (event) => {
  if (event.isOccurrence || event.isRecurrenceException) return "[]"; // one day; the rule is the series' own
  const { rrule, rdate } = RecurrenceEngine.recurrenceOf(event);
  if (!rrule.length && !rdate.length) return "[]";
  // The same rule, however the account orders its parts and whether it names what is so anyway.
  return JSON.stringify([rrule.map((rule) => rule.toUpperCase().split(";").filter((part) => part && !/^(?:INTERVAL=1|WKST=.*)$/u.test(part)).sort().join(";")).sort(), rdate]);
};

/** How each field is compared. */
const READ = {
  title: (event) => text(event.title === "(No Title)" ? "" : event.title), location: (event) => text(event.location), description: (event) => text(event.description),
  startAtUtc: (event) => moment(event.startAtUtc), endAtUtc: (event) => moment(event.endAtUtc), startDate: (event) => text(event.startDate), endDate: (event) => text(event.endDate),
  recurrence: rules, allDay: (event) => Boolean(event.allDay), startTimezone: (event) => text(event.startTimezone), endTimezone: (event) => text(event.endTimezone),
  visibility: (event) => event.visibility || "default", availability: (event) => event.availability || "busy", conference: (event) => text(event.conference?.joinUrl),
  reminders: (event) => (event.reminders || []).map((item) => `${item.minutesBefore}:${item.method === "email" ? "email" : ""}`).sort().join(),
  attendees: (event) => (event.attendees || []).filter((guest) => guest.email && !guest.isSelf && !guest.isOrganizer).map((guest) => `${guest.email.trim().toLowerCase()}:${guest.role === "optional" ? "optional" : ""}`).sort().join(),
};
/** The fields a person is asked about when both sides changed them. Guests are joined instead (guestList.js). */
const CONTENT = ["title", "location", "startAtUtc", "endAtUtc", "startDate", "endDate", "description", "recurrence", "conference"];
const ASKED = [...CONTENT, "reminders", "visibility", "availability"];

export const differs = (name, a, b) => READ[name](a) !== READ[name](b);
/** The fields a person sees that differ between two versions; `contentOnly` leaves out what is each person's own setting. */
export const askedDifferences = (a, b, { contentOnly = false } = {}) => (contentOnly ? CONTENT : ASKED).filter((name) => differs(name, a, b));
/** Whether the account has everything already that was changed here. False for a field that can't be compared. */
export const hasAlready = (fields, here, there) => fields.length > 0 && fields.every((name) => READ[name] && !differs(name, here, there) && (name !== "recurrence" || sameDaysOut(here, there)));
const sameDaysOut = (a, b) => JSON.stringify(RecurrenceEngine.recurrenceOf(a).exdate.sort()) === JSON.stringify(RecurrenceEngine.recurrenceOf(b).exdate.sort());

/** The patch without what it doesn't change: sent along, it would undo what somebody else changed there meanwhile. */
export function onlyChanges(patch, event) {
  const PLAIN = ["title", "location", "description", "visibility", "availability", "conference", "reminders"];
  const same = (name) => (PLAIN.includes(name) && !differs(name, patch, event)) || (name === "recurrence" && !differs(name, { ...event, recurrence: patch.recurrence }, event) && sameDaysOut({ ...event, recurrence: patch.recurrence }, event));
  return Object.fromEntries(Object.entries(patch).filter(([name]) => !same(name)));
}
