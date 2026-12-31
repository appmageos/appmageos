import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import UnifiedCalendarService from "../../system-ui-server/src/server/services/UnifiedCalendarService.js";
import { CalendarStorage } from "../../system-ui-server/src/server/calendar/CalendarStorage.js";

test("local participation persists, changes free/busy, emits exact event identity and never queues delivery", async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "appmage-local-rsvp-"));
  const notifications = [];
  const service = new UnifiedCalendarService({ io: { emit: (event, payload) => notifications.push({ event, payload }), on() {} } }, { baseDir: directory });
  let reopened;
  t.after(async () => {
    await reopened?.db.close();
    await service.storage.db.close();
    await rm(directory, { recursive: true, force: true });
  });
  // No background timers/account synchronization needed for the real local
  // operation. Actual async SQLite storage and service methods are unchanged.
  await service.storage.init();
  const calendar = await service.storage.ensureDefaultLocalCalendar();
  assert.equal(calendar.providerType, "local");
  const event = await service.createEvent({ calendarId: calendar.id, title: "Owned local RSVP fixture",
    startAtUtc: "2031-03-14T09:00:00.000Z", endAtUtc: "2031-03-14T09:30:00.000Z", availability: "busy", reminders: [],
    attendees: [{ email: "guest@fixture.invalid", responseStatus: "needs_action" }], notifyAttendees: "none" });
  const range = { start: "2031-03-14T00:00:00.000Z", end: "2031-03-15T00:00:00.000Z", calendarIds: [calendar.id] };
  for (const response of ["accepted", "tentative", "declined"]) {
    notifications.length = 0;
    const receipt = await service.respondToEvent(event.id, response);
    const stored = await service.storage.getEvent(event.id);
    assert.equal(receipt.id, event.id);
    assert.equal(stored.userResponse, response);
    assert.equal(stored.calendarId, calendar.id);
    assert.equal((await service.getFreeBusy(range)).busy.length, response === "declined" ? 0 : 1);
    assert.deepEqual(await service.storage.getPendingMutations(), [], "local-only path must not enqueue a provider operation");
    assert.deepEqual(notifications, [{ event: "calendar-events-changed", payload: { calendarIds: [calendar.id], eventIds: [event.id] } }]);
  }
  const ics = await service.exportIcs({ eventId: event.id });
  assert.ok(ics.includes("SUMMARY:Owned local RSVP fixture"));
  assert.ok(ics.includes("guest@fixture.invalid"));
  assert.ok(ics.includes("PARTSTAT=NEEDS-ACTION"), "a local user's participation does not alter an unrelated non-self guest");
  await assert.rejects(service.respondToEvent("missing-owned-event", "accepted"), /Event not found/u);
  assert.equal((await service.storage.getEvent(event.id)).userResponse, "declined", "missing target refusal leaves the owned event unchanged");
  await service.storage.db.close();
  reopened = new CalendarStorage({ baseDir: directory });
  await reopened.init();
  assert.equal((await reopened.getEvent(event.id)).userResponse, "declined", "stored participation survives an actual database reopen");
  assert.deepEqual(await reopened.getPendingMutations(), []);
});
