// Spec: docs/usage.md, "Another calendar" and dragging in the week. The real views, editor, app, service and SQLite; page elements are stand-ins.
import { readFile } from "node:fs/promises";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import UnifiedCalendarService from "../../system-ui-server/src/server/services/UnifiedCalendarService.js";
import { CalendarWeekView } from "../src/client/components/CalendarWeekView.js";
import { EventEditorModal } from "../src/client/components/EventEditorModal.js";
import { OsCalendarApp } from "../src/client/components/OsCalendarApp.js";

const at = (day, hour, minute = 0) => new Date(2031, 2, day, hour, minute).toISOString(); // local, March 2031
const calendars = [{ id: "own", name: "Own", providerType: "local" }, { id: "club", name: "Club", providerType: "local" }, { id: "work", name: "Work", providerType: "google" }];
const lunch = { id: "lunch", calendarId: "own", title: "Lunch", startAtUtc: at(12, 12), endAtUtc: at(12, 13) };
const night = { id: "night", calendarId: "own", title: "Night train", startAtUtc: at(12, 22), endAtUtc: at(13, 6, 30) };
const trip = { id: "trip", calendarId: "own", title: "Trip", allDay: true, startDate: "2031-03-12", endDate: "2031-03-13" };

/** The week as drawn, with columns of 1440 px (a pixel is a minute) and only the handlers the view puts on its elements. */
function week(occurrences) {
  const sent = [];
  const view = new CalendarWeekView({ state: { calendars, occurrences, currentDate: new Date(2031, 2, 12), firstDayOfWeek: 1, use24h: true }, t: (key) => key, run: async (...call) => { sent.push(call); } });
  view.container = { innerHTML: "", querySelectorAll: () => [], querySelector: () => null };
  view.render(view.store.state);
  const html = view.container.innerHTML, elements = { "time-grid-day-column": [], "time-grid-event-card": [], "allday-day-col": [], "allday-event-chip": [], "event-card-resize-handle": [] };
  let column = null, card = null;
  for (const [, names, rest] of html.matchAll(/<div class="([^"]*)"([^>]*)>/gu)) {
    const name = names.split(" ")[0], attributes = Object.fromEntries([...rest.matchAll(/([\w-]+)="([^"]*)"/gu)].map((match) => [match[1], match[2]]));
    if (!elements[name]) continue;
    const element = { attributes, style: {}, getAttribute: (key) => attributes[key] ?? null, setAttribute: (key, value) => { attributes[key] = value; }, getBoundingClientRect: () => ({ top: 0, height: 1440 }), setPointerCapture() {} };
    if (/day-col/u.test(name)) column = element;
    if (name === "time-grid-event-card") card = element;
    const [ownColumn, ownCard] = [column, card];
    element.closest = (selector) => (selector === ".time-grid-event-card" ? ownCard : ownColumn);
    elements[name].push(element);
  }
  view.container.querySelectorAll = (selector) => selector.split(",").flatMap((part) => elements[part.trim().slice(1)] || []);
  view._bindEvents();
  const on = (name, day) => elements[name].find((element) => element.getAttribute("data-date") === day);
  const event = (clientY, more = {}) => ({ clientY, prevented: false, preventDefault() { this.prevented = true; }, stopPropagation() {}, dataTransfer: { setData() {}, getData: () => "" }, ...more });
  return { sent, on, event, cards: elements["time-grid-event-card"], chips: elements["allday-event-chip"], handles: elements["event-card-resize-handle"],
    async drag(what, fromY, to, toY) {
      const over = event(toY), drop = event(toY);
      what.ondragstart?.(event(fromY));
      to.ondragover?.(over); to.ondrop?.(drop);
      await new Promise((done) => setImmediate(done));
      return over.prevented;
    } };
}

test("an event of the week is dropped on another day and hour, by where it was taken, in steps of a quarter", async () => {
  const w = week([lunch]);
  await w.drag(w.cards[0], 750, w.on("time-grid-day-column", "2031-03-14"), 928);
  assert.deepEqual(w.sent, [["calendar.event.update", { eventId: "lunch", allDay: false, start: at(14, 15), end: at(14, 16), scope: "event", acknowledgeRemoteWrite: false, notifyAttendees: "none" }]]);
  const still = week([lunch]);
  await still.drag(still.cards[0], 750, still.on("time-grid-day-column", "2031-03-12"), 753);
  assert.deepEqual(still.sent, [], "put back where it was");
});

