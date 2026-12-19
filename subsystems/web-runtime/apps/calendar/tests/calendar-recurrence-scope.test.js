// Spec: docs/usage.md, "Expected behaviour" / "Repeating events: edit, move and delete scopes".
// Runs the real UnifiedCalendarService on real SQLite storage.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import UnifiedCalendarService from "../../system-ui-server/src/server/services/UnifiedCalendarService.js";
import { RecurrenceEngine } from "../../system-ui-server/src/server/calendar/RecurrenceEngine.js";

const range = { start: "2031-03-01T00:00:00.000Z", end: "2031-05-01T00:00:00.000Z" };
const starts = ["2031-03-14T09:00:00.000Z", "2031-03-21T09:00:00.000Z", "2031-03-28T09:00:00.000Z"];

async function fixture(t, { rule = "RRULE:FREQ=WEEKLY;INTERVAL=1;COUNT=3", providerType = "local" } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "appmage-recurrence-scope-"));
  const service = new UnifiedCalendarService({ broadcast() {} }, { baseDir: directory });
  service._processMutationQueue = async () => {};
  t.after(async () => { await service.storage.db.close(); await rm(directory, { recursive: true, force: true }); });
  await service.storage.init();
  const calendar = providerType === "local"
    ? await service.storage.ensureDefaultLocalCalendar()
    : await service.storage.createCalendar({ name: "Synced", providerType, accountId: "acc", providerCalendarId: "remote@example.test" });
  const master = await service.storage.createEvent({ calendarId: calendar.id, title: "Standup", startAtUtc: starts[0], endAtUtc: "2031-03-14T09:30:00.000Z", recurrence: { rrule: [rule] }, reminders: [] });
  const occurrences = () => service.getOccurrences({ ...range, calendarIds: [calendar.id] });
  const occurrenceId = index => `${master.id}_${starts[index]}`;
  return { service, calendar, master, occurrences, occurrenceId };
}

test("an occurrence id resolves to that instance, and only while the series still produces it", async t => {
  const f = await fixture(t);
  const second = await f.service.getEvent(f.occurrenceId(1));
  assert.equal(second.id, f.occurrenceId(1));
  assert.equal(second.startAtUtc, starts[1]);
  assert.equal(second.calendarId, f.calendar.id);
  assert.equal(await f.service.getEvent(`${f.master.id}_2031-03-15T09:00:00.000Z`), null, "not an instance of the series");
});

test("delete 'this event' skips only that instance; the others and the series remain", async t => {
  const f = await fixture(t);
  await f.service.deleteEvent(f.occurrenceId(1), "event", "none");
  assert.deepEqual((await f.occurrences()).map(item => item.startAtUtc), [starts[0], starts[2]]);
  assert.equal(await f.service.getEvent(f.occurrenceId(1)), null);
  assert.ok(await f.service.getEvent(f.master.id), "the series itself is not deleted");
});

test("delete 'this and following' ends the series before the instance", async t => {
  const f = await fixture(t);
  await f.service.deleteEvent(f.occurrenceId(1), "following", "none");
  assert.deepEqual((await f.occurrences()).map(item => item.startAtUtc), [starts[0]]);
});

test("edit 'this event' detaches one instance; it is not duplicated and the series keeps its title", async t => {
  const f = await fixture(t);
  const moved = await f.service.updateEvent(f.occurrenceId(1), { title: "Moved standup", allDay: false, startAtUtc: "2031-03-22T10:00:00.000Z", endAtUtc: "2031-03-22T10:30:00.000Z" }, "event", "none");
  const all = await f.occurrences();
  assert.equal(all.length, 3, "one detached event plus two remaining instances; no duplicate series");
  assert.deepEqual(all.map(item => [item.title, item.startAtUtc]), [["Standup", starts[0]], ["Moved standup", "2031-03-22T10:00:00.000Z"], ["Standup", starts[2]]]);
  assert.equal(moved.isRecurringMaster, false);
  assert.equal(moved.recurrence, null);
  assert.equal((await f.service.getEvent(f.master.id)).title, "Standup");
});

