// Each calendar entry keeps whether the person wrote it (`own`), so that the Assistant can tell an invitation from
// their own notes (ai/permissions/PrivateReads.js). What can't be told is not theirs.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import GoogleProvider from "../src/server/accounts/providers/GoogleProvider.js";
import { CalendarStorage } from "../src/server/calendar/CalendarStorage.js";
import { elevationNeeds } from "../src/server/helpers/elevation-needs.js";
import UnifiedCalendarService from "../src/server/services/UnifiedCalendarService.js";

const when = { startAtUtc: "2030-03-02T09:00:00.000Z", endAtUtc: "2030-03-02T10:00:00.000Z" };
const DAY = { start: "2030-03-02T00:00:00.000Z", end: "2030-03-02T23:59:59.000Z" };
const quiet = { info() {}, warn() {}, error() {}, debug() {} };

async function withService(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-cal-own-"));
  const service = new UnifiedCalendarService({ broadcast() {}, getService: () => null });
  service.log = quiet;
  service.storage = new CalendarStorage({ baseDir: dir });
  await service.initialize();
  try { await run(service, dir); } finally {
    service.reminderEngine?.stop();
    if (service._syncTimer) clearInterval(service._syncTimer);
    await service.storage.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("an entry made here is the person's; an imported one is not, and no input can say otherwise", () => withService(async (service) => {
  const mine = await service.createEvent({ title: "Lunch", ...when });
  assert.equal(mine.own, true);
  assert.equal((await service.updateEvent(mine.id, { title: "Late lunch" })).own, true);
  const { events: [imported] } = await service.importIcs("BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nSUMMARY:Party\r\nDTSTART:20300302T110000Z\r\nDTEND:20300302T120000Z\r\nEND:VEVENT\r\nEND:VCALENDAR");
  assert.equal(imported.own, false);
  assert.equal((await service.createEvent({ title: "x", ...when, own: false })).own, true, "set by the service, not by the input");
  const found = Object.fromEntries((await service.getOccurrences(DAY)).map((event) => [event.title, event.own]));
  assert.deepEqual(found, { "Late lunch": true, Party: false, x: true });
  assert.ok((await service.getFreeBusy(DAY)).busy.every((slot) => slot.own === found[slot.title]));
}));

test("a series keeps it for every day of it, also for a day changed alone", () => withService(async (service) => {
  const series = await service.createEvent({ title: "Run", ...when, recurrence: { rrule: ["FREQ=DAILY;COUNT=3"] } });
  const [first] = await service.getOccurrences(DAY);
  assert.equal(first.own, true);
  assert.equal((await service.updateEvent(`${series.id}_2030-03-03T09:00:00.000Z`, { title: "Long run" }, "event")).own, true);
}));

test("what the Assistant writes after outside text is not the person's own", () => withService(async (service) => {
  const after = (outsideText, run) => elevationNeeds.run({ missing: null, threadId: "t", outsideText }, run);
  assert.equal((await after(false, () => service.createEvent({ title: "a", ...when }))).own, true);
  assert.equal((await after(true, () => service.createEvent({ title: "b", ...when }))).own, false);
  const mine = await service.createEvent({ title: "c", ...when });
  assert.equal((await after(true, () => service.updateEvent(mine.id, { endAtUtc: "2030-03-02T11:00:00.000Z" }))).own, true, "a new time holds no words");
  assert.equal((await after(true, () => service.updateEvent(mine.id, { description: "d" }))).own, false);
}));

test("a synchronized entry is the person's when their account made it, alone", () => withService(async (service) => {
  const google = new GoogleProvider();
  const me = { email: "me@example.org", self: true };
  const guest = { email: "ravi@example.org" };
  const remote = (id, extra) => google._googleEventToCanonical({ id, summary: id, start: { dateTime: when.startAtUtc }, end: { dateTime: when.endAtUtc }, creator: me, organizer: me, ...extra });
  const rows = { mine: [{}, true], "on my second calendar": [{ creator: { email: "Me@example.org" } }, true], invitation: [{ creator: guest, organizer: guest, attendees: [me, guest] }, false], "with guests": [{ attendees: [me, guest] }, false],
    "guests may change it": [{ guestsCanModify: true }, false], "from a mail": [{ eventType: "fromGmail" }, false], "written by somebody with access": [{ creator: guest }, false], "nobody named": [{ creator: undefined, organizer: undefined }, false] };
  const calendar = await service.storage.createCalendar({ name: "Mine", accountId: "a", providerType: "google", providerCalendarId: "me" });
  const sync = (events) => service._syncCalendarEvents({ id: "a", email: "me@example.org" }, { fetchCalendarEvents: async () => ({ events, nextSyncToken: "n" }) }, calendar, {}, null);
  await sync(Object.entries(rows).map(([id, [extra]]) => remote(id, extra)));
  for (const [id, [, own]] of Object.entries(rows)) assert.equal((await service.storage.getEventByProviderId(calendar.id, id)).own, own, id);
  await sync([remote("invitation", {})]);
  assert.equal((await service.storage.getEventByProviderId(calendar.id, "invitation")).own, false, "once somebody else's, it stays so");
}));

test("entries from before the mark are kept, with nothing said about who wrote them", () => withService(async (service, dir) => {
  const old = await service.createEvent({ title: "Old", ...when });
  await service.storage.db.exec("ALTER TABLE events DROP COLUMN own");
  await service.storage.db.close();
  service.storage = new CalendarStorage({ baseDir: dir });
  await service.storage.init();
  const kept = await service.storage.getEvent(old.id);
  assert.equal(kept.title, "Old");
  assert.equal(kept.own, null);
}));
