// Spec: docs/usage.md, "Saving an event". Two Calendar windows on one real service and SQLite; only the transport is direct.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import UnifiedCalendarService from "../../system-ui-server/src/server/services/UnifiedCalendarService.js";
import { CalendarStateStore } from "../src/client/CalendarStateStore.js";
import { EventEditorModal } from "../src/client/components/EventEditorModal.js";
import { calendarComponent, destroyCalendarComponent } from "./helpers/calendar-component-fixture.js";

const at = (day, hour) => `2031-03-${day}T${String(hour).padStart(2, "0")}:00:00.000Z`;
const file = (count) => ["BEGIN:VCALENDAR", "VERSION:2.0", ...Array.from({ length: count }, (_, i) => ["BEGIN:VEVENT", `UID:u${i}`, `SUMMARY:Imported ${i}`, "DTSTART:20310314T090000Z", "DTEND:20310314T100000Z", "END:VEVENT"]).flat(), "END:VCALENDAR", ""].join("\r\n");

async function twoWindows(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "appmage-windows-")), listeners = [];
  const service = new UnifiedCalendarService({ io: { emit: (name, payload) => { for (const [on, run] of listeners) if (on === name) setImmediate(run, payload); }, on() {} }, getService: async () => null }, { baseDir: directory });
  await service.storage.init();
  const own = await service.storage.ensureDefaultLocalCalendar();
  const calls = {
    importIcs: (p) => service.importIcs(p.icsContent, p.targetCalendarId), getEvent: (p) => service.getEvent(p.eventId ?? p.id), listCalendars: () => service.listCalendars({}),
    getOccurrences: (p) => service.getOccurrences(p), updateEvent: (p) => service.updateEvent(p.eventId, p.patch, p.scope, p.notifyAttendees), deleteEvent: (p) => service.deleteEvent(p.eventId, p.scope, p.notifyAttendees),
  };
  const open = async () => {
    const window = { hold: null };
    window.store = new CalendarStateStore({ socket: { on: (name, run) => listeners.push([name, run]), off() {} }, rpc: async (method, params = {}) => {
      const name = method.split(".")[1], answer = structuredClone(await calls[name]?.(params) ?? []);
      if (name === "getOccurrences" && window.hold) { const hold = window.hold; window.hold = null; await hold; }
      return answer;
    } });
    window.app = calendarComponent(window.store);
    window.store.state.currentDate = new Date(2031, 2, 14);
    await window.store.init();
    window.shown = () => window.store.state.occurrences.map((event) => `${event.title} ${event.startAtUtc.slice(8, 13)}`).sort();
    window.run = (id, input) => window.app.commands.execute(id, input);
    return window;
  };
  const make = (title, start = at(12, 9), end = at(12, 10)) => service.createEvent({ calendarId: own.id, title, startAtUtc: start, endAtUtc: end });
  const windows = [], stored = async () => (await service.storage.getEventsInRange()).map((event) => `${event.title} ${event.startAtUtc.slice(8, 13)}`).sort();
  t.after(async () => { for (const window of windows) { destroyCalendarComponent(window.app); window.store.dispose(); } await new Promise((done) => setTimeout(done, 20)); await service.storage.db.close(); await rm(directory, { recursive: true, force: true }); });
  return { own, service, make, stored, open: async () => { windows.push(await open()); return windows.at(-1); } };
}
/** Both windows come to show what is stored, by themselves. */
async function agree(f, ...windows) {
  const stored = await f.stored(), until = Date.now() + 3000;
  while (Date.now() < until && windows.some((window) => window.shown().join() !== stored.join())) await new Promise((done) => setTimeout(done, 10));
  await new Promise((done) => setTimeout(done, 50)); // and nothing late changes it again
  for (const window of windows) assert.deepEqual(window.shown(), stored);
}

test("a file imported in one window appears in the other, also when the other's earlier read answers last", async (t) => {
  const f = await twoWindows(t);
  await f.make("Lunch");
  const [a, b] = [await f.open(), await f.open()];
  let answer;
  b.hold = new Promise((done) => { answer = done; });
  const early = b.store.refreshOccurrences(); // reads before the import, and is answered after it
  await new Promise((done) => setTimeout(done, 30));
  assert.equal((await a.store.importFile({ icsContent: file(30), calendarId: f.own.id })).count, 30);
  await new Promise((done) => setTimeout(done, 100));
  answer();
  await early;
  assert.equal(b.shown().length, 31, "whoever asked early has the newest too");
  await agree(f, a, b);
});

test("moving in one window while the other imports loses nothing", async (t) => {
  const f = await twoWindows(t), lunch = await f.make("Lunch"), [a, b] = [await f.open(), await f.open()];
  await Promise.all([a.store.importFile({ icsContent: file(100), calendarId: f.own.id }), b.run("calendar.event.update", { eventId: lunch.id, start: at(15, 12), end: at(15, 13) })]);
  const stored = await f.stored();
  assert.deepEqual([stored.length, stored.includes("Lunch 15T12")], [101, true]);
  await agree(f, a, b);
});

test("the same event moved in both windows ends in one place, the same in both", async (t) => {
  const f = await twoWindows(t), lunch = await f.make("Lunch"), [a, b] = [await f.open(), await f.open()];
  await Promise.allSettled([a.run("calendar.event.update", { eventId: lunch.id, start: at(13, 9), end: at(13, 10) }), b.run("calendar.event.update", { eventId: lunch.id, start: at(15, 12), end: at(15, 13) })]);
  assert.match((await f.stored()).join(), /^Lunch (13T09|15T12)$/u);
  await agree(f, a, b);
});

test("an event deleted in one window is not brought back by moving it in the other", async (t) => {
  const f = await twoWindows(t), lunch = await f.make("Lunch"), [a, b] = [await f.open(), await f.open()];
  await f.service.storage.deleteEvent(lunch.id, true); // deleted, and the other window doesn't know yet
  assert.deepEqual(b.shown(), ["Lunch 12T09"]);
  await assert.rejects(b.run("calendar.event.update", { eventId: lunch.id, start: at(15, 12), end: at(15, 13) }));
  assert.deepEqual(await f.stored(), []);
  await b.store.refreshOccurrences(); await a.store.refreshOccurrences();
  await agree(f, a, b);
});

test("an editor open since before a move saves its new title and leaves the new time", async (t) => {
  const f = await twoWindows(t), lunch = await f.make("Lunch"), [a, b] = [await f.open(), await f.open()];
  const opened = a.store.state.occurrences[0];
  const form = { title: "Lunch with Ann", description: "", location: "", allDay: false, start: opened.startAtUtc, end: opened.endAtUtc, conferenceUrl: "", attendees: [], recurrence: "none", acknowledgeRemoteWrite: true, notifyAttendees: "none" };
  await b.run("calendar.event.update", { eventId: lunch.id, start: at(15, 12), end: at(15, 13) });
  const { commandId, input } = EventEditorModal.submission(opened, form, "none", f.own.id);
  await a.run(commandId, input);
  assert.deepEqual(await f.stored(), ["Lunch with Ann 15T12"]);
  await agree(f, a, b);
  assert.equal(EventEditorModal.submission(opened, { ...form, title: "Lunch" }, "none", f.own.id), null, "nothing changed, nothing saved");
});
