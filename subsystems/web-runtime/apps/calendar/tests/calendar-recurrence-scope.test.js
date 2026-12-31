// Spec: docs/usage.md, "Expected behaviour" / "Repeating events: edit, move and delete scopes".
// Runs the real UnifiedCalendarService on real SQLite storage.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import UnifiedCalendarService from "../../system-ui-server/src/server/services/UnifiedCalendarService.js";
import { plainAction } from "../../system-ui-server/src/server/ai/tools/ActionDescription.js";
import { RecurrenceEngine } from "../../system-ui-server/src/server/calendar/RecurrenceEngine.js";

const range = { start: "2031-03-01T00:00:00.000Z", end: "2031-05-01T00:00:00.000Z" };
const starts = ["2031-03-14T09:00:00.000Z", "2031-03-21T09:00:00.000Z", "2031-03-28T09:00:00.000Z"];

async function fixture(t, { rule = "RRULE:FREQ=WEEKLY;INTERVAL=1;COUNT=3", providerType = "local" } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "appmage-recurrence-scope-"));
  const service = new UnifiedCalendarService({ io: { emit() {}, on() {} } }, { baseDir: directory });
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

// Spec: docs/usage.md, "Synchronization honesty". syncAllAccounts swallowed every error (and the RPC always said success).
test("account sync reports each account; one failing account fails the sync without stopping the others; a concurrent call joins", async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "appmage-calendar-sync-"));
  const { accountProviderRegistry } = await import("../../system-ui-server/src/server/accounts/AccountProviderRegistry.js");
  const accounts = [{ id: "bad", providerId: "test-calendar-provider" }, { id: "good", providerId: "test-calendar-provider" }];
  const synced = [];
  const service = new UnifiedCalendarService({ io: { emit() {}, on() {} }, getService: async () => ({ listAccounts: () => accounts, getCredentials: async id => (id === "bad" ? null : { token: "t" }), storeCredentials: async () => {} }) }, { baseDir: directory });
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

test("a series named by its own id: nothing changes until it is said which days are meant", async t => {
  for (const providerType of ["local", "google"]) {
    const f = await fixture(t, { providerType });
    const refused = error => error.code === "RECURRENCE_SCOPE_NEEDED" && [f.occurrenceId(0), "following", "series"].every(word => error.message.includes(word));
    for (const scope of ["event", undefined, "following"]) {
      await assert.rejects(f.service.deleteEvent(f.master.id, scope, "none"), refused, `delete, ${scope}`);
      await assert.rejects(f.service.updateEvent(f.master.id, { title: "X" }, scope, "none"), refused, `change, ${scope}`);
    }
    await assert.rejects(f.service.updateEvent(f.master.id, { title: "X" }, null, "none"), refused);
    await assert.rejects(f.service.respondToEvent(f.master.id, "declined", "event"), refused);
    assert.deepEqual((await f.occurrences()).map(item => item.title), ["Standup", "Standup", "Standup"]);
    assert.deepEqual(await f.service.storage.getPendingMutations(), []);
    assert.equal((await f.service.deleteEvent(f.master.id, "series", "none")).deleted, true);
    assert.deepEqual(await f.occurrences(), []);
  }
});

test("the question to the person names the days a delete is for", () => {
  const say = (params) => plainAction({ op: { id: "rpc:CalendarRpc.deleteEvent", method: "CalendarRpc.deleteEvent", params }, entry: { description: "Delete an event" }, target: "Standup", timeZone: "UTC" });
  assert.equal(say({ eventId: "e1", scope: "series" }), "Delete an event: \"Standup\", every day of it");
  assert.match(say({ eventId: "e1_2031-03-21T09:00:00.000Z", scope: "event" }), /^Delete an event: "Standup", only Fri 21 Mar 2031, 9:00 am$/u);
  assert.match(say({ eventId: "e1_2031-03-21", scope: "following" }), /^Delete an event: "Standup", .*21 Mar.* and all later days$/u);
  assert.equal(say({ eventId: "e1", scope: "event" }), "Delete an event: \"Standup\"");
});

