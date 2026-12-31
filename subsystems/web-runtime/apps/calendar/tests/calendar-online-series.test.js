// Spec: docs/usage.md, "Repeating events: edit, move and delete scopes", the part about online calendars. Real service, SQLite and
// Google provider; the account is a fake in memory.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import UnifiedCalendarService from "../../system-ui-server/src/server/services/UnifiedCalendarService.js";
import GoogleProvider from "../../system-ui-server/src/server/accounts/providers/GoogleProvider.js";
import { accountProviderRegistry } from "../../system-ui-server/src/server/accounts/AccountProviderRegistry.js";
import { FakeGoogleCalendar, refusal } from "./helpers/fake-google-calendar.js";

const day = (date, hour = "09") => `2031-03-${date}T${hour}:00:00.000Z`;
const [first, second, third, fourth] = ["07", "14", "21", "28"].map((date) => day(date));
const guests = [{ email: "me@example.test", isSelf: true, isOrganizer: true, responseStatus: "accepted" }, { email: "guest@example.test", responseStatus: "accepted" }];

async function fixture(t, { online = true, allDay = false } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "appmage-online-series-"));
  const account = new FakeGoogleCalendar(), provider = account.attach(new GoogleProvider());
  accountProviderRegistry.getProvider = () => provider;
  const accounts = { getAccount: () => ({ id: "a", providerId: "google" }), listAccounts: () => [], getCredentials: async () => ({ accessToken: "made-up" }), storeCredentials: async () => {} };
  const service = new UnifiedCalendarService({ io: { emit() {}, on() {} }, getService: async (name) => (name === "UserAccountService" ? accounts : null) }, { baseDir: directory });
  await service.storage.init();
  const calendar = await service.storage.createCalendar({ name: "Work", providerType: "google", accountId: "a", providerCalendarId: "work@example.test" });
  t.after(async () => { delete accountProviderRegistry.getProvider; await service.storage.db.close(); await rm(directory, { recursive: true, force: true }); });
  const settle = async () => { while (service._queueRun) await service._queueRun; };
  if (!online) account.answer = () => new TypeError("fetch failed");
  const series = await service.createEvent({ calendarId: calendar.id, title: "Standup", recurrence: { rrule: ["RRULE:FREQ=WEEKLY;COUNT=4"] }, attendees: guests, notifyAttendees: "none",
    ...(allDay ? { allDay: true, startDate: "2031-03-07", endDate: "2031-03-07" } : { startAtUtc: first, endAtUtc: day("07", "10"), startTimezone: "UTC", endTimezone: "UTC" }) });
  await settle();
  const here = async () => (await service.getOccurrences({ start: "2031-03-01T00:00:00.000Z", end: "2031-06-01T00:00:00.000Z" })).map((item) => [item.title, item.startAtUtc || item.startDate]);
  return { service, account, provider, calendar, series, settle, here,
    id: (key) => `${series.id}_${key}`,
    upload: async () => { account.answer = null; await service._processMutationQueue(); await settle(); },
    read: async () => service._syncCalendarEvents({ id: "a" }, provider, await service.storage.getCalendar(calendar.id), { accessToken: "made-up" }, null),
    /** Here, at the account, and here again after reading the account: all the same. */
    async same(expected) {
      await settle();
      assert.deepEqual(await here(), expected, "here");
      assert.deepEqual(account.shown(), expected, "at the account");
      await this.read();
      assert.deepEqual(await here(), expected, "here after a sync");
      assert.equal((await service.storage.db.all("SELECT id FROM calendar_mutations")).length, 0);
    } };
}

