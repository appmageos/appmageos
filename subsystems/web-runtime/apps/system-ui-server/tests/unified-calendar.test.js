import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { CalendarSqliteDatabase } from "../src/server/calendar/CalendarSqliteDatabase.js";
import { CalendarStorage } from "../src/server/calendar/CalendarStorage.js";
import { RecurrenceEngine } from "../src/server/calendar/RecurrenceEngine.js";
import { ReminderEngine } from "../src/server/calendar/ReminderEngine.js";
import { IcsParserSerializer } from "../src/server/calendar/IcsParserSerializer.js";
import UnifiedCalendarService from "../src/server/services/UnifiedCalendarService.js";
import GoogleProvider from "../src/server/accounts/providers/GoogleProvider.js";

test("CalendarSqliteDatabase and CalendarStorage CRUD and FTS5 search", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-cal-test-"));
  const storage = new CalendarStorage({ baseDir: tmpDir });
  await storage.init();

  assert.ok(fs.existsSync(path.join(tmpDir, "calendar.db")), "SQLite calendar.db created");

  // 1. Default local calendar
  const defaultCal = await storage.ensureDefaultLocalCalendar();
  assert.ok(defaultCal, "Default local calendar exists");
  assert.equal(defaultCal.isPrimary, true);
  assert.equal(defaultCal.providerType, "local");

  // 2. Create custom calendar
  const workCal = await storage.createCalendar({
    name: "Work Schedule",
    color: "#10b981",
    timezone: "America/New_York",
    accountId: "acc_google_123",
    providerType: "google",
    providerCalendarId: "work@google.com"
  });
  assert.equal(workCal.name, "Work Schedule");
  assert.equal(workCal.color, "#10b981");

  // 3. Create Event
  const now = new Date();
  const startAtUtc = new Date(now.getTime() + 3600000).toISOString();
  const endAtUtc = new Date(now.getTime() + 7200000).toISOString();

  const event1 = await storage.createEvent({
    calendarId: workCal.id,
    title: "Quarterly Strategy Review",
    description: "Reviewing company milestones and budget allocations for 2026",
    location: "Conference Room B / Google Meet",
    startAtUtc,
    endAtUtc,
    allDay: false,
    attendees: [
      { email: "alice@company.com", displayName: "Alice CEO", role: "required", responseStatus: "accepted" },
      { email: "bob@company.com", displayName: "Bob CTO", role: "optional", responseStatus: "tentative" }
    ],
    reminders: [
      { method: "os_notification", minutesBefore: 15 }
    ],
    conference: {
      type: "google_meet",
      joinUrl: "https://meet.google.com/abc-defg-hij"
    }
  });

  assert.ok(event1.id);
  assert.equal(event1.title, "Quarterly Strategy Review");
  assert.equal(event1.attendees.length, 2);
  assert.equal(event1.reminders.length, 1);
  assert.equal(event1.conference?.joinUrl, "https://meet.google.com/abc-defg-hij");

  // 4. FTS5 Search
  const searchResults = await storage.searchEvents("Strategy");
  assert.equal(searchResults.length, 1);
  assert.equal(searchResults[0].id, event1.id);

  // 5. Update Event
  const updated = await storage.updateEvent(event1.id, {
    location: "Executive Boardroom",
    userResponse: "accepted"
  });
  assert.equal(updated.location, "Executive Boardroom");
  assert.equal(updated.userResponse, "accepted");

  // Cleanup
  await storage.db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("RecurrenceEngine: RFC 5545 expansion, exceptions, and series splitting", async (t) => {
  const masterEvent = {
    id: "evt_master_weekly",
    title: "Weekly Engineering Standup",
    allDay: false,
    startAtUtc: "2026-08-03T14:00:00.000Z", // Monday
    endAtUtc: "2026-08-03T15:00:00.000Z",
    isRecurringMaster: true,
    recurrence: {
      rrule: ["RRULE:FREQ=WEEKLY;BYDAY=MO;INTERVAL=1"]
    }
  };

  const windowStart = "2026-08-01T00:00:00.000Z";
  const windowEnd = "2026-08-31T23:59:59.000Z";

  // 1. Expand standard occurrences for August 2026 (Mondays: Aug 3, Aug 10, Aug 17, Aug 24, Aug 31)
  const occs = RecurrenceEngine.expandMasterOccurrences(masterEvent, windowStart, windowEnd, []);
  assert.equal(occs.length, 5, "Generated 5 weekly occurrences in August 2026");
  assert.equal(occs[0].occurrenceId, "evt_master_weekly_2026-08-03T14:00:00.000Z");
  assert.equal(occs[1].occurrenceId, "evt_master_weekly_2026-08-10T14:00:00.000Z");

  // 2. Add an exception for Aug 17 (rescheduled to 16:00)
  const exception17 = {
    id: "evt_ex_aug17",
    title: "Weekly Standup (Moved to 4 PM)",
    startAtUtc: "2026-08-17T16:00:00.000Z",
    endAtUtc: "2026-08-17T17:00:00.000Z",
    originalStartAt: "2026-08-17T14:00:00.000Z",
    isRecurrenceException: true
  };

  const occsWithEx = RecurrenceEngine.expandMasterOccurrences(masterEvent, windowStart, windowEnd, [exception17]);
  assert.equal(occsWithEx.length, 5);
  const aug17Occ = occsWithEx.find(o => o.originalStartAt === "2026-08-17T14:00:00.000Z" || o.occurrenceId.includes("2026-08-17"));
  assert.ok(aug17Occ);
  assert.equal(aug17Occ.title, "Weekly Standup (Moved to 4 PM)");
  assert.equal(aug17Occ.isException, true);

  // 3. Series Splitting for "This and Following" (§25)
  const split = RecurrenceEngine.splitSeriesForFollowing(masterEvent, "2026-08-17T14:00:00.000Z", {
    title: "Engineering Standup (New Format)"
  });
  assert.ok(split.shortenedMasterPatch.recurrence.rrule[0].includes("UNTIL="));
  assert.equal(split.newMasterData.title, "Engineering Standup (New Format)");
  assert.equal(split.newMasterData.startAtUtc, "2026-08-17T14:00:00.000Z");
});

test("ReminderEngine: local lookahead and scheduling", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-cal-rem-test-"));
  const storage = new CalendarStorage({ baseDir: tmpDir });
  await storage.init();

  const cal = await storage.ensureDefaultLocalCalendar();
  const now = new Date();
  const eventStart = new Date(now.getTime() + 10 * 60 * 1000).toISOString(); // Starts in 10 minutes

  const evt = await storage.createEvent({
    calendarId: cal.id,
    title: "Product Roadmap Sync",
    startAtUtc: eventStart,
    endAtUtc: new Date(now.getTime() + 40 * 60 * 1000).toISOString(),
    allDay: false,
    reminders: [{ method: "os_notification", minutesBefore: 5 }]
  });

  const reminders = await storage.getPendingReminders(
    new Date(now.getTime() - 60000).toISOString(),
    new Date(now.getTime() + 24 * 3600000).toISOString()
  );

  assert.equal(reminders.length, 1);
  assert.equal(reminders[0].title, "Product Roadmap Sync");
  assert.equal(reminders[0].reminderMinutesBefore, 5);

  await storage.db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("IcsParserSerializer: import and export RFC 5545 iCalendar stream", async (t) => {
  const sampleIcs = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//AppMageOS//Unified Calendar Test//EN",
    "BEGIN:VEVENT",
    "UID:test-event-123@appmage.online",
    "DTSTART:20260826T100000Z",
    "DTEND:20260826T110000Z",
    "SUMMARY:AppMageOS Design Review",
    "DESCRIPTION:Reviewing web-native calendar mockups and responsive views",
    "LOCATION:Virtual Room 4",
    "STATUS:CONFIRMED",
    "ATTENDEE;CN=Alex B;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED:mailto:alex@appmage.online",
    "BEGIN:VALARM",
    "TRIGGER:-PT15M",
    "ACTION:DISPLAY",
    "DESCRIPTION:Reminder",
    "END:VALARM",
    "END:VEVENT",
    "END:VCALENDAR"
  ].join("\r\n");

  // Parse
  const events = IcsParserSerializer.parseIcs(sampleIcs);
  assert.equal(events.length, 1);
  const parsed = events[0];
  assert.equal(parsed.title, "AppMageOS Design Review");
  assert.equal(parsed.startAtUtc, "2026-08-26T10:00:00.000Z");
  assert.equal(parsed.endAtUtc, "2026-08-26T11:00:00.000Z");
  assert.equal(parsed.attendees.length, 1);
  assert.equal(parsed.attendees[0].email, "alex@appmage.online");
  assert.equal(parsed.reminders.length, 1);
  assert.equal(parsed.reminders[0].minutesBefore, 15);

  // Serialize back
  const serialized = IcsParserSerializer.serializeIcs(parsed);
  assert.ok(serialized.includes("BEGIN:VCALENDAR"));
  assert.ok(serialized.includes("SUMMARY:AppMageOS Design Review"));
  assert.ok(serialized.includes("TRIGGER:-PT15M"));
});

test("GoogleProvider Calendar model mapping and conversion", async (t) => {
  const provider = new GoogleProvider();

  const googleRawEvent = {
    id: "g_evt_987",
    etag: '"etag123"',
    sequence: 1,
    summary: "Sprint Planning",
    description: "Sprint goals for next iteration",
    start: { dateTime: "2026-08-27T09:00:00+05:30" },
    end: { dateTime: "2026-08-27T10:00:00+05:30" },
    hangoutLink: "https://meet.google.com/xyz-uvw-rst",
    attendees: [
      { email: "lead@google.com", displayName: "Lead Dev", responseStatus: "accepted", self: true }
    ],
    reminders: {
      useDefault: false,
      overrides: [{ method: "popup", minutes: 10 }]
    }
  };

  const canonical = provider._googleEventToCanonical(googleRawEvent);
  assert.equal(canonical.providerEventId, "g_evt_987");
  assert.equal(canonical.title, "Sprint Planning");
  assert.equal(canonical.userResponse, "accepted");
  assert.equal(canonical.conference?.joinUrl, "https://meet.google.com/xyz-uvw-rst");
  assert.equal(canonical.reminders.length, 1);
  assert.equal(canonical.reminders[0].minutesBefore, 10);

  const backToGoogle = provider._canonicalToGoogleEvent(canonical);
  assert.equal(backToGoogle.summary, "Sprint Planning");
  assert.equal(backToGoogle.attendees[0].email, "lead@google.com");
  assert.equal(backToGoogle.reminders.overrides[0].minutes, 10);
});

test("UnifiedCalendarService: Master occurrences, free/busy, and month markers", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-cal-svc-test-"));
  const fakeAppServer = { broadcast: () => {}, getService: () => null };
  const service = new UnifiedCalendarService(fakeAppServer);
  service.storage = new CalendarStorage({ baseDir: tmpDir });
  await service.initialize();

  const cal = await service.storage.ensureDefaultLocalCalendar();

  // Create timed event
  await service.createEvent({
    calendarId: cal.id,
    title: "Client Pitch",
    startAtUtc: "2026-08-26T10:00:00.000Z",
    endAtUtc: "2026-08-26T11:30:00.000Z",
    availability: "busy"
  });

  // Create all-day event
  await service.createEvent({
    calendarId: cal.id,
    title: "Team Offsite",
    startDate: "2026-08-28",
    endDate: "2026-08-29",
    allDay: true,
    availability: "busy"
  });

  // 1. Get Occurrences
  const occs = await service.getOccurrences({
    start: "2026-08-26T00:00:00.000Z",
    end: "2026-08-31T23:59:59.000Z"
  });
  assert.equal(occs.length, 2);

  // 2. Month Markers
  const markers = await service.getMonthMarkers({ year: 2026, month: 8 });
  assert.ok(markers["2026-08-26"]);
  assert.equal(markers["2026-08-26"].busy, true);
  assert.ok(markers["2026-08-28"]);

  // 3. Free/Busy
  const freeBusy = await service.getFreeBusy({
    start: "2026-08-26T00:00:00.000Z",
    end: "2026-08-26T23:59:59.000Z"
  });
  assert.equal(freeBusy.busy.length, 1);
  assert.equal(freeBusy.busy[0].title, "Client Pitch");

  service.reminderEngine?.stop();
  await service.storage.db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
