// Spec: docs/usage.md, "Going back to the previous version". Real storage and SQLite; the rows of version 0.3.0 are written
// as that version writes them.
import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CalendarStorage } from "../../system-ui-server/src/server/calendar/CalendarStorage.js";
import { AsyncSqliteDatabase } from "../../system-ui-server/src/server/database/AsyncSqliteDatabase.js";
import { followSystemTimeZone } from "../../system-ui-server/src/server/helpers/system-time-zone.js";

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "appmage-previous-"));
  let storage;
  const open = async () => { storage = new CalendarStorage({ baseDir: directory }); await storage.init(); return storage; };
  const file = path.join(directory, "calendar.db");
  t.after(async () => { await storage?.db.close(); await rm(directory, { recursive: true, force: true }); });
  await open();
  const local = await storage.ensureDefaultLocalCalendar();
  const online = await storage.createCalendar({ name: "Work", providerType: "google", accountId: "a", providerCalendarId: "w" });
  const plain = async (run) => { const db = new AsyncSqliteDatabase(file); await db.init(); try { return await run(db); } finally { await db.close(); } };
  return { file, open, plain, local, online, storage: () => storage, close: () => storage.db.close() };
}
const row = (f, id) => f.storage().db.get("SELECT start_date, end_date, start_timezone, sync_state, deleted_at FROM events WHERE id = ?", [id]);

test("an all-day event of a Google calendar is kept with the day after as its end, as 0.3.0 reads it", async (t) => {
  const f = await fixture(t), storage = f.storage();
  const make = (calendarId, endDate) => storage.createEvent({ calendarId, title: "Trip", allDay: true, startDate: "2031-03-12", endDate });
  const [trip, oneDay, own] = [await make(f.online.id, "2031-03-14"), await make(f.online.id, "2031-03-12"), await make(f.local.id, "2031-03-14")];
  assert.deepEqual([(await row(f, trip.id)).end_date, (await row(f, oneDay.id)).end_date, (await row(f, own.id)).end_date], ["2031-03-15", "2031-03-13", "2031-03-14"]);
  assert.deepEqual([trip.endDate, oneDay.endDate, own.endDate], ["2031-03-14", "2031-03-12", "2031-03-14"]);
  assert.equal((await storage.updateEvent(trip.id, { title: "Journey" })).endDate, "2031-03-14");
  assert.equal((await storage.updateEvent(trip.id, { endDate: "2031-03-16" })).endDate, "2031-03-16");
  assert.equal((await row(f, trip.id)).end_date, "2031-03-17");
  await storage.updateEvent(own.id, { calendarId: f.online.id }); // moved between the two kinds
  assert.equal((await row(f, own.id)).end_date, "2031-03-15");
  const on = async (day) => (await storage.getEventsInRange({ startUtc: `${day}T00:00:00.000Z`, endUtc: `${day}T23:59:59.000Z` })).map((event) => event.id);
  assert.deepEqual([(await on("2031-03-16")).includes(trip.id), await on("2031-03-17")], [true, []]);
});

test("a change waiting for the account is kept in that form too", async (t) => {
  const f = await fixture(t), storage = f.storage();
  const payload = { title: "Trip", allDay: true, startDate: "2031-03-12", endDate: "2031-03-14" };
  const event = await storage.createEvent({ calendarId: f.online.id, ...payload });
  await storage.enqueueMutation({ eventId: event.id, calendarId: f.online.id, operation: "update", payload });
  assert.equal(JSON.parse((await storage.db.get("SELECT payload_json FROM calendar_mutations")).payload_json).endDate, "2031-03-15");
  assert.deepEqual((await storage.getPendingMutations())[0].payload, payload);
});