test("one day changed, then moved, stays a day of its series here and at the account, and mails nobody", async (t) => {
  const f = await fixture(t);
  const changed = await f.service.updateEvent(f.id(second), { title: "Retro" }, "event", "none");
  await f.same([["Standup", first], ["Retro", second], ["Standup", third], ["Standup", fourth]]);
  await f.service.updateEvent(changed.id, { startAtUtc: day("15", "11"), endAtUtc: day("15", "12") }, "event", "none");
  await f.same([["Standup", first], ["Retro", day("15", "11")], ["Standup", third], ["Standup", fourth]]);
  assert.equal(f.account.events.size, 2, "the series and its one changed day");
  assert.deepEqual(f.account.mails(), []);
  const shown = await f.service.getEvent(changed.id);
  assert.deepEqual([shown.masterEventId, shown.isException, shown.syncState], [f.series.id, true, "clean"]);
});

test("a guest is added to one day only, starting from the guests the day shows", async (t) => {
  const f = await fixture(t), shown = await f.service.getEvent(f.id(second));
  const changed = await f.service.updateEvent(f.id(second), { attendees: [...shown.attendees, { email: "new@example.test" }], reminders: shown.reminders }, "event", "none"); await f.settle();
  assert.equal((await f.service.getEvent(changed.id)).attendees.length, 3);
  assert.equal((await f.service.getEvent(f.series.id)).attendees.length, 2);
});

test("one day deleted stays away, also when it had been changed before", async (t) => {
  const f = await fixture(t);
  await f.service.deleteEvent(f.id(second), "event", "none");
  await f.same([["Standup", first], ["Standup", third], ["Standup", fourth]]);
  const changed = await f.service.updateEvent(f.id(third), { title: "Retro" }, "event", "none");
  await f.settle();
  await f.service.deleteEvent(changed.id, "event", "none");
  await f.same([["Standup", first], ["Standup", fourth]]);
  assert.equal(await f.service.getEvent(changed.id), null);
});

test("a day deleted, or changed again, while the account is still being read doesn't come back as it was", async (t) => {
  const f = await fixture(t);
  const during = (work) => { f.account.answer = async (method) => { if (method === "GET") { f.account.answer = null; await work(); } }; };
  during(() => f.service.deleteEvent(f.id(second), "event", "none"));
  await f.service.updateEvent(f.id(second), { title: "Retro" }, "event", "none");
  await f.same([["Standup", first], ["Standup", third], ["Standup", fourth]]);
  during(() => f.service.updateEvent(f.id(third), { title: "Review" }, "event", "none"));
  await f.service.updateEvent(f.id(third), { title: "Retro" }, "event", "none");
  await f.same([["Standup", first], ["Review", third], ["Standup", fourth]]);
});

test("deleted here while an own change of it is being sent: it is gone, and nobody is asked about that change", async (t) => {
  const f = await fixture(t);
  const during = (work) => { f.account.answer = async (method) => { if (method === "PATCH") { f.account.answer = null; await work(); } }; };
  let changed;
  during(() => f.service.deleteEvent(changed.id, "event", "none"));
  changed = await f.service.updateEvent(f.id(second), { title: "Retro" }, "event", "none");
  await f.same([["Standup", first], ["Standup", third], ["Standup", fourth]]);
  during(() => f.service.deleteEvent(f.series.id, "series", "none"));
  await f.service.updateEvent(f.series.id, { title: "Weekly" }, "series", "none");
  await f.same([]);
  assert.deepEqual(await f.service.storage.getConflicts(), []);
});

test("guests are mailed once, and only when chosen", async (t) => {
  const f = await fixture(t);
  await f.service.updateEvent(f.id(second), { title: "Retro" }, "event", "all"); await f.settle();
  await f.service.deleteEvent(f.id(third), "event", "all"); await f.settle();
  assert.deepEqual(f.account.mails().map(([method, , mail]) => [method, mail]), [["PATCH", "all"], ["DELETE", "all"]]);
});

