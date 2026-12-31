// Spec: docs/usage.md, "Repeating events: days and times". Real service, real SQLite; the account is a local fake.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import UnifiedCalendarService from "../../system-ui-server/src/server/services/UnifiedCalendarService.js";
import GoogleProvider from "../../system-ui-server/src/server/accounts/providers/GoogleProvider.js";
import { RecurrenceEngine } from "../../system-ui-server/src/server/calendar/RecurrenceEngine.js";
import { IcsParserSerializer } from "../../system-ui-server/src/server/calendar/IcsParserSerializer.js";

const NY = "America/New_York";
const HOUR = 3600000;
const series = (rule, start, zone = "UTC", extra = {}) => ({ id: "m", title: "S", allDay: false, isRecurringMaster: true, startAtUtc: new Date(start).toISOString(),
  endAtUtc: new Date(Date.parse(start) + HOUR).toISOString(), startTimezone: zone, recurrence: { rrule: [`RRULE:${rule}`] }, ...extra });
const expand = (master, from, to, exceptions) => RecurrenceEngine.expandMasterOccurrences(master, from, to, exceptions);
const starts = (list) => list.map((item) => item.startAtUtc || item.startDate);

// Expected days worked out with an independent implementation (python-dateutil).
const RULES = [
  ["second Tuesday", "FREQ=MONTHLY;BYDAY=2TU", "2026-01-13T09:00:00Z", ["2026-01-13", "2026-02-10", "2026-03-10", "2026-04-14", "2026-05-12"]],
  ["last Friday", "FREQ=MONTHLY;BYDAY=-1FR", "2026-01-30T09:00:00Z", ["2026-01-30", "2026-02-27", "2026-03-27", "2026-04-24", "2026-05-29"]],
  ["every other week on two days", "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE", "2026-01-05T18:00:00Z", ["2026-01-05", "2026-01-07", "2026-01-19", "2026-01-21", "2026-02-02"]],
  ["weeks starting on Sunday", "FREQ=WEEKLY;INTERVAL=2;WKST=SU;BYDAY=TU,SU", "1997-08-05T09:00:00Z", ["1997-08-05", "1997-08-17", "1997-08-19", "1997-08-31", "1997-09-02"]],
  ["weeks starting on Monday", "FREQ=WEEKLY;INTERVAL=2;WKST=MO;BYDAY=TU,SU", "1997-08-05T09:00:00Z", ["1997-08-05", "1997-08-10", "1997-08-19", "1997-08-24", "1997-09-02"]],
  ["the 31st, only where there is one", "FREQ=MONTHLY", "2026-01-31T09:00:00Z", ["2026-01-31", "2026-03-31", "2026-05-31", "2026-07-31", "2026-08-31"]],
  ["last workday", "FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1", "2026-01-30T09:00:00Z", ["2026-01-30", "2026-02-27", "2026-03-31", "2026-04-30", "2026-05-29"]],
  ["last day of the month", "FREQ=MONTHLY;BYMONTHDAY=-1", "2026-01-31T09:00:00Z", ["2026-01-31", "2026-02-28", "2026-03-31", "2026-04-30", "2026-05-31"]],
  ["29 February", "FREQ=YEARLY", "2024-02-29T09:00:00Z", ["2024-02-29", "2028-02-29", "2032-02-29", "2036-02-29", "2040-02-29"]],
  ["fourth Thursday of November", "FREQ=YEARLY;BYMONTH=11;BYDAY=4TH", "2026-11-26T09:00:00Z", ["2026-11-26", "2027-11-25", "2028-11-23", "2029-11-22", "2030-11-28"]],
  ["three times", "FREQ=DAILY;COUNT=3", "2026-01-13T09:00:00Z", ["2026-01-13", "2026-01-14", "2026-01-15"]],
];
for (const [name, rule, start, days] of RULES) {
  test(`repeat rule: ${name}`, () => {
    const found = expand(series(rule, start), start, new Date(Date.parse(start) + 17 * 366 * 24 * HOUR).toISOString());
    assert.deepEqual(starts(found).slice(0, 5).map((at) => at.slice(0, 10)), days);
    assert.ok(starts(found).every((at) => at.slice(11) === start.slice(11, 19) + ".000Z"));
  });
}

