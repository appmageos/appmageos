// `calendar`: events and reminders (CalendarRpc), one definition for os-cfg and the Assistant's
// `os` tool (CliGroup.js). A time is never made up: create/remind need the time the person named,
// as local time ("Friday at one": 2026-12-11T13:00), stored as UTC.
import { z } from "zod";
import { defineCliGroup, asksAgain } from "./CliGroup.js";

const limit = (n) => z.number().int().positive().max(200).default(n);

function dayBounds(offsetDays = 0) {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offsetDays, 0, 0, 0);
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offsetDays, 23, 59, 59);
  return { start: start.toISOString(), end: end.toISOString() };
}

/** How an event repeats; what isn't named stays as it is. */
const REPEAT = {
  repeat: z.enum(["none", "daily", "weekdays", "weekly", "monthly", "yearly"]).optional().describe("weekdays: Monday to Friday"),
  repeatEvery: z.number().int().min(1).max(999).optional().describe("2 with weekly: every second week"),
  repeatUntil: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u).optional().describe("Last day, YYYY-MM-DD"),
  repeatCount: z.number().int().min(1).max(999).optional().describe("Ends after this many times"),
};
const repeatOf = (a) => {
  const repeat = { frequency: a.repeat, every: a.repeatEvery, until: a.repeatUntil, count: a.repeatCount, forever: a.repeatForever };
  for (const key of Object.keys(repeat)) if (repeat[key] === undefined) delete repeat[key];
  return Object.keys(repeat).length ? { repeat } : {};
};
/** Which days of a repeating event a change is for. */
const SCOPE = "Of a repeating event: event (one day, by that day's id), following (that day and all later ones) or series (every day); ask when the person didn't say which";
/** Whether the account mails the event's guests; without it, all of them. */
const notifyAttendees = z.enum(["all", "external_only", "none"]).optional().describe("Who of the guests is mailed about it (default all); an account that mails every change refuses the others");

/** A time the calendar can store: ISO-like and parseable ("Friday at one" is not). */
export function isTime(value) {
  return /^\d{4}-\d{2}-\d{2}/u.test(String(value || "")) && Number.isFinite(Date.parse(value));
}

/**
 * A time as UTC ISO. One without an offset is this machine's local time: "2026-12-11T13:00:00" for
 * lunch at one was stored as 13:00 UTC, 18:30 in India (test VM take h, 2026-12-10). The commands ask
 * for local time (as the person says it); a model computing an offset got it wrong (take o: "Z").
 */
export function utcTime(value) {
  return new Date(value).toISOString();
}

/** `iso` moved by `ms`, as UTC ISO. */
export function shiftTime(iso, ms) {
  return new Date(Date.parse(iso) + ms).toISOString();
}

