// The panel calendar's dots mark the day an event falls on here. They were grouped by the UTC day: a dinner at
// 19:00 in New York got its dot on the next day, and events in the first or last hours of a month were missing.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CalendarStorage } from "../src/server/calendar/CalendarStorage.js";
import UnifiedCalendarService from "../src/server/services/UnifiedCalendarService.js";
import { followSystemTimeZone, resetSystemTimeZone } from "../src/server/helpers/system-time-zone.js";

async function setup(events) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-cal-markers-"));
  const service = new UnifiedCalendarService({ io: { emit() {}, on() {} }, getService: () => null });
  service.storage = new CalendarStorage({ baseDir: dir });
  await service.initialize();
  const calendar = await service.storage.ensureDefaultLocalCalendar();
  for (const event of events) await service.storage.createEvent({ calendarId: calendar.id, syncState: "clean", ...event });
  const done = async () => { service.reminderEngine?.stop(); service._syncTimer && clearInterval(service._syncTimer); await service.storage.db.close(); fs.rmSync(dir, { recursive: true, force: true }); };
  const days = async (month, timeZone) => Object.fromEntries(Object.entries(await service.getMonthMarkers({ year: 2030, month, timeZone })).sort().map(([day, m]) => [day, m.events.map((e) => e.title)]));
  return { service, days, done };
}

test("an event is marked on its local day, west and east of UTC, also at the month's edges", async () => {
  const { days, done } = await setup([
    { title: "Dinner", startAtUtc: "2030-03-05T00:00:00.000Z", endAtUtc: "2030-03-05T02:00:00.000Z" },    // 4 March 19:00 in New York
    { title: "Last night", startAtUtc: "2030-04-01T01:00:00.000Z", endAtUtc: "2030-04-01T02:00:00.000Z" }, // 31 March 21:00 in New York
    { title: "Early", startAtUtc: "2030-02-28T20:00:00.000Z", endAtUtc: "2030-02-28T21:00:00.000Z" },      // 1 March 01:30 in Kolkata
  ]);
  try {
    assert.deepEqual(await days(3, "America/New_York"), { "2030-03-04": ["Dinner"], "2030-03-31": ["Last night"] });
    assert.deepEqual(await days(4, "America/New_York"), {});
    assert.deepEqual(await days(3, "Asia/Kolkata"), { "2030-03-01": ["Early"], "2030-03-05": ["Dinner"] });
    assert.deepEqual(await days(2, "America/New_York"), { "2030-02-28": ["Early"] });
  } finally { await done(); }
});

test("an event over several days marks each of them, one that ends at midnight not the next day, and an all-day event keeps its date", async () => {
  const { days, done } = await setup([
    { title: "Trip", startAtUtc: "2030-03-30T10:00:00.000Z", endAtUtc: "2030-04-02T10:00:00.000Z" },
    { title: "Until midnight", startAtUtc: "2030-03-10T20:00:00.000Z", endAtUtc: "2030-03-11T00:00:00.000Z" },
    { title: "Holiday", allDay: true, startDate: "2030-03-20", endDate: "2030-03-20", startAtUtc: "2030-03-20T00:00:00.000Z", endAtUtc: "2030-03-20T23:59:59.000Z" },
  ]);
  try {
    assert.deepEqual(await days(3, "UTC"), { "2030-03-10": ["Until midnight"], "2030-03-20": ["Holiday"], "2030-03-30": ["Trip"], "2030-03-31": ["Trip"] });
    assert.deepEqual(await days(4, "UTC"), { "2030-04-01": ["Trip"], "2030-04-02": ["Trip"] });
    assert.deepEqual((await days(3, "Pacific/Auckland"))["2030-03-20"], ["Holiday"]);
    assert.deepEqual((await days(3, "America/Los_Angeles"))["2030-03-20"], ["Holiday"]);
  } finally { await done(); }
});

test("without a time zone, or with one that doesn't exist, the computer's own is used", async () => {
  const saved = process.env.TZ;
  const { days, done } = await setup([{ title: "Dinner", startAtUtc: "2030-03-05T00:00:00.000Z", endAtUtc: "2030-03-05T02:00:00.000Z" }]);
  try {
    followSystemTimeZone("America/New_York");
    assert.deepEqual(await days(3), { "2030-03-04": ["Dinner"] });
    assert.deepEqual(await days(3, "Not/AZone"), { "2030-03-04": ["Dinner"] });
  } finally {
    resetSystemTimeZone();
    if (saved === undefined) delete process.env.TZ; else process.env.TZ = saved;
    await done();
  }
});
