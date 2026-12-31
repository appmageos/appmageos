// A calendar the person hid stays out of every query (the Assistant's "calendar today", the panel's
// markers, free/busy, search) and nothing is written or uploaded to it. Only the old check
// `cal.isVisible` existed: a calendar hidden in its account (isHidden) was still read, explicit
// calendar ids were trusted for the list, search and contact lookups ignored visibility, and
// writes and uploads went to a hidden calendar (2026-12-10: a showcase take could not leave the
// owner's Google-synced events out).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CalendarStorage } from "../src/server/calendar/CalendarStorage.js";
import UnifiedCalendarService from "../src/server/services/UnifiedCalendarService.js";

const DAY = { start: "2030-03-02T00:00:00.000Z", end: "2030-03-02T23:59:59.000Z" };
const at = (h) => `2030-03-02T${String(h).padStart(2, "0")}:00:00.000Z`;

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-cal-hidden-"));
  const service = new UnifiedCalendarService({ io: { emit() {}, on() {} }, getService: () => null });
  service.storage = new CalendarStorage({ baseDir: dir });
  await service.initialize();
  const local = await service.storage.ensureDefaultLocalCalendar();
  const google = await service.storage.createCalendar({ name: "Owner's Google", accountId: "acc1", providerType: "google", providerCalendarId: "owner@gmail.com" });
  const holidays = await service.storage.createCalendar({ name: "Holidays", accountId: "acc1", providerType: "google", providerCalendarId: "holidays" });
  const own = await service.createEvent({ calendarId: local.id, title: "Lunch with Priya", startAtUtc: at(12), endAtUtc: at(13) });
  const real = await service.storage.createEvent({ calendarId: google.id, title: "Dentist (real)", startAtUtc: at(9), endAtUtc: at(10), syncState: "clean" });
  const feast = await service.storage.createEvent({ calendarId: holidays.id, title: "Feast day", startAtUtc: at(15), endAtUtc: at(16), syncState: "clean" });
  const done = async () => { service.reminderEngine?.stop(); service._syncTimer && clearInterval(service._syncTimer); await service.storage.db.close(); fs.rmSync(dir, { recursive: true, force: true }); };
  return { service, local, google, holidays, own, real, feast, done };
}
const titles = (list) => list.map((e) => e.title).sort();

test("hidden calendars are left out of every query; includeHidden brings them back", async () => {
  const { service, google, holidays, done } = await setup();
  try {
    assert.deepEqual(titles(await service.getOccurrences(DAY)), ["Dentist (real)", "Feast day", "Lunch with Priya"]);
    await service.updateCalendar(google.id, { isVisible: false }); // switched off in Calendar
    await service.updateCalendar(holidays.id, { isHidden: true }); // hidden in its account
    assert.deepEqual(titles(await service.getOccurrences(DAY)), ["Lunch with Priya"]);
    assert.deepEqual(titles(await service.getOccurrences({ ...DAY, calendarIds: [google.id, holidays.id] })), [], "naming a hidden calendar does not bring it back");
    assert.deepEqual(titles(await service.getOccurrences({ ...DAY, includeHidden: true })), ["Dentist (real)", "Feast day", "Lunch with Priya"]);
    assert.deepEqual(titles(await service.getOccurrences({ ...DAY, calendarIds: [google.id], includeHidden: true })), ["Dentist (real)"]);
    assert.deepEqual(titles(await service.getUpcoming({ from: DAY.start, limit: 10 })), ["Lunch with Priya"]);
    assert.deepEqual((await service.getFreeBusy(DAY)).busy.map((b) => b.title), ["Lunch with Priya"]);
    const markers = await service.getMonthMarkers({ year: 2030, month: 3 });
    assert.deepEqual(markers["2030-03-02"].events.map((e) => e.title), ["Lunch with Priya"]);
    assert.deepEqual(titles(await service.searchEvents("dentist")), [], "search leaves hidden calendars out");
    assert.deepEqual(titles(await service.searchEvents("dentist", 50, { includeHidden: true })), ["Dentist (real)"]);
  } finally { await done(); }
});

test("nothing is written or uploaded to a hidden calendar", async () => {
  const { service, google, real, done } = await setup();
  try {
    const moved = await service.updateEvent(real.id, { title: "Dentist, moved" });
    assert.equal((await service.storage.getPendingMutations(15)).length, 1, "a change queued while shown");
    let uploads = 0;
    service.appServer.getService = async () => ({ getAccount: () => ({ providerId: "google" }), getCredentials: async () => ({}), storeCredentials: async () => {} });
    await service.updateCalendar(google.id, { isVisible: false });
    const hidden = { code: "CALENDAR_HIDDEN" };
    await assert.rejects(service.createEvent({ calendarId: google.id, title: "Into hidden", startAtUtc: at(18), endAtUtc: at(19) }), hidden);
    await assert.rejects(service.updateEvent(moved.id, { title: "again" }), hidden);
    await assert.rejects(service.deleteEvent(moved.id), hidden);
    await assert.rejects(service.respondToEvent(moved.id, "accepted"), hidden);
    await assert.rejects(service.importIcs("BEGIN:VCALENDAR\nBEGIN:VEVENT\nUID:x1\nSUMMARY:Imported\nDTSTART:20300302T180000Z\nDTEND:20300302T190000Z\nEND:VEVENT\nEND:VCALENDAR", google.id), hidden);
    const local = await service.storage.ensureDefaultLocalCalendar();
    await assert.rejects(service.updateEvent((await service.createEvent({ calendarId: local.id, title: "Mine", startAtUtc: at(18), endAtUtc: at(19) })).id, { calendarId: google.id }), hidden, "not moved into a hidden calendar either");
    const { accountProviderRegistry } = await import("../src/server/accounts/AccountProviderRegistry.js");
    const original = accountProviderRegistry.getProvider;
    accountProviderRegistry.getProvider = () => ({ updateCalendarEvent: async () => { uploads += 1; return { providerEtag: "e2" }; } });
    try { await service._processMutationQueue(); } finally { accountProviderRegistry.getProvider = original; }
    assert.equal(uploads, 0, "the queued change is not uploaded while the calendar is hidden");
    assert.equal((await service.storage.getPendingMutations(15)).length, 1, "it waits, it is not dropped");
  } finally { await done(); }
});