export const CALENDAR_CLI = defineCliGroup({
  namespace: "calendar",
  rpcClass: "CalendarRpc",
  description: "Calendar events (local and connected accounts)",
  docs: "agent.data",
  reference: "summary",
  samples: { calendarId: "cal-1" },
  commands: {
    today: { description: "Today's events", risk: "read", effect: "read", quick: true, intents: ["what is on today", "schedule today", "agenda", "meetings today"], to: () => ({ rpc: "CalendarRpc.getOccurrences", params: dayBounds(0) }) },
    tomorrow: { description: "Tomorrow's events", risk: "read", effect: "read", quick: true, intents: ["schedule tomorrow", "meetings tomorrow", "what is on tomorrow"], to: () => ({ rpc: "CalendarRpc.getOccurrences", params: dayBounds(1) }) },
    range: {
      description: "Events between two times", risk: "read", effect: "read",
      examples: [{ args: { start: "2026-12-07T00:00:00+05:30", end: "2026-12-13T23:59:59+05:30" } }],
      args: z.object({ start: z.string().min(1).describe("ISO time"), end: z.string().min(1).describe("ISO time") }),
      to: (a) => ({ rpc: "CalendarRpc.getOccurrences", params: a }),
    },
    upcoming: { description: "Next calendar events", risk: "read", effect: "read", quick: true, flags: { limit: "-l, --limit <n>" }, intents: ["next meeting", "when is my next meeting", "what is next", "coming up"], args: z.object({ limit: limit(10) }), to: (a) => ({ rpc: "CalendarRpc.getUpcoming", params: a }) },
    search: { description: "Search events", risk: "read", effect: "read", flags: { limit: "-l, --limit <n>" }, examples: [{ cmd: "calendar search dentist" }], args: z.object({ query: z.string().min(1), limit: limit(20) }), positional: ["query"], to: (a) => ({ rpc: "CalendarRpc.searchEvents", params: a }) },
    get: { description: "One calendar event in full", risk: "read", effect: "read", examples: [{ cmd: "calendar get e42" }], args: z.object({ eventId: z.string().min(1) }), positional: ["eventId"], to: (a) => ({ rpc: "CalendarRpc.getEvent", params: a }) },
    list: { description: "Your calendars (local and synced)", risk: "read", effect: "read", to: () => ({ rpc: "CalendarRpc.listCalendars", params: {} }) },
    create: { allowance: asksAgain("may be saved to an online account that other people see"),
      description: "Create an event", risk: "local-write", quick: true, effect: { effect: "change", target: () => "calendar:new-event" },
      flags: { start: "-s, --start <iso>", end: "-e, --end <iso>", location: "-l, --location <loc>", calendarId: "-c, --cal <calendarId>", description: "-d, --desc <text>" },
      intents: ["add an appointment", "add a meeting", "schedule a meeting", "put on my calendar", "put it in my calendar", "put in calendar", "book a slot", "every other week"],
      // 2026-12-10 default s05: "lunch with Priya on Friday at one" was created at the current time
      // (three times): a time the model gave under another name was dropped and start defaulted to
      // now. A time is never made up: start is required (unless allDay) and must be a real time.
      args: z.object({
        title: z.string().min(1),
        start: z.string().optional().describe("Local time as said, no offset or Z (Friday at 1 pm: 2026-12-11T13:00), or a date with allDay"),
        end: z.string().optional().describe("Default: one hour after start"),
        allDay: z.boolean().default(false),
        location: z.string().optional(),
        description: z.string().optional(),
        calendarId: z.string().optional(),
        remindMinutesBefore: z.number().int().min(0).max(40320).optional().describe("A desktop notification this many minutes before"),
        ...REPEAT,
      }).superRefine((a, ctx) => {
        if (!a.start && !a.allDay) ctx.addIssue({ code: "custom", path: ["start"], message: "Required: the event's local time, e.g. 2026-12-11T13:00 (nothing was created; never use the current time for a time the person named)" });
        if (!a.repeat && (a.repeatEvery || a.repeatUntil || a.repeatCount)) ctx.addIssue({ code: "custom", path: ["repeat"], message: "Required with the others: how often it repeats, e.g. weekly" });
        for (const key of ["start", "end"]) if (a[key] && !isTime(a[key])) ctx.addIssue({ code: "custom", path: [key], message: `"${a[key]}" is not a time: give the local time, e.g. 2026-12-11T13:00` });
      }),
      positional: ["title"],
      examples: [{ args: { title: "Dentist", start: "2026-12-08T10:00", end: "2026-12-08T11:00" } }],
      to: (a) => {
        const today = new Date().toISOString().slice(0, 10);
        return { rpc: "CalendarRpc.createEvent", params: {
          calendarId: a.calendarId, title: a.title, description: a.description, location: a.location, allDay: a.allDay,
          startDate: a.allDay ? (a.start || today).slice(0, 10) : null,
          endDate: a.allDay ? (a.end || a.start || today).slice(0, 10) : null,
          startAtUtc: a.allDay ? null : utcTime(a.start),
          endAtUtc: a.allDay ? null : (a.end ? utcTime(a.end) : shiftTime(a.start, 3_600_000)),
          ...repeatOf(a),
          ...(a.remindMinutesBefore !== undefined ? { reminders: [{ method: "os_notification", minutesBefore: a.remindMinutesBefore, providerManaged: false }] } : {}),
        } };
      },
    },
    // 2026-12-10 default s05: "remind me tomorrow at nine to send the deck" sent a notification to a
    // phone (none connected) or made an event at the current time. A reminder needs no device: an
    // entry in the calendar whose notification shows on this desktop at that time (ReminderEngine).
    remind: { allowance: asksAgain("may be saved to an online account that other people see"),
      description: "Remind me at a day and time: a notification on this desktop then (no phone needed)", risk: "local-write", quick: true,
      effect: { effect: "change", target: () => "calendar:new-event" },
      intents: ["remind me tomorrow at", "remind me at nine", "remind me on friday", "set a reminder for", "don't let me forget", "reminder tomorrow morning"],
      args: z.object({
        text: z.string().min(1).describe("What to be reminded of, in the person's words (\"Send the deck\")"),
        // start, as in calendar create: one name for an entry's time (the model gave create "at").
        start: z.string().min(1).describe("Local time as said, no offset or Z (tomorrow at nine: 2026-12-11T09:00)"),
      }).refine((a) => isTime(a.start), { path: ["start"], message: "Not a time: give the local time, e.g. 2026-12-11T09:00" }),
      positional: ["text"],
      examples: [{ args: { text: "Send the deck", start: "2026-12-11T09:00" } }],
      to: (a) => ({ rpc: "CalendarRpc.createEvent", params: {
        title: a.text, allDay: false, startDate: null, endDate: null, startAtUtc: utcTime(a.start), endAtUtc: shiftTime(a.start, 15 * 60_000),
        availability: "free", reminders: [{ method: "os_notification", minutesBefore: 0, providerManaged: false }],
      } }),
    },
    update: { allowance: asksAgain("may be saved to an online account that other people see"),
      description: "Change an event", risk: "local-write", effect: { effect: "change", target: (a) => (a?.eventId ? `calendar:event:${a.eventId}` : null) },
      flags: { title: "-t, --title <title>", location: "-l, --location <loc>", start: "-s, --start <iso>", end: "-e, --end <iso>", scope: "--scope <scope>", calendarId: "-c, --cal <calendarId>", notifyAttendees: "--notify <all|external_only|none>" },
      intents: ["move my appointment", "reschedule", "change the meeting", "remind me earlier about the meeting"],
      examples: [{ args: { eventId: "e42", start: "2026-12-08T15:00", end: "2026-12-08T16:00" } }],
      // the event's own field names (CalendarRpc.updateEvent's patch) are the same inputs
      aliases: { startAtUtc: "start", endAtUtc: "end" },
      args: z.object({ eventId: z.string().min(1), title: z.string().optional(), location: z.string().optional(), start: z.string().optional(), end: z.string().optional(), scope: z.enum(["event", "following", "series"]).default("event").describe(SCOPE), calendarId: z.string().optional().describe("Move it to this calendar; only an event of a calendar on this computer"), notifyAttendees,
        remindMinutesBefore: z.number().int().min(0).max(40320).optional().describe("Its reminder: this many minutes before (0: at the start)"), clearReminder: z.boolean().optional().describe("Take its reminders away"), ...REPEAT, repeatForever: z.boolean().optional().describe("Take the end of the repeat away") }),
      positional: ["eventId"],
      to: (a) => ({ rpc: "CalendarRpc.updateEvent", params: { eventId: a.eventId, scope: a.scope, ...(a.notifyAttendees ? { notifyAttendees: a.notifyAttendees } : {}), patch: {
        ...(a.calendarId ? { calendarId: a.calendarId } : {}), ...(a.title ? { title: a.title } : {}), ...(a.location ? { location: a.location } : {}),
        ...(a.start && isTime(a.start) ? { startAtUtc: utcTime(a.start) } : a.start ? { startAtUtc: a.start } : {}), ...(a.end && isTime(a.end) ? { endAtUtc: utcTime(a.end) } : a.end ? { endAtUtc: a.end } : {}),
        ...repeatOf(a),
        ...(a.clearReminder ? { reminders: [] } : a.remindMinutesBefore !== undefined ? { reminders: [{ method: "os_notification", minutesBefore: a.remindMinutesBefore, providerManaged: false }] } : {}),
      } } }),
    },
    delete: { description: "Delete an event", risk: "destructive", flags: { scope: "--scope <scope>", notifyAttendees: "--notify <all|external_only|none>" }, effect: { effect: "destructive", target: (a) => (a?.eventId ? `calendar:event:${a.eventId}` : null) }, intents: ["cancel the meeting", "remove the event"], examples: [{ cmd: "calendar delete e42" }], args: z.object({ eventId: z.string().min(1), scope: z.enum(["event", "following", "series"]).default("event").describe(SCOPE), notifyAttendees }), positional: ["eventId"], to: (a) => ({ rpc: "CalendarRpc.deleteEvent", params: a }) },
    // The organiser is told.
    respond: { description: "Accept, decline or tentatively accept", risk: "outward", effect: { effect: "outward", target: (a) => (a?.eventId ? `calendar:event:${a.eventId}` : null) }, intents: ["accept the invite", "decline the meeting"], examples: [{ cmd: "calendar respond e42 accepted" }], args: z.object({ eventId: z.string().min(1), response: z.enum(["accepted", "declined", "tentative"]), scope: z.enum(["event", "series"]).default("series").describe("For a day of a repeating event: that day only (event), or all") }), flags: { scope: "--scope <scope>" }, positional: ["eventId", "response"], to: (a) => ({ rpc: "CalendarRpc.respondToEvent", params: a }) },
    "delete-cal": { description: "Delete a calendar (and its events)", risk: "destructive", args: ["calendarId"], rpc: "deleteCalendar", params: (a) => ({ calendarId: a.calendarId }) },
    sync: { allowance: asksAgain("exchanges data with an online account"), description: "Sync connected calendars now (two-way)", risk: "outward", rpc: "syncNow", params: () => ({}) },
    conflicts: { description: "Events changed here and in their online calendar, with both versions; they wait for a choice", risk: "read", effect: "read", intents: ["calendar conflicts", "event changed in two places"], to: () => ({ rpc: "CalendarRpc.listConflicts", params: {} }) },
    "resolve-conflict": { description: "Keep one version of such an event: this computer's (local) or the account's (remote). Ask which", risk: "outward", effect: { effect: "outward", target: (a) => (a?.conflictId ? `calendar:conflict:${a.conflictId}` : null) }, intents: ["keep my version of the event", "use the online version of the event"], examples: [{ cmd: "calendar resolve-conflict c7 local" }],
      args: z.object({ conflictId: z.string().min(1), resolution: z.enum(["local", "remote"]) }), positional: ["conflictId", "resolution"], to: (a) => ({ rpc: "CalendarRpc.resolveConflict", params: a }) },
    "sync-questions": { description: "Calendars that wait for an answer: many events would go, or their account was removed", risk: "read", effect: "read", intents: ["events are gone from my online calendar", "calendar asks about many deleted events", "remove the calendar of an account I removed"], to: () => ({ rpc: "CalendarRpc.listSyncQuestions", params: {} }) },
    "answer-sync": { description: "Answer such a question for one calendar. Ask the person which", risk: "destructive", effect: { effect: "destructive", target: (a) => (a?.calendarId ? `calendar:sync:${a.calendarId}` : null) }, intents: ["keep the events that are gone online", "delete them in the online calendar too"], examples: [{ cmd: "calendar answer-sync cal7 keep-here" }],
      args: z.object({ calendarId: z.string().min(1), choice: z.enum(["keep-here", "delete-here", "restore", "delete-there", "keep-calendar", "remove-calendar"]).describe("Gone online: keep-here or delete-here; deleted here: restore or delete-there; account removed: keep-calendar (into one on this computer) or remove-calendar") }), positional: ["calendarId", "choice"], to: (a) => ({ rpc: "CalendarRpc.answerSyncQuestion", params: a }) },
    "not-uploaded": { description: "Changes an online calendar refused, which are only on this computer", risk: "read", effect: "read", intents: ["why is my event not in google calendar", "calendar changes that failed"], to: () => ({ rpc: "CalendarRpc.listFailedUploads", params: {} }) },
    "retry-upload": { description: "Send refused changes to the online calendar again (one event, or all)", risk: "outward", effect: { effect: "outward", target: (a) => (a?.eventId ? `calendar:event:${a.eventId}` : "calendar:uploads") }, intents: ["try the calendar upload again"], examples: [{ cmd: "calendar retry-upload" }], args: z.object({ eventId: z.string().min(1).optional() }), positional: ["eventId"], to: (a) => ({ rpc: "CalendarRpc.retryUploads", params: a }) },
  },
});
