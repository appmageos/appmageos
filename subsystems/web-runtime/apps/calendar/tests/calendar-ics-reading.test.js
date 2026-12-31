// Spec: docs/usage.md, "What is read from an .ics file". What other programs write is read as they mean it, and nothing is made up.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import UnifiedCalendarService from "../../system-ui-server/src/server/services/UnifiedCalendarService.js";
import { IcsParserSerializer } from "../../system-ui-server/src/server/calendar/IcsParserSerializer.js";

const TIME = ["DTSTART:20310314T090000Z", "DTEND:20310314T100000Z"];
const file = (...events) => ["BEGIN:VCALENDAR", "VERSION:2.0", ...events.flatMap((lines, i) => ["BEGIN:VEVENT", `UID:u${i}`, ...lines, "END:VEVENT"]), "END:VCALENDAR", ""].join("\r\n");
const read = (...lines) => IcsParserSerializer.parseIcs(file(lines))[0];

test("VALUE=DATE-TIME is a time, not a whole day", () => {
  const event = read("SUMMARY:Dentist", "DTSTART;VALUE=DATE-TIME;TZID=Europe/Berlin:20310314T090000", "DTEND;VALUE=DATE-TIME;TZID=Europe/Berlin:20310314T100000");
  assert.deepEqual([event.allDay, event.startAtUtc, event.endAtUtc, event.startDate], [false, "2031-03-14T08:00:00.000Z", "2031-03-14T09:00:00.000Z", null]);
  assert.equal(read("DTSTART;VALUE=DATE:20310314").allDay, true);
});

test("a colon or a semicolon in a quoted name belongs to the name", () => {
  const event = read(...TIME, 'ORGANIZER;SENT-BY="mailto:office@example.org";CN="Lee: Sales":mailto:lee@example.org', 'ATTENDEE;CN="Ray; Jo";PARTSTAT=ACCEPTED:mailto:ray@example.org', "ATTENDEE;PARTSTAT=TENTATIVE;CN=Kim:MAILTO:kim@example.org");
  assert.deepEqual([event.organizerEmail, event.organizerName], ["lee@example.org", "Lee: Sales"]);
  assert.deepEqual(event.attendees.map((guest) => [guest.email, guest.displayName, guest.responseStatus]), [["ray@example.org", "Ray; Jo", "accepted"], ["kim@example.org", "Kim", "tentative"]]);
});

test("a text comes back from our own file as it was, with its backslashes and lines", () => {
  const text = "C:\\new\\notes, one; two\nsecond line";
  const [event] = IcsParserSerializer.parseIcs(IcsParserSerializer.serializeIcs({ id: "a", title: text, description: text, location: text, startAtUtc: "2031-03-14T09:00:00.000Z", endAtUtc: "2031-03-14T10:00:00.000Z" }));
  assert.deepEqual([event.title, event.description, event.location], [text, text, text]);
  assert.equal(read(...TIME, "DESCRIPTION:one\\Ntwo").description, "one\ntwo");
});

test("a reminder is read at the time it says; one that can't be kept is left out, none is made up", () => {
  const minutes = (trigger, times = TIME) => read(...times, "BEGIN:VALARM", "ACTION:DISPLAY", trigger, "END:VALARM").reminders.map((item) => item.minutesBefore);
  assert.deepEqual(minutes("TRIGGER:-PT15M"), [15]);
  assert.deepEqual(minutes("TRIGGER:PT0S"), [0]);
  assert.deepEqual(minutes("TRIGGER:-P1W"), [10080]);
  assert.deepEqual(minutes("TRIGGER:-P1DT2H"), [1560]);
  assert.deepEqual(minutes("TRIGGER;RELATED=END:-PT90M"), [30]);
  assert.deepEqual(minutes("TRIGGER;VALUE=DATE-TIME:20310314T083000Z"), [30]);
  assert.deepEqual(minutes("TRIGGER:PT30M"), [], "after the start");
  assert.deepEqual(minutes("TRIGGER:soon"), []);
  assert.deepEqual(read("BEGIN:VALARM", "TRIGGER:-PT5M", "END:VALARM", ...TIME).reminders.map((item) => item.minutesBefore), [5], "an alarm written before the time");
});