test("a series keeps its clock time in its own zone when the clocks change, in both directions", () => {
  assert.deepEqual(starts(expand(series("FREQ=WEEKLY", "2026-03-03T14:00:00Z", NY), "2026-03-01", "2026-03-20")), ["2026-03-03T14:00:00.000Z", "2026-03-10T13:00:00.000Z", "2026-03-17T13:00:00.000Z"]);
  assert.deepEqual(starts(expand(series("FREQ=DAILY", "2026-10-31T13:00:00Z", NY), "2026-10-31", "2026-11-02T23:00:00Z")), ["2026-10-31T13:00:00.000Z", "2026-11-01T14:00:00.000Z", "2026-11-02T14:00:00.000Z"]);
});

test("the weekday of a rule is the day in the event's zone, not in UTC", () => {
  // Tuesday 20:00 in New York is Wednesday in UTC.
  assert.deepEqual(starts(expand(series("FREQ=WEEKLY;BYDAY=TU", "2026-01-07T01:00:00Z", NY), "2026-01-01", "2026-01-16")), ["2026-01-07T01:00:00.000Z", "2026-01-14T01:00:00.000Z"]);
});

test("a long-running series still has occurrences after more than 1000 of them", () => {
  assert.deepEqual(starts(expand(series("FREQ=DAILY", "2016-01-01T09:00:00Z"), "2026-06-01T00:00:00Z", "2026-06-02T23:59:59Z")), ["2026-06-01T09:00:00.000Z", "2026-06-02T09:00:00.000Z"]);
});

test("UNTIL as a day includes that day in the event's zone; all-day series end on it too", () => {
  assert.equal(expand(series("FREQ=DAILY;UNTIL=20260309", "2026-03-06T23:00:00Z", NY), "2026-03-01", "2026-04-01").length, 4);
  const allDay = { id: "m", allDay: true, isRecurringMaster: true, startDate: "2026-03-06", endDate: "2026-03-07", recurrence: { rrule: ["FREQ=WEEKLY;UNTIL=20260320"] } };
  assert.deepEqual(expand(allDay, "2026-03-01", "2026-04-30").map((item) => [item.startDate, item.endDate]), [["2026-03-06", "2026-03-07"], ["2026-03-13", "2026-03-14"], ["2026-03-20", "2026-03-21"]]);
});

test("an occurrence that began before the window and still runs in it is found", () => {
  const night = series("FREQ=DAILY", "2026-01-01T22:00:00Z", "UTC", { endAtUtc: "2026-01-02T06:00:00.000Z" });
  assert.deepEqual(starts(expand(night, "2026-01-05T02:00:00Z", "2026-01-05T03:00:00Z")), ["2026-01-04T22:00:00.000Z"]);
});

test("a rule nobody can read shows the first day instead of hiding the event", () => {
  assert.deepEqual(starts(expand(series("FREQ=SOMETIMES", "2026-01-13T09:00:00Z"), "2026-01-01", "2026-03-01")), ["2026-01-13T09:00:00.000Z"]);
});

test("Google: zone, removed dates and extra dates of a series are read, and written back", () => {
  const google = new GoogleProvider();
  const read = google._googleEventToCanonical({ id: "g", summary: "Class", start: { dateTime: "2026-03-03T09:00:00-05:00", timeZone: NY }, end: { dateTime: "2026-03-03T10:00:00-05:00", timeZone: NY },
    recurrence: ["EXDATE;TZID=America/New_York:20260310T090000", "RRULE:FREQ=WEEKLY;COUNT=3", "RDATE:20260320T130000Z"] });
  assert.equal(read.startTimezone, NY);
  assert.deepEqual(starts(expand({ ...read, id: "m" }, "2026-03-01", "2026-04-01")), ["2026-03-03T14:00:00.000Z", "2026-03-17T13:00:00.000Z", "2026-03-20T13:00:00.000Z"]);
  const written = google._canonicalToGoogleEvent({ ...read, id: "m" });
  assert.deepEqual(written.recurrence, ["RRULE:FREQ=WEEKLY;COUNT=3", "EXDATE:20260310T130000Z", "RDATE:20260320T130000Z"]);
  assert.equal(written.start.timeZone, NY);
  assert.deepEqual(google._canonicalToGoogleEvent({ recurrence: null }).recurrence, [], "ending the repeating is sent");
});

async function service(t, { providerType = "local" } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "appmage-recurrence-rules-"));
  const it = new UnifiedCalendarService({ io: { emit() {}, on() {} } }, { baseDir: directory });
  it._processMutationQueue = async () => {};
  t.after(async () => { await it.storage.db.close(); await rm(directory, { recursive: true, force: true }); });
  await it.storage.init();
  const calendar = providerType === "local" ? await it.storage.ensureDefaultLocalCalendar() : await it.storage.createCalendar({ name: "Synced", providerType, accountId: "acc", providerCalendarId: "c@example.test" });
  return { it, calendar, find: (start, end) => it.getOccurrences({ start, end, calendarIds: [calendar.id] }) };
}