test("a night taken in its second column moves as a whole", async () => {
  const w = week([night]);
  await w.drag(w.cards[1], 60, w.on("time-grid-day-column", "2031-03-14"), 120);
  assert.deepEqual([w.sent[0][1].start, w.sent[0][1].end], [at(13, 23), at(14, 7, 30)]);
});

test("a day event moves between days of the strip, and not into the hours", async () => {
  const w = week([trip]);
  assert.equal(await w.drag(w.chips[1], 0, w.on("time-grid-day-column", "2031-03-15"), 600), false);
  await w.drag(w.chips[1], 0, w.on("allday-day-col", "2031-03-15"), 0);
  assert.deepEqual(w.sent.map(([, input]) => [input.start, input.end]), [["2031-03-14", "2031-03-15"]]);
});

test("the lower edge moves the end; a night has it in its last column only", async () => {
  const w = week([lunch]);
  const pull = async (view, y) => { const [handle] = view.handles; handle.onpointerdown(view.event(780, { button: 0, pointerId: 1 })); handle.onpointermove(view.event(y)); handle.onpointerup(view.event(y)); await new Promise((done) => setImmediate(done)); };
  await pull(w, 862);
  assert.deepEqual([w.sent[0][1].start, w.sent[0][1].end], [at(12, 12), at(12, 14, 15)]);
  const short = week([lunch]);
  await pull(short, 600);
  assert.equal(short.sent[0][1].end, at(12, 12, 15), "never before its start");
  assert.equal(week([night]).handles.length, 1);
});

function editor(initial, choose) {
  const element = () => { const children = new Map(); return { innerHTML: "", textContent: "", style: {}, dataset: {}, value: "", querySelector(selector) { if (!children.has(selector)) children.set(selector, element()); return children.get(selector); }, querySelectorAll: () => [], appendChild() {}, remove() {}, setAttribute() {}, getAttribute: () => null, focus() {}, scrollIntoView() {}, addEventListener() {} }; };
  const prior = globalThis.document, root = element(), saved = [];
  globalThis.document = { querySelector: () => null, createElement: () => root, body: { appendChild() {} }, addEventListener() {}, removeEventListener() {} };
  return (async () => {
    try {
      EventEditorModal.show(initial, { state: { calendars }, getDefaultCalendarId: () => "own", t: (key) => key, execute: async (...call) => { saved.push(call); } });
      const set = { "#event-calendar": choose, "#event-start-date": "2031-03-14", "#event-end-date": "2031-03-14", "#event-start-time": "09:00", "#event-end-time": "10:00", "#event-repeat": "none", "#event-reminder": "10" };
      for (const [selector, value] of Object.entries(set)) root.querySelector(selector).value = value;
      await root.querySelector("#event-editor-form").onsubmit({ preventDefault() {} });
      return { input: saved[0][1], stays: /id="event-calendar" disabled/u.test(root.innerHTML) };
    } finally { globalThis.document = prior; }
  })();
}

test("the editor sends another calendar, and says when an event has to stay", async () => {
  assert.deepEqual(await editor({ ...lunch }, "club").then(({ input, stays }) => [input.calendarId, stays]), ["club", false]);
  assert.equal((await editor({ ...lunch }, "own")).input.calendarId, undefined);
  for (const fixed of [{ ...lunch, calendarId: "work" }, { ...lunch, isOccurrence: true, recurringScope: "event" }, { ...lunch, calendarId: "not listed" }]) {
    assert.deepEqual(await editor(fixed, "club").then(({ input, stays }) => [input.calendarId, stays]), [undefined, true]);
  }
  assert.equal((await editor({ ...lunch, isOccurrence: true, recurringScope: "series" }, "club")).input.calendarId, "club");
});

