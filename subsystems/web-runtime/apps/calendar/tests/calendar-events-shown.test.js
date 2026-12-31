// What the service tells an open window has to reach it (docs/usage.md, "Changes in two places"): a conflict, a refused change or a
// question that a sync finds is shown at once, not at the next change or after opening Calendar again.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CalendarStateStore } from "../src/client/CalendarStateStore.js";
import UnifiedCalendarService from "../../system-ui-server/src/server/services/UnifiedCalendarService.js";

function openWindow(answers) {
  const handlers = new Map(), rpc = async (method) => answers[method.split(".")[1]]?.() ?? [];
  const store = new CalendarStateStore({ rpc, socket: { on: (name, handler) => handlers.set(name, handler), off() {} } });
  return { store, handlers };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

test("a conflict, a refused change and a question found by a sync are shown at once", async () => {
  for (const [name, payload] of [["calendar-conflict", { conflictId: "c1", eventId: "e1" }], ["calendar-sync-state-changed", { isSyncing: false, ok: true }], ["calendar-calendars-changed", { calendarId: "k", action: "delete" }], ["calendar-events-changed", {}]]) {
    const { store, handlers } = openWindow({ listConflicts: () => [{ id: "c1" }], listFailedUploads: () => [{ id: "f1" }], listSyncQuestions: () => [{ calendarId: "k" }] });
    handlers.get(name)?.(payload); await settle();
    assert.deepEqual([store.state.conflicts.length, store.state.failedUploads.length, store.state.syncQuestions.length], [1, 1, 1], name);
    store.dispose();
  }
});

test("an older answer doesn't bring back a conflict that was solved", async () => {
  const waiting = [], { store } = openWindow({ listConflicts: () => new Promise((resolve) => waiting.push(resolve)) });
  const older = store.refreshUploads(), newer = store.refreshUploads();
  waiting[1]([]); await newer; waiting[0]([{ id: "c1" }]); await older;
  assert.deepEqual(store.state.conflicts, []);
  store.dispose();
});

test("the window listens to every event the service sends", async () => {
  const { store, handlers } = openWindow({});
  const service = await readFile(new URL("../../system-ui-server/src/server/services/UnifiedCalendarService.js", import.meta.url), "utf8");
  const sent = [...new Set([...service.matchAll(/_broadcast\("([^"]+)"/gu)].map((match) => match[1]))];
  assert.ok(sent.length >= 4);
  assert.deepEqual(sent.filter((name) => !handlers.has(name)), []);
  store.dispose();
});

test("what the service does arrives in an open window, through the only way a session has to tell it", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "appmage-told-")), handlers = new Map(), rpc = (method, params) => service[method.split(".")[1]]?.(params) ?? [];
  // As in a session: io, and nothing else that sends.
  const service = new UnifiedCalendarService({ io: { emit: (name, payload) => handlers.get(name)?.(payload), on() {} }, getService: async () => null }, { baseDir: directory });
  await service.storage.init();
  const store = new CalendarStateStore({ rpc, socket: { on: (name, handler) => handlers.set(name, handler), off() {} } });
  t.after(async () => { store.dispose(); await service.storage.db.close(); await rm(directory, { recursive: true, force: true }); });
  await store.refreshCalendars();
  await service.createCalendar({ name: "Made elsewhere" });
  for (let i = 0; i < 100 && !store.state.calendars.some((item) => item.name === "Made elsewhere"); i += 1) await settle();
  assert.ok(store.state.calendars.some((item) => item.name === "Made elsewhere"), "the window was not told");
  await service.syncAllAccounts();
  assert.ok(store.state.lastSyncAt, "the window doesn't know that there was a sync");
});