/** What 0.3.0 leaves behind: a weekly event marked UTC, a change it gave up on and a delete it gave up on. */
async function writtenByPrevious(f) {
  await f.plain(async (db) => {
    const now = "2026-12-01T00:00:00.000Z";
    const event = (id, calendar, zone, state, deleted) => db.run("INSERT OR REPLACE INTO events (id, calendar_id, title, all_day, start_at_utc, end_at_utc, start_timezone, end_timezone, sync_state, deleted_at, created_at, updated_at) VALUES (?, ?, ?, 0, '2031-01-10T09:00:00.000Z', '2031-01-10T10:00:00.000Z', ?, ?, ?, ?, ?, ?)", [id, calendar, id, zone, zone, state, deleted, now, now]);
    const change = (id, operation) => db.run("INSERT OR REPLACE INTO calendar_mutations (id, event_id, calendar_id, operation, payload_json, state, attempt_count, created_at, updated_at) VALUES (?, ?, ?, ?, '{}', 'failed', 6, ?, ?)", [`m-${id}`, id, f.online.id, operation, now, now]);
    await event("weekly", f.local.id, "UTC", "clean", null);
    await event("refused", f.online.id, "Europe/Rome", "pending_update", null); await change("refused", "update");
    await event("kept", f.online.id, "Europe/Rome", "pending_delete", now); await change("kept", "delete");
  });
}
const shown = async (storage) => Promise.all(["weekly", "refused", "kept"].map(async (id) => { const event = await storage.getEvent(id); return event && [event.startTimezone, event.syncState]; }));
const CORRECTED = [["Europe/Berlin", "clean"], ["Europe/Rome", "upload_failed"], ["Europe/Rome", "upload_failed"]];

test("entries of 0.3.0 are corrected once with a whole copy kept, and again after that version was used in between", async (t) => {
  const zone = process.env.TZ; followSystemTimeZone("Europe/Berlin"); t.after(() => followSystemTimeZone(zone || "UTC"));
  const f = await fixture(t);
  const chosen = await f.storage().createEvent({ calendarId: f.local.id, title: "Call", startAtUtc: "2031-01-10T09:00:00.000Z", endAtUtc: "2031-01-10T10:00:00.000Z", startTimezone: "UTC", endTimezone: "UTC" });
  await f.close();
  await f.plain((db) => db.exec("PRAGMA user_version = 0"));
  await writtenByPrevious(f);
  assert.deepEqual(await shown(await f.open()), CORRECTED);
  assert.equal((await f.storage().getEvent(chosen.id)).startTimezone, "UTC", "a chosen UTC stays");
  await f.close();
  const copy = new AsyncSqliteDatabase(`${f.file}.before-update`);
  await copy.init();
  assert.deepEqual((await copy.all("SELECT id, start_timezone, sync_state FROM events WHERE id <> ? ORDER BY id", [chosen.id])).map((r) => ({ ...r })), [
    { id: "kept", start_timezone: "Europe/Rome", sync_state: "pending_delete" }, { id: "refused", start_timezone: "Europe/Rome", sync_state: "pending_update" }, { id: "weekly", start_timezone: "UTC", sync_state: "clean" }]);
  await copy.close();
  await writtenByPrevious(f); // gone back, used there, updated again
  assert.deepEqual(await shown(await f.open()), CORRECTED);
});

test("without room for the copy nothing is changed and the calendar still opens", async (t) => {
  const f = await fixture(t);
  await f.close();
  await f.plain((db) => db.exec("PRAGMA user_version = 0"));
  await writtenByPrevious(f);
  await rm(`${f.file}.before-update`, { force: true }); // of the first start
  const storage = new CalendarStorage({ baseDir: path.dirname(f.file), changeOnce: { freeBytes: async () => 10 } });
  await storage.init();
  assert.deepEqual((await storage.getEvent("weekly")).startTimezone, "UTC");
  assert.equal(await storage.getEvent("kept"), null);
  assert.equal((await storage.db.get("PRAGMA user_version")).user_version, 0);
  await assert.rejects(access(`${f.file}.before-update`));
  await storage.db.close();
  assert.equal((await (await f.open()).getEvent("kept")).syncState, "upload_failed", "the next start does it");
});