test("this and following changed: the old series ends, a new one goes on, and changed days go along quietly", async (t) => {
  const f = await fixture(t);
  await f.service.updateEvent(f.id(third), { title: "Retro" }, "event", "none");
  await f.service.deleteEvent(f.id(fourth), "event", "none");
  await f.settle();
  f.account.log.length = 0;
  await f.service.updateEvent(f.id(second), { startAtUtc: day("14", "11"), endAtUtc: day("14", "12") }, "following", "all");
  await f.same([["Standup", first], ["Standup", day("14", "11")], ["Retro", third]]);
  assert.deepEqual(f.account.mails().map(([method]) => method), ["PATCH", "POST"], "the end of the old one and the new invitation");
  const again = [...f.account.events.values()].find((event) => event.recurrence && event.id !== f.series.id.replaceAll("-", ""));
  assert.deepEqual(again.attendees.map((guest) => guest.responseStatus), ["accepted", "needsAction"], "a new invitation is not answered yet");
});

test("this and following with another repeat keeps changed days as events of their own", async (t) => {
  const f = await fixture(t);
  await f.service.updateEvent(f.id(third), { title: "Retro" }, "event", "none");
  await f.service.updateEvent(f.id(second), { recurrence: { rrule: ["RRULE:FREQ=MONTHLY;COUNT=2"] } }, "following", "none");
  await f.same([["Standup", first], ["Standup", second], ["Retro", third], ["Standup", "2031-04-14T09:00:00.000Z"]]);
});

test("this and following deleted, from a changed day too", async (t) => {
  const f = await fixture(t);
  const changed = await f.service.updateEvent(f.id(third), { title: "Retro" }, "event", "none");
  await f.service.deleteEvent(changed.id, "following", "none");
  await f.same([["Standup", first], ["Standup", second]]);
});

test("all of a series deleted takes its changed days along, and a refusal brings all back", async (t) => {
  const f = await fixture(t);
  await f.service.updateEvent(f.id(third), { title: "Retro" }, "event", "none"); await f.settle();
  f.account.answer = () => refusal(403, "Forbidden");
  await f.service.deleteEvent(f.series.id, "series", "none");
  assert.deepEqual(await f.here(), []);
  await f.settle();
  assert.equal((await f.here()).length, 4);
  f.account.answer = null;
  assert.deepEqual(await f.service.retryUploads({ eventId: f.series.id }), { retried: 1, failed: 0 });
  await f.same([]);
});

test("all-day series work the same", async (t) => {
  const f = await fixture(t, { allDay: true });
  await f.service.updateEvent(f.id("2031-03-14"), { allDay: true, startDate: "2031-03-15", endDate: "2031-03-16" }, "event", "none");
  await f.service.deleteEvent(f.id("2031-03-21"), "event", "none");
  await f.same([["Standup", "2031-03-07"], ["Standup", "2031-03-15"], ["Standup", "2031-03-28"]]);
  assert.equal((await f.service.getOccurrences({ start: "2031-03-15T00:00:00Z", end: "2031-03-15T23:00:00Z" }))[0].endDate, "2031-03-16");
});

test("an answer for one day leaves the series and the other guests alone", async (t) => {
  const f = await fixture(t);
  await f.service.respondToEvent(f.id(second), "declined", "event");
  await f.same([["Standup", first], ["Standup", second], ["Standup", third], ["Standup", fourth]]);
  const answers = (event) => event.attendees.map((guest) => guest.responseStatus);
  const changed = [...f.account.events.values()].find((event) => event.recurringEventId);
  assert.deepEqual(answers(changed), ["declined", "accepted"]);
  assert.deepEqual(answers(await f.service.getEvent(f.series.id)), ["accepted", "accepted"]);
});

test("made and changed without a connection, all of it goes up in order", async (t) => {
  const f = await fixture(t, { online: false });
  await f.service.updateEvent(f.id(second), { title: "Retro" }, "event", "none");
  await f.service.deleteEvent(f.id(fourth), "event", "none");
  await f.service.updateEvent(f.id(third), { title: "Review" }, "following", "none");
  const expected = [["Standup", first], ["Retro", second], ["Review", third]];
  assert.deepEqual(await f.here(), expected);
  assert.equal(f.account.events.size, 0);
  await f.upload();
  await f.same(expected);
});

