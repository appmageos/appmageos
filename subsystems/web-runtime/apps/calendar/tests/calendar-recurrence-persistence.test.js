import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import UnifiedCalendarService from "../../system-ui-server/src/server/services/UnifiedCalendarService.js";
import { CalendarStorage } from "../../system-ui-server/src/server/calendar/CalendarStorage.js";

const weekly = { rrule: ["RRULE:FREQ=WEEKLY;INTERVAL=1;COUNT=3"] };
const range = { start: "2031-03-01T00:00:00.000Z", end: "2031-04-01T00:00:00.000Z" };

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "appmage-recurrence-flags-"));
  const service = new UnifiedCalendarService({ io: { emit() {}, on() {} } }, { baseDir: directory });
  let reopened;
  t.after(async () => { await reopened?.db.close(); await service.storage.db.close(); await rm(directory, { recursive: true, force: true }); });
  await service.storage.init();
  const calendar = await service.storage.ensureDefaultLocalCalendar();
  return { service, calendar,
    create: extra => service.createEvent({ calendarId: calendar.id, title: "Owned repeat fixture", startAtUtc: "2031-03-14T09:00:00.000Z", endAtUtc: "2031-03-14T10:00:00.000Z", reminders: [], notifyAttendees: "none", ...extra }),
    occurrences: () => service.getOccurrences({ ...range, calendarIds: [calendar.id] }),
    async reopen() { await service.storage.db.close(); reopened = new CalendarStorage({ baseDir: directory }); await reopened.init(); return reopened; }
  };
}

test("normal create-event recurrence needs no caller-supplied internal master flag", async t => {
  const f = await fixture(t);
  const created = await f.create({ recurrence: weekly });
  assert.equal(created.isRecurringMaster, true);
  const occurrences = await f.occurrences();
  assert.equal(occurrences.length, 3, "the actual service expands three occurrences, not one raw record");
  assert.ok(occurrences.every(item => item.masterEventId === created.id && item.isOccurrence));
  assert.deepEqual(occurrences.map(item => item.startAtUtc), ["2031-03-14T09:00:00.000Z", "2031-03-21T09:00:00.000Z", "2031-03-28T09:00:00.000Z"]);
});

test("Repeat edits update the index flag in both directions and survive real SQLite reopen", async t => {
  const f = await fixture(t);
  const created = await f.create({});
  assert.equal(created.isRecurringMaster, false);
  const patch = { recurrence: weekly };
  await f.service.updateEvent(created.id, patch);
  assert.deepEqual(patch, { recurrence: weekly }, "storage must not mutate the caller's patch");
  assert.equal((await f.service.storage.getEvent(created.id)).isRecurringMaster, true);
  assert.equal((await f.occurrences()).length, 3);
  await f.service.updateEvent(created.id, { title: "Still repeats" }, "series");
  assert.equal((await f.occurrences()).length, 3, "unrelated edits retain recurrence");
  await f.service.updateEvent(created.id, { recurrence: null }, "series");
  const occurrences = await f.occurrences();
  assert.equal(occurrences.length, 1);
  assert.equal(occurrences[0].id, created.id);
  assert.equal(occurrences[0].isRecurringMaster, false);
  const storage = await f.reopen();
  const stored = await storage.getEvent(created.id);
  assert.equal(stored.isRecurringMaster, false);
  assert.equal(stored.recurrence, null);
});

test("imported explicit flags and recurrence exceptions retain their existing meaning", async t => {
  const f = await fixture(t);
  const exception = await f.create({ recurrence: weekly, isRecurrenceException: true, recurringParentProviderId: "owned-parent" });
  assert.equal(exception.isRecurringMaster, false, "a recurrence exception is not promoted to a master");
  await f.service.storage.updateEvent(exception.id, { recurrence: weekly });
  assert.equal((await f.service.storage.getEvent(exception.id)).isRecurringMaster, false);
  const imported = await f.create({ recurrence: weekly, isRecurringMaster: false });
  assert.equal(imported.isRecurringMaster, false, "explicit provider flags are not inferred over");
  await f.service.storage.updateEvent(imported.id, { recurrence: weekly, isRecurringMaster: false });
  assert.equal((await f.service.storage.getEvent(imported.id)).isRecurringMaster, false);
  const empty = await f.create({ recurrence: { rrule: [] } });
  assert.equal(empty.isRecurringMaster, false);
});
