// Spec: docs/usage.md, "iCalendar (.ics) trust rules". Real service, SQLite, parser, model and component; only the transport between them is direct.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import UnifiedCalendarService from "../../system-ui-server/src/server/services/UnifiedCalendarService.js";
import { IcsParserSerializer } from "../../system-ui-server/src/server/calendar/IcsParserSerializer.js";
import { CalendarStateStore } from "../src/client/CalendarStateStore.js";
import { calendarComponent, destroyCalendarComponent } from "./helpers/calendar-component-fixture.js";

const file = (count) => ["BEGIN:VCALENDAR", "VERSION:2.0", ...Array.from({ length: count }, (_, i) => ["BEGIN:VEVENT", `UID:u${i}`, `SUMMARY:Event ${i}`,
  "DTSTART:20310314T090000Z", "DTEND:20310314T100000Z", `DESCRIPTION:${"notes ".repeat(20)}`, "END:VEVENT"]).flat(), "END:VCALENDAR", ""].join("\r\n");

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "appmage-ics-")), told = [];
  const service = new UnifiedCalendarService({ io: { emit: (name, payload) => told.push([name, payload]), on() {} }, getService: async () => null }, { baseDir: directory });
  await service.storage.init();
  const own = await service.storage.ensureDefaultLocalCalendar();
  const rpc = async (method, params = {}) => {
    const name = method.split(".")[1];
    if (name === "importIcs") return service.importIcs(params.icsContent, params.targetCalendarId);
    if (name === "getEvent") return service.getEvent(params.eventId ?? params.id);
    return service[{ listCalendars: "listCalendars", exportIcs: "exportIcs", getOccurrences: "getOccurrences" }[name]]?.(params) ?? [];
  };
  const store = new CalendarStateStore({ rpc });
  const app = calendarComponent(store);
  await store.init();
  t.after(async () => { destroyCalendarComponent(app); store.dispose(); await service.storage.db.close(); await rm(directory, { recursive: true, force: true }); });
  return { service, app, store, own, told };
}

test("a file of 400 events is imported whole, and told once", async (t) => {
  const f = await fixture(t), content = file(400);
  assert.ok(content.length > 48_000);
  f.told.length = 0;
  assert.equal((await f.store.importFile({ icsContent: content, calendarId: f.own.id })).count, 400);
  assert.equal((await f.service.storage.getEventsInRange()).length, 400);
  assert.equal(f.told.filter(([name]) => name === "calendar-events-changed").length, 1);
});

test("a long export by command comes in parts, each a complete file, and together they hold everything", async (t) => {
  const f = await fixture(t);
  await f.service.importIcs(file(400), f.own.id);
  const titles = [];
  let fromEvent = 0, parts = 0;
  do {
    const { result } = await f.app.commands.execute("calendar.ics.export", { calendarId: f.own.id, ...(fromEvent ? { fromEvent } : {}) });
    assert.ok(result.content.length <= 24_000);
    assert.match(result.content, /^BEGIN:VCALENDAR[\s\S]*END:VCALENDAR\s*$/u);
    titles.push(...IcsParserSerializer.parseIcs(result.content).map((event) => event.title));
    fromEvent = result.nextEvent;
    parts += 1;
  } while (fromEvent && parts < 50);
  assert.deepEqual([titles.length, new Set(titles).size, parts > 1], [400, 400, true]);
});

test("a file that fails in the middle leaves nothing behind", async (t) => {
  const f = await fixture(t), create = f.service.storage.createEvent;
  let made = 0;
  f.service.storage.createEvent = function (event) { if (++made === 5) throw new Error("database or disk is full"); return create.call(this, event); };
  await assert.rejects(f.service.importIcs(file(8), f.own.id), /disk is full/u);
  assert.equal((await f.service.storage.getEventsInRange()).length, 0);
});

test("an export of everything leaves out calendars that are not shown", async (t) => {
  const f = await fixture(t);
  const other = await f.service.createCalendar({ name: "Other", providerType: "local" });
  await f.service.importIcs(file(1), f.own.id);
  await f.service.createEvent({ calendarId: other.id, title: "Secret", startAtUtc: "2031-03-14T09:00:00.000Z", endAtUtc: "2031-03-14T10:00:00.000Z" });
  await f.service.updateCalendar(other.id, { isVisible: false });
  assert.deepEqual(IcsParserSerializer.parseIcs(await f.service.exportIcs()).map((event) => event.title), ["Event 0"]);
});