test("a refused change of a day is shown and tried again, and doesn't hold back the others", async (t) => {
  const f = await fixture(t);
  f.account.answer = (method, _id, body) => (method === "PATCH" && body.summary === "No" ? refusal(400) : null);
  const refused = await f.service.updateEvent(f.id(second), { title: "No" }, "event", "none");
  await f.service.updateEvent(f.id(third), { title: "Yes" }, "event", "none"); await f.settle();
  assert.deepEqual((await f.service.listFailedUploads()).map(({ eventId, title, operation }) => [eventId, title, operation]), [[refused.id, "No", "update"]]);
  assert.ok(f.account.shown().some(([title]) => title === "Yes"));
  f.account.answer = null;
  assert.deepEqual(await f.service.retryUploads({ eventId: f.series.id }), { retried: 1, failed: 0 }, "found by its series too");
  f.account.answer = (method) => (method === "DELETE" ? refusal(403, "Forbidden") : null);
  await f.service.deleteEvent(f.id(fourth), "event", "none"); await f.settle();
  assert.equal((await f.here()).length, 4, "a refused removal shows the day again");
  f.account.answer = null;
  await f.service.retryUploads();
  await f.same([["Standup", first], ["No", second], ["Yes", third]]);
});

test("the previous version never sends a change of one day as one of the series", async (t) => {
  const f = await fixture(t);
  f.account.answer = () => new TypeError("fetch failed");
  await f.service.updateEvent(f.id(second), { title: "Retro" }, "event", "none"); await f.settle();
  assert.deepEqual((await f.service.storage.db.all("SELECT operation, state FROM calendar_mutations")).map((row) => ({ ...row })), [{ operation: "occurrence", state: "sending" }]);
});

test("a day changed here and there: different things are joined, the same thing is asked", async (t) => {
  const f = await fixture(t);
  await f.read();
  const provider = f.series.id.replaceAll("-", ""), at = `${provider}_20310314T090000Z`;
  f.account.answer = (method) => (method === "GET" ? null : new TypeError("fetch failed"));
  const offline = () => { f.account.answer = (method, id) => (method === "GET" && !id ? null : new TypeError("fetch failed")); };
  offline();
  const changed = await f.service.updateEvent(f.id(second), { title: "Retro" }, "event", "none"); await f.settle();
  f.account.edit(at, { location: "Room 2" });
  await f.read();
  assert.deepEqual([(await f.service.getEvent(changed.id)).location, (await f.service.getEvent(changed.id)).title], ["Room 2", "Retro"]);
  await f.upload();
  assert.deepEqual([f.account.events.get(at).summary, f.account.events.get(at).location], ["Retro", "Room 2"]);
  await f.read();
  offline();
  await f.service.updateEvent(changed.id, { title: "Mine" }, "event", "none"); await f.settle();
  f.account.edit(at, { summary: "Theirs" });
  await f.read(); await f.read();
  const conflicts = await f.service.storage.getConflicts();
  assert.deepEqual(conflicts.map((item) => [item.eventId, item.conflictingFields]), [[changed.id, ["title"]]]);
  const [shown] = await f.service.listConflicts();
  assert.deepEqual([shown.eventId, shown.calendarName, shown.fields, shown.here.title, shown.account.title], [changed.id, "Work", ["title"], "Mine", "Theirs"]);
  await f.upload();
  assert.equal(f.account.events.get(at).summary, "Theirs", "nothing is sent before the person chose");
  await f.service.resolveConflict(conflicts[0].id, "remote"); await f.upload();
  assert.equal(f.account.events.get(at).summary, "Theirs");
  await f.same([["Standup", first], ["Theirs", second], ["Standup", third], ["Standup", fourth]]);
  offline();
  await f.service.updateEvent(changed.id, { title: "Mine" }, "event", "none"); await f.settle();
  f.account.edit(at, { summary: "Theirs again" });
  await f.read();
  await f.service.resolveConflict((await f.service.storage.getConflicts())[0].id, "local"); await f.settle();
  await f.upload();
  await f.same([["Standup", first], ["Mine", second], ["Standup", third], ["Standup", fourth]]);
});
