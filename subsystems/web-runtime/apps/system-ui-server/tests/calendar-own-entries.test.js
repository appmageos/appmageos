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
  const service = new UnifiedCalendarService({ io: { emit() {}, on() {} }, getService: () => null });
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

test("words of the account that come in before a change is sent count as in a sync, also when the person keeps that version", () => withService(async (service) => {
  const calendar = await service.storage.createCalendar({ name: "Mine", accountId: "a", providerType: "google", providerCalendarId: "me" });
  const guest = { creatorEmail: "ravi@example.org", organizerEmail: "ravi@example.org", othersWrite: false };
  const met = async (id, here, there) => {
    const base = { calendarId: calendar.id, providerEventId: id, providerEtag: "1", title: id, description: "old", ...when };
    const event = await service.storage.createEvent({ ...base, own: true });
    await service.storage.updateEvent(event.id, { ...here, syncState: "pending_update" });
    await service.storage.enqueueMutation({ eventId: event.id, calendarId: calendar.id, operation: "update", payload: here, baseSnapshot: event });
    const mut = { ...(await service.storage.getPendingMutations()).find((item) => item.eventId === event.id) };
    const sent = await service._lookFirst(mut, calendar, { fetchCalendarEvent: async () => ({ ...base, providerEtag: "2", ...guest, ...there }) }, {}, null, { email: "me@example.org" });
    return { id: event.id, sent };
  };
  const joined = await met("joined", { title: "mine" }, { description: "theirs" });
  assert.equal(joined.sent, true);
  assert.deepEqual((({ description, own }) => [description, own])(await service.storage.getEvent(joined.id)), ["theirs", false]);
  const asked = await met("asked", { title: "mine" }, { title: "theirs" });
  assert.equal(asked.sent, false);
  await service.resolveConflict((await service.storage.getConflicts()).find((item) => item.eventId === asked.id).id, "remote");
  assert.deepEqual((({ title, own }) => [title, own])(await service.storage.getEvent(asked.id)), ["theirs", false]);
}));

test("an answer to a conflict in words written after outside text is not the person's own", () => withService(async (service) => {
  const online = await service.storage.createCalendar({ name: "Mine", accountId: "a", providerType: "google", providerCalendarId: "me" });
  service._processMutationQueue = async () => {};
  for (const remote of [{ deleted: true }, { title: "theirs" }]) {
    const event = await service.storage.createEvent({ calendarId: online.id, providerEventId: `e-${remote.title}`, title: "Lunch", own: true, ...when });
    service.storage.getConflicts = async () => [{ id: "c", eventId: event.id, calendarId: online.id, status: "unresolved", local: { ...event }, remote: { ...event, ...remote } }];
    await elevationNeeds.run({ missing: null, threadId: "t", outsideText: true }, () => service.resolveConflict("c", "manual", { title: `answer to ${remote.title}`, own: true }));
    assert.equal((await service.getOccurrences(DAY)).find((item) => item.title === `answer to ${remote.title}`)?.own, false);
  }
}));

test("one day of an online series that the Assistant changed after outside text is not the person's own", () => withService(async (service) => {
  service._processMutationQueue = async () => {};
  const calendar = await service.storage.createCalendar({ name: "Mine", accountId: "a", providerType: "google", providerCalendarId: "me" });
  const series = await service.storage.createEvent({ calendarId: calendar.id, providerEventId: "s", title: "Run", own: true, ...when, recurrence: { rrule: ["RRULE:FREQ=DAILY;COUNT=5"] } });
  const after = (run) => elevationNeeds.run({ missing: null, threadId: "t", outsideText: true }, run), day = (date) => `${series.id}_2030-03-0${date}T09:00:00.000Z`;
  assert.equal((await service.updateEvent(day(3), { title: "Mine" }, "event")).own, true);
  assert.equal((await after(() => service.updateEvent(day(4), { title: "Told to" }, "event"))).own, false);
  await service.updateEvent(day(3), { location: "Park" }, "following");
  const found = Object.fromEntries((await service.getOccurrences({ start: DAY.start, end: "2030-03-08T00:00:00.000Z" })).map((event) => [event.startAtUtc.slice(8, 10) + event.title, event.own]));
  assert.equal(found["04Told to"], false, JSON.stringify(found));
}));