test("moving all events across a clock change moves each by the same clock time, and skipped ones stay skipped", async (t) => {
  const f = await service(t);
  const master = await f.it.createEvent({ calendarId: f.calendar.id, title: "Class", startAtUtc: "2026-03-03T14:00:00.000Z", endAtUtc: "2026-03-03T15:00:00.000Z", startTimezone: NY, recurrence: { rrule: ["RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=4"] } });
  await f.it.deleteEvent(`${master.id}_2026-03-10T13:00:00.000Z`, "event");
  // Tuesday 17 March 09:00 -> Wednesday 18 March 10:00 for all of them.
  await f.it.updateEvent(`${master.id}_2026-03-17T13:00:00.000Z`, { allDay: false, startAtUtc: "2026-03-18T14:00:00.000Z", endAtUtc: "2026-03-18T15:00:00.000Z" }, "series");
  assert.deepEqual(starts(await f.find("2026-03-01", "2026-04-30")), ["2026-03-04T15:00:00.000Z", "2026-03-18T14:00:00.000Z", "2026-03-25T14:00:00.000Z"]);
});

test("moving this and following to another weekday moves the rule's day with it", async (t) => {
  const f = await service(t);
  const master = await f.it.createEvent({ calendarId: f.calendar.id, title: "Class", startAtUtc: "2026-06-02T09:00:00.000Z", endAtUtc: "2026-06-02T10:00:00.000Z", startTimezone: "UTC", recurrence: { rrule: ["RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=4"] } });
  await f.it.updateEvent(`${master.id}_2026-06-16T09:00:00.000Z`, { allDay: false, startAtUtc: "2026-06-18T09:00:00.000Z", endAtUtc: "2026-06-18T10:00:00.000Z" }, "following");
  assert.deepEqual(starts(await f.find("2026-06-01", "2026-07-30")).map((at) => at.slice(0, 10)), ["2026-06-02", "2026-06-09", "2026-06-18", "2026-06-25"]);
});

test("a series on a chosen day of the month is not moved to a day its rule would not give", async (t) => {
  const f = await service(t);
  const master = await f.it.createEvent({ calendarId: f.calendar.id, title: "Board", startAtUtc: "2026-06-09T09:00:00.000Z", endAtUtc: "2026-06-09T10:00:00.000Z", startTimezone: "UTC", recurrence: { rrule: ["RRULE:FREQ=MONTHLY;BYDAY=2TU"] } });
  await assert.rejects(f.it.updateEvent(master.id, { allDay: false, startAtUtc: "2026-06-10T09:00:00.000Z", endAtUtc: "2026-06-10T10:00:00.000Z" }, "series"), (error) => error.code === "RECURRENCE_SCOPE_UNSUPPORTED");
  assert.equal((await f.it.getEvent(master.id)).startAtUtc, "2026-06-09T09:00:00.000Z");
});

test("synced series: a changed occurrence is shown once at its new time, a removed one not at all", async (t) => {
  const f = await service(t, { providerType: "google" });
  const google = new GoogleProvider();
  const at = (value) => ({ dateTime: value, timeZone: "UTC" });
  const items = [
    { id: "g", summary: "Standup", start: at("2026-06-01T09:00:00Z"), end: at("2026-06-01T09:30:00Z"), recurrence: ["RRULE:FREQ=DAILY;COUNT=5"] },
    { id: "g_2", recurringEventId: "g", summary: "Standup late", originalStartTime: at("2026-06-02T09:00:00Z"), start: at("2026-06-02T16:00:00Z"), end: at("2026-06-02T16:30:00Z") },
    { id: "g_3", recurringEventId: "g", status: "cancelled", originalStartTime: at("2026-06-03T09:00:00Z") },
    { id: "g_4", recurringEventId: "g", summary: "Standup moved", originalStartTime: at("2026-06-04T09:00:00Z"), start: at("2026-06-20T09:00:00Z"), end: at("2026-06-20T09:30:00Z") },
  ];
  const provider = { fetchCalendarEvents: async () => ({ events: items.map((item) => google._googleEventToCanonical(item)), nextSyncToken: "t" }) };
  await f.it._syncCalendarEvents({ id: "acc" }, provider, f.calendar, {}, null);
  await f.it._syncCalendarEvents({ id: "acc" }, provider, f.calendar, {}, null);
  const shown = async (start, end) => (await f.find(start, end)).map((item) => [item.title, item.startAtUtc]);
  assert.deepEqual(await shown("2026-06-01", "2026-06-10"), [["Standup", "2026-06-01T09:00:00.000Z"], ["Standup late", "2026-06-02T16:00:00.000Z"], ["Standup", "2026-06-05T09:00:00.000Z"]]);
  assert.deepEqual(await shown("2026-06-19", "2026-06-21"), [["Standup moved", "2026-06-20T09:00:00.000Z"]]);
});