test("a repeat is set and changed in words: every how many, until when; what isn't named stays", () => {
  const event = { startAtUtc: "2031-03-03T14:00:00.000Z", startTimezone: "America/New_York" }, set = (repeat, more = {}) => RecurrenceEngine.withRepeat({ ...event, ...more }, repeat);
  assert.deepEqual(set({ frequency: "weekly", every: 2, until: "2031-04-14" }), { rrule: ["RRULE:FREQ=WEEKLY;INTERVAL=2;UNTIL=20310415T035959Z"] }, "the last day where the event is");
  assert.deepEqual(set({ frequency: "daily", count: 5 }, { allDay: true, startDate: "2031-03-03" }), { rrule: ["RRULE:FREQ=DAILY;COUNT=5"] });
  assert.deepEqual(set({ frequency: "daily", until: "2031-03-05" }, { allDay: true, startDate: "2031-03-03" }), { rrule: ["RRULE:FREQ=DAILY;UNTIL=20310305"] });
  const stored = { recurrence: { rrule: ["RRULE:FREQ=WEEKLY;BYDAY=MO,WE;COUNT=9"], exdate: ["2031-03-05T14:00:00.000Z"] } };
  assert.deepEqual(set({ every: 3 }, stored), { rrule: ["RRULE:FREQ=WEEKLY;BYDAY=MO,WE;COUNT=9;INTERVAL=3"], exdate: stored.recurrence.exdate });
  assert.deepEqual(set({ frequency: "weekly", forever: true }, stored), { rrule: ["RRULE:FREQ=WEEKLY;BYDAY=MO,WE"], exdate: stored.recurrence.exdate });
  assert.deepEqual(set({ frequency: "weekdays" }, stored), { rrule: ["RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;COUNT=9"] });
  assert.equal(set({ frequency: "none" }, stored), null);
  for (const wrong of [{ every: 2 }, { frequency: "daily", until: "2031-03-02" }, { frequency: "daily", until: "2031-03-09", count: 2 }]) assert.throws(() => set(wrong), { code: "INVALID_COMMAND_INPUT" });
  assert.throws(() => set({ frequency: "weekdays" }, { startAtUtc: "2031-03-02T14:00:00.000Z" }), { code: "INVALID_COMMAND_INPUT" });
});

test("the end of a series is changed for all days, and from one day on", async (t) => {
  const f = await fixture(t, { rule: "RRULE:FREQ=WEEKLY;COUNT=6" });
  const count = async () => (await f.occurrences()).length;
  assert.equal(await count(), 6);
  await f.service.updateEvent(f.master.id, { repeat: { count: 4 } }, "series", "none");
  assert.equal(await count(), 4);
  await assert.rejects(f.service.updateEvent(f.occurrenceId(2), { repeat: { count: 9 } }, "event", "none"));
  await f.service.updateEvent(f.occurrenceId(2), { repeat: { every: 2 } }, "following", "none");
  assert.deepEqual((await f.occurrences()).map((item) => item.startAtUtc).sort(), [...starts, "2031-04-11T09:00:00.000Z"], "two before, and the two that were left");
});

test("the editor sends only what was changed of the repeat", async () => {
  const { repeatChoice, repeatInputs, repeatText } = await import("../src/client/repeat-text.js");
  const event = { startTimezone: "America/New_York", recurrence: { rrule: ["RRULE:FREQ=WEEKLY;BYDAY=MO,WE;INTERVAL=2;UNTIL=20310415T035959Z"] } }, was = repeatChoice(event);
  assert.deepEqual(was, { recurrence: "weekly", every: 2, ends: "date", until: "2031-04-14", count: "" });
  assert.deepEqual(repeatInputs(was, was), { recurrence: "weekly" });
  assert.deepEqual(repeatInputs({ ...was, every: 1, ends: "never" }, was), { recurrence: "weekly", repeatEvery: 1, repeatForever: true });
  assert.deepEqual(repeatInputs({ ...was, ends: "count", count: "3" }, was), { recurrence: "weekly", repeatCount: 3 });
  assert.match(repeatText(event, { t: (key, values = {}) => key.replace(/\{(\w+)\}/gu, (_all, name) => values[name]), language: "en" }), /^Every 2 weeks, Mon, Wed, until April 14, 2031$/u);
});

test("the days of a change are said once, and a scope the sentence has no words for is shown", () => {
  const say = (params, { id = "rpc:CalendarRpc.deleteEvent", target = "Standup" } = {}) => plainAction({ op: { id, params }, entry: { description: "Delete an event" }, target, timeZone: "UTC" });
  const day = "e1_2031-03-21T09:00:00.000Z";
  assert.equal(say({ eventId: "e1", scope: "series" }), "Delete an event: \"Standup\", every day of it");
  assert.doesNotMatch(say({ eventId: day, scope: "following" }), /scope/u);
  assert.match(say({ eventId: "e1", scope: "following" }), /\(scope: "following"\)$/u, "no day to name");
  assert.match(say({ eventId: day, scope: "following" }, { target: null }), /scope: "following"/u, "no event to name");
  assert.match(say({ eventId: day, scope: "all" }), /^Delete an event: "Standup" \(scope: "all"\)$/u, "an unknown value");
  assert.match(say({ eventId: day, scope: "event", patch: { scope: "event" } }), /only .*\(scope: "event"\)$/u, "one inside a group of values");
  assert.equal(say({ eventId: "e1", scope: "series" }, { id: "app:org.appmage.Calendar:calendar.event.delete" }), "Delete an event: \"Standup\", every day of it");
  assert.match(say({ eventId: day, scope: "event" }, { id: "app:com.example.Rota:rota.delete" }), /^Delete an event: "Standup" \(scope: "event"\)$/u, "another app's command");
});
