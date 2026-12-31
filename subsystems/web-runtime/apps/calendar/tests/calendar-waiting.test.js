// Spec: docs/usage.md, "A full disk". The real service, database, store and window text; only the full disk is made up.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import UnifiedCalendarService from "../../system-ui-server/src/server/services/UnifiedCalendarService.js";
import { CalendarStateStore } from "../src/client/CalendarStateStore.js";
import { OsCalendarApp } from "../src/client/components/OsCalendarApp.js";
import { calendarComponent, destroyCalendarComponent } from "./helpers/calendar-component-fixture.js";

const lunch = { title: "Lunch", startAtUtc: "2031-03-14T11:00:00.000Z", endAtUtc: "2031-03-14T12:00:00.000Z" };
const until = async (done) => { for (let i = 0; i < 300 && !done(); i += 1) await new Promise((go) => setTimeout(go, 10)); assert.ok(done()); };

test("on a full disk Calendar says what it waits for, and opens by itself with every event", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "appmage-full-")), told = [], listeners = new Map();
  const appServer = { io: { emit: (name, payload) => { told.push([name, payload]); listeners.get(name)?.(payload); }, on() {} }, getService: async () => null };
  const before = new UnifiedCalendarService(appServer, { baseDir: directory });
  await before.storage.init();
  await before.createEvent(lunch);
  await before.storage.db.close();

  let free = 1e6;
  const service = new UnifiedCalendarService(appServer, { baseDir: directory, freeBytes: async () => free }), database = service.storage.db, open = database._open;
  database._open = async function () { if (free < 1e8) { this.sqlite = { close: async () => {}, all: async () => [] }; throw new Error("disk I/O error"); } return open.call(this); };
  service.opening.againMs = 10;
  await service.initialize();
  for (const use of [() => service.listCalendars(), () => service.createEvent(lunch), () => service.getOccurrences({ start: "2031-03-01T00:00:00Z", end: "2031-04-01T00:00:00Z" })]) {
    await assert.rejects(use(), { code: "WAITS_TO_OPEN", message: /^Calendar is waiting for free space\. .*No event is lost\.$/u });
  }

  const store = new CalendarStateStore({ socket: { on: (name, run) => listeners.set(name, run), off() {} }, rpc: (method, params) => service[method.split(".")[1]]?.(params) ?? [] });
  const app = calendarComponent(store);
  t.after(async () => { destroyCalendarComponent(app); await service.onServerStop(); await service.storage.db.close(); await rm(directory, { recursive: true, force: true }); });
  store.askAgainMs = 60_000; // the service's own word is enough
  store.state.currentDate = new Date(2031, 2, 14);
  await store.init();
  const page = { hidden: true, innerHTML: "" };
  const words = (key, values = {}) => key.replace(/\{(\w+)\}/gu, (_, name) => values[name]);
  OsCalendarApp.prototype._renderWaiting.call({ t: words }, page, store.state.waiting);
  assert.equal(page.hidden, false);
  assert.match(page.innerHTML, /Calendar is waiting for free space.*1 MB is free.*No event is lost/u);
  assert.equal(app.model.snapshot().ready, false);
  await assert.rejects(app.commands.execute("calendar.event.create", { title: "x", start: lunch.startAtUtc, end: lunch.endAtUtc, calendarId: "c", recurrence: "none" }));
  let ready = false;
  void store.opened().then(() => { ready = true; });

  free = 1e9;
  await until(() => ready && store.state.occurrences.length);
  assert.deepEqual([store.state.waiting, store.state.occurrences.map((event) => event.title)], [null, ["Lunch"]]);
  assert.equal(told.filter(([, payload]) => payload?.action === "opened").length, 1);
  OsCalendarApp.prototype._renderWaiting.call({ t: words }, page, store.state.waiting);
  assert.deepEqual([page.hidden, page.innerHTML, app.model.snapshot().ready], [true, "", true]);
});

test("another fault while opening is not called a full disk, and the next use tries again", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "appmage-fault-"));
  const { storage } = new UnifiedCalendarService({ io: { emit() {}, on() {} }, getService: async () => null }, { baseDir: directory, freeBytes: async () => 1e9 }), open = storage.db._open;
  t.after(async () => { await storage.db.close(); await rm(directory, { recursive: true, force: true }); });
  storage.db._open = async () => { throw new Error("disk I/O error"); };
  await assert.rejects(storage.init(), /^Error: disk I\/O error$/u);
  storage.db._open = open;
  assert.deepEqual(await storage.getCalendars(), []);
});