test("a meeting's link is the event's meeting again; another address stays a link", () => {
  const meeting = { type: "link", joinUrl: "https://meet.example.org/room" };
  const [back] = IcsParserSerializer.parseIcs(IcsParserSerializer.serializeIcs({ id: "a", title: "Call", startAtUtc: "2031-03-14T09:00:00.000Z", endAtUtc: "2031-03-14T10:00:00.000Z", conference: meeting }));
  assert.deepEqual(back.conference, meeting);
  assert.equal(read(...TIME, "URL:https://us02web.zoom.us/j/1").conference.joinUrl, "https://us02web.zoom.us/j/1");
  const page = read(...TIME, "URL:https://example.org/?next=zoom.us");
  assert.deepEqual([page.conference ?? null, page.links.map((link) => link.url)], [null, ["https://example.org/?next=zoom.us"]]);
  assert.equal(read(...TIME, "CONFERENCE;VALUE=URI:javascript:alert(1)").conference ?? null, null);
});

test("an event that says no day is left out and counted, not put at the present time", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "appmage-ics-"));
  const service = new UnifiedCalendarService({ io: { emit() {}, on() {} }, getService: async () => null }, { baseDir: directory });
  await service.storage.init();
  t.after(async () => { await service.storage.db.close(); await rm(directory, { recursive: true, force: true }); });
  const own = await service.storage.ensureDefaultLocalCalendar();
  const done = await service.importIcs(file(["SUMMARY:Without a day"], ["SUMMARY:Dentist", ...TIME]), own.id);
  assert.deepEqual([done.count, done.withoutTime, done.events.map((event) => event.title)], [1, 1, ["Dentist"]]);
  const none = await service.importIcs(file(["SUMMARY:Without a day"]), own.id);
  assert.deepEqual([none.count, none.withoutTime], [0, 1]);
  assert.equal((await service.storage.getEventsInRange()).length, 1);
});

test("a broken line never stops the rest of the file: an event without a readable day is left out and counted", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "appmage-ics-"));
  const service = new UnifiedCalendarService({ io: { emit() {}, on() {} }, getService: async () => null }, { baseDir: directory });
  await service.storage.init();
  t.after(async () => { await service.storage.db.close(); await rm(directory, { recursive: true, force: true }); });
  const own = await service.storage.ensureDefaultLocalCalendar(), good = ["SUMMARY:Dentist", ...TIME];
  for (const start of ["DTSTART:", "DTSTART:soon", "DTSTART:20311340T990000Z", "DTSTART;VALUE=DATE:", "DTSTART;VALUE=DATE:20310230", "DTSTART;TZID=Nowhere/At:x"]) {
    const done = await service.importIcs(file(["SUMMARY:Broken", start, "DTEND:20310314T100000Z", "RRULE:FREQ=DAILY", "EXDATE:20310315T090000Z"], good), own.id);
    assert.deepEqual([start, done.count, done.withoutTime, done.events.map((event) => event.title)], [start, 1, 1, ["Dentist"]]);
  }
  for (const line of ["DTEND:", "DTEND;VALUE=DATE:x", "DURATION:x", "RRULE:", "RRULE:FREQ=SOMETIMES", "EXDATE:", "EXDATE:x", "RDATE:x", "RECURRENCE-ID:x", "ATTENDEE:", "ORGANIZER:", "URL:", "STATUS:", "CONFERENCE:x"]) {
    const done = await service.importIcs(file(["SUMMARY:Plan", TIME[0], ...(/^(EX|R)DATE/u.test(line) ? ["RRULE:FREQ=DAILY;COUNT=3"] : []), line], good), own.id);
    assert.deepEqual([line, done.count, done.withoutTime], [line, 2, 0]);
  }
});