test("an event and a series with its changed day go to another calendar; one of an account stays", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "appmage-move-"));
  const service = new UnifiedCalendarService({ io: { emit() {}, on() {} }, getService: async () => null }, { baseDir: directory }), storage = service.storage;
  t.after(async () => { await storage.db.close(); await rm(directory, { recursive: true, force: true }); });
  await storage.init();
  const [own, club, work] = [await storage.ensureDefaultLocalCalendar(), await storage.createCalendar({ name: "Club", providerType: "local" }), await storage.createCalendar({ name: "Work", providerType: "google", accountId: "a", providerCalendarId: "w" })];
  const series = await service.createEvent({ calendarId: own.id, title: "Choir", startAtUtc: "2031-03-03T18:00:00.000Z", endAtUtc: "2031-03-03T19:00:00.000Z", recurrence: { rrule: ["RRULE:FREQ=WEEKLY;COUNT=4"] } });
  const range = { start: "2031-03-01T00:00:00.000Z", end: "2031-04-01T00:00:00.000Z" };
  const second = (await service.getOccurrences(range))[1];
  const changed = await service.updateEvent(second.occurrenceId, { title: "Concert" }, "event");
  await service.updateEvent(series.id, { calendarId: club.id }, "series");
  assert.deepEqual((await service.getOccurrences({ ...range, calendarIds: [club.id] })).map((event) => event.title), ["Choir", "Concert", "Choir", "Choir"]);
  assert.equal((await service.getOccurrences({ ...range, calendarIds: [own.id] })).length, 0);

  await service.updateEvent(series.id, { calendarId: work.id }, "series");
  const waiting = await storage.db.all("SELECT event_id, calendar_id, operation FROM calendar_mutations ORDER BY rowid");
  assert.deepEqual(waiting.map((row) => [row.event_id, row.calendar_id, row.operation]), [[series.id, work.id, "create"], [changed.id, work.id, "create"]]);
  assert.equal((await storage.getEvent(series.id)).syncState, "pending_create");
  await assert.rejects(service.updateEvent(series.id, { calendarId: own.id }, "series"), /stays in that calendar/u);
  assert.equal((await storage.getEvent(series.id)).calendarId, work.id);
});

test("the keys of the menu wait while an event is written", () => {
  const app = Object.create(OsCalendarApp.prototype), prior = globalThis.document;
  let writing = null;
  globalThis.document = { querySelector: () => writing };
  try {
    app.store = { state: {} };
    assert.equal(app.menuKeysPaused(), false);
    writing = {};
    assert.equal(app.menuKeysPaused(), true);
    writing = null; app.store.state.waiting = {};
    assert.equal(app.menuKeysPaused(), true);
  } finally { globalThis.document = prior; }
});

test("the header says its dates in the person's language, and the arrow keys follow the reading direction", async () => {
  const { CalendarHeader } = await import("../src/client/components/CalendarHeader.js");
  const asked = [], header = Object.assign(Object.create(CalendarHeader.prototype), { store: { state: { firstDayOfWeek: 1 }, appClient: { tx: { currentLanguage: "es" } } }, t: (key, values = {}) => { asked.push(key); return key.replace(/\{(\w+)\}/gu, (_all, name) => values[name]); } });
  const day = new Date(2031, 2, 14, 12);
  assert.match(header._formatHeaderTitle(day, "month"), /marzo/u);
  assert.match(header._formatHeaderTitle(day, "week"), /10.*16.*mar.*2031/u);
  assert.match(header._formatHeaderTitle(day, "agenda"), /14 mar/u);
  assert.deepEqual(asked, ["Agenda from {date}"]);
  const { readFile } = await import("node:fs/promises"), dir = new URL("../src/client/components/", import.meta.url);
  for (const name of ["CalendarAgendaView", "CalendarMonthView", "CalendarWeekView"]) assert.doesNotMatch(await readFile(new URL(`${name}.js`, dir), "utf8"), /border-left|[^-]left: \$/u, name);
});

test("a calendar file opened with Calendar is imported into this computer's calendar, once, also in an open window", async () => {
  const app = Object.create(OsCalendarApp.prototype), said = [], imported = [], read = [];
  Object.assign(app, { log: { error() {} }, t: (key, values) => `${key} ${values?.count ?? ""}`, _showToast: (text) => said.push(text),
    rpc: async (method, params) => { read.push([method, params.filePath]); return { content: "BEGIN:VCALENDAR" }; },
    store: { opened: async () => {}, state: { calendars: [{ id: "work", providerType: "google", accessRole: "owner" }, { id: "own", providerType: "local", accessRole: "owner" }] }, importFile: async (input) => { imported.push(input); return { count: 2 }; } } });
  await app.openCalendarFile("/home/ada/a.ics");
  await app.openCalendarFile("/home/ada/a.ics");
  await app.openCalendarFile("/home/ada/notes.txt");
  assert.deepEqual(read, [["FileManagerRpc.readFile", "/home/ada/a.ics"]]);
  assert.deepEqual([imported.map(({ calendarId, acknowledgeRemoteWrite }) => [calendarId, acknowledgeRemoteWrite]), said], [[["own", false]], ["Events imported: {count} 2"]]);
  // The launched file comes as `launchIntent.file`; a window that is open is told by app:open-tab with `filePath`.
  const source = await readFile(new URL("../src/client/components/OsCalendarApp.js", import.meta.url), "utf8");
  assert.match(source, /this\.launchIntent\.file/u);
  assert.match(source, /data\.filePath\) await this\.openCalendarFile/u);
});