test("edit 'all events' from a later instance shifts the series by the same amount instead of restarting it there", async t => {
  const f = await fixture(t);
  await f.service.updateEvent(f.occurrenceId(1), { title: "Later standup", allDay: false, startAtUtc: "2031-03-21T10:00:00.000Z", endAtUtc: "2031-03-21T10:30:00.000Z" }, "series", "none");
  const all = await f.occurrences();
  assert.deepEqual(all.map(item => item.startAtUtc), ["2031-03-14T10:00:00.000Z", "2031-03-21T10:00:00.000Z", "2031-03-28T10:00:00.000Z"]);
  assert.ok(all.every(item => item.title === "Later standup"));
});

test("edit 'this and following' splits the series without duplicating instances and keeps the COUNT total", async t => {
  const f = await fixture(t);
  const next = await f.service.updateEvent(f.occurrenceId(1), { title: "New standup" }, "following", "none");
  const all = await f.occurrences();
  assert.deepEqual(all.map(item => [item.title, item.startAtUtc]), [["Standup", starts[0]], ["New standup", starts[1]], ["New standup", starts[2]]]);
  assert.notEqual(next.id, f.master.id);
});

test("a split series really ends: a basic-format UNTIL is honoured", () => {
  const master = { id: "m", startAtUtc: starts[0], endAtUtc: "2031-03-14T09:30:00.000Z", isRecurringMaster: true, recurrence: { rrule: ["RRULE:FREQ=WEEKLY;UNTIL=20310321T085959Z"] } };
  assert.equal(RecurrenceEngine.expandMasterOccurrences(master, range.start, range.end).length, 1);
});

test("restating the same rule keeps skipped instances; a changed rule replaces them", async t => {
  const f = await fixture(t);
  await f.service.deleteEvent(f.occurrenceId(1), "event", "none");
  await f.service.updateEvent(f.master.id, { title: "Renamed", recurrence: { rrule: ["RRULE:FREQ=WEEKLY;INTERVAL=1;COUNT=3"] } }, "series", "none");
  assert.equal((await f.occurrences()).length, 2);
});

test("one-instance changes to a synced series are refused, not applied to the whole series", async t => {
  const f = await fixture(t, { providerType: "google" });
  await assert.rejects(f.service.updateEvent(f.occurrenceId(1), { title: "X" }, "event", "none"), error => error.code === "RECURRENCE_SCOPE_UNSUPPORTED");
  await assert.rejects(f.service.deleteEvent(f.occurrenceId(1), "event", "none"), error => error.code === "RECURRENCE_SCOPE_UNSUPPORTED");
  assert.equal((await f.occurrences()).length, 3);
  assert.equal((await f.service.getEvent(f.master.id)).title, "Standup");
});

// Spec: docs/usage.md, "Synchronization honesty". syncAllAccounts swallowed every error (and the RPC always said success).
test("account sync reports each account; one failing account fails the sync without stopping the others; a concurrent call joins", async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "appmage-calendar-sync-"));
  const { accountProviderRegistry } = await import("../../system-ui-server/src/server/accounts/AccountProviderRegistry.js");
  const accounts = [{ id: "bad", providerId: "test-calendar-provider" }, { id: "good", providerId: "test-calendar-provider" }];
  const synced = [];
  const service = new UnifiedCalendarService({ broadcast() {}, getService: async () => ({ listAccounts: () => accounts, getCredentials: async id => (id === "bad" ? null : { token: "t" }), storeCredentials: async () => {} }) }, { baseDir: directory });
  t.after(async () => { await service.storage.db.close(); await rm(directory, { recursive: true, force: true }); });
  await service.storage.init();
  const original = accountProviderRegistry.getProvider.bind(accountProviderRegistry);
  accountProviderRegistry.getProvider = id => (id === "test-calendar-provider" ? { fetchCalendars: async () => { synced.push("list"); return []; }, fetchCalendarEvents: async () => ({ events: [] }) } : original(id));
  t.after(() => { accountProviderRegistry.getProvider = original; });
  const [first, joined] = await Promise.all([service.syncAllAccounts(), service.syncAllAccounts()]);
  assert.equal(first.ok, false);
  assert.equal(first.coalesced, false);
  assert.deepEqual(first.accounts.map(item => [item.accountId, item.ok]), [["bad", false], ["good", true]]);
  assert.match(first.accounts[0].error, /credentials/u);
  assert.equal(synced.length, 1, "the good account still synchronized");
  assert.equal(joined.coalesced, true, "a call during a running sync is marked as joined, not a fresh sync");
});