test("a new event is in this computer's zone, not UTC", async (t) => {
  const f = await service(t);
  const event = await f.it.createEvent({ calendarId: f.calendar.id, title: "Tea", startAtUtc: "2026-06-01T09:00:00.000Z", endAtUtc: "2026-06-01T09:30:00.000Z" });
  assert.equal(event.startTimezone, RecurrenceEngine.zoneOf({}));
});

test(".ics: a series keeps its zone, its removed and its changed occurrences, in and out", () => {
  const [master, moved] = IcsParserSerializer.parseIcs(["BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:a", "SUMMARY:Class", `DTSTART;TZID=${NY}:20260303T090000`, `DTEND;TZID=${NY}:20260303T100000`,
    "RRULE:FREQ=WEEKLY;COUNT=4", `EXDATE;TZID=${NY}:20260310T090000`, "END:VEVENT", "BEGIN:VEVENT", "UID:a", "SUMMARY:Class late", `RECURRENCE-ID;TZID=${NY}:20260317T090000`,
    `DTSTART;TZID=${NY}:20260317T110000`, `DTEND;TZID=${NY}:20260317T120000`, "END:VEVENT", "END:VCALENDAR"].join("\r\n"));
  assert.equal(moved.startAtUtc, "2026-03-17T15:00:00.000Z");
  const days = ["2026-03-03T14:00:00.000Z", "2026-03-24T13:00:00.000Z"];
  assert.deepEqual(starts(expand({ ...master, id: "m" }, "2026-03-01", "2026-04-30")), days);
  const text = IcsParserSerializer.serializeIcs(master);
  assert.match(text, /DTSTART;TZID=America\/New_York:20260303T090000/u);
  assert.deepEqual(starts(expand({ ...IcsParserSerializer.parseIcs(text)[0], id: "m" }, "2026-03-01", "2026-04-30")), days);
});

test("deleting a series removes its changed days too; from one day on, only the later ones", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "appmage-series-delete-"));
  const service = new UnifiedCalendarService({ io: { emit() {}, on() {} } }, { baseDir: directory });
  t.after(async () => { await service.storage.db.close(); await rm(directory, { recursive: true, force: true }); });
  await service.storage.init();
  const { id: calendarId } = await service.storage.ensureDefaultLocalCalendar();
  const shown = async () => (await service.getOccurrences({ start: "2031-03-01T00:00:00Z", end: "2031-04-01T00:00:00Z" })).map((item) => `${item.startAtUtc.slice(8, 10)} ${item.title}`);
  const day = async (n) => (await service.getOccurrences({ start: `2031-03-${n}T00:00:00Z`, end: `2031-03-${n}T23:00:00Z` }))[0].id;
  const make = async () => {
    await service.createEvent({ calendarId, title: "Class", startAtUtc: "2031-03-10T09:00:00.000Z", endAtUtc: "2031-03-10T10:00:00.000Z", recurrence: { rrule: ["RRULE:FREQ=DAILY;COUNT=5"] } });
    await service.updateEvent(await day("11"), { title: "Early" }, "event");
    await service.updateEvent(await day("13"), { title: "Late" }, "event");
  };
  await make();
  assert.deepEqual(await shown(), ["10 Class", "11 Early", "12 Class", "13 Late", "14 Class"]);
  await service.deleteEvent(await day("12"), "following");
  assert.deepEqual(await shown(), ["10 Class", "11 Early"]);
  await service.deleteEvent(await day("10"), "series");
  assert.deepEqual(await shown(), []);
  await make();
  await service.updateEvent(await day("12"), { title: "New" }, "following");
  assert.deepEqual(await shown(), ["10 Class", "11 Early", "12 New", "13 Late", "14 New"]);
  await service.deleteEvent(await day("12"), "series");
  assert.deepEqual(await shown(), ["10 Class", "11 Early"]);
  // A changed day can get a repeat of its own.
  await service.updateEvent(await day("11"), { recurrence: { rrule: ["RRULE:FREQ=DAILY;COUNT=2"] } });
  assert.deepEqual(await shown(), ["10 Class", "11 Early", "12 Early"]);
});
