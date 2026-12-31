// The Calendar widget shows the calendar's events. It read a field nothing ever wrote, so every day said "No events".
import test from "node:test";
import assert from "node:assert/strict";
import { createCanvasFixture } from "./helpers/desktop-canvas-fixture.js";
import { byDay } from "../src/client/components/widgets/CalendarWidgetEvents.js";

const at = (...parts) => new Date(...parts).toISOString();
const EVENTS = [
  { id: "1", title: "Dentist <b>", allDay: false, startAtUtc: at(2026, 11, 23, 9, 30), endAtUtc: at(2026, 11, 23, 10) },
  { id: "2", title: "Holiday", allDay: true, startDate: "2026-12-23", endDate: "2026-12-25", startAtUtc: null, endAtUtc: null }
];
const settle = () => new Promise(resolve => setTimeout(resolve, 5));

function fixture(t, answer) {
  const calls = [], handlers = {};
  const owner = createCanvasFixture({ currentWorkspaceKey: "0,0", appClient: { socket: { on: (name, handler) => { handlers[name] = handler; }, off() {} } } });
  const widget = { id: "cal", type: "calendar", workspace: "0,0", viewYear: 2026, viewMonth: 11, selectedDate: "2026-12-23" };
  owner.layout = { widgets: [widget] };
  owner.t = (text, values) => Object.entries(values || {}).reduce((out, [name, value]) => out.replace(`{${name}}`, value), text);
  owner.isOnCurrentWorkspace = () => true;
  owner.releaseCommandBindings = owner.bindCommand = () => {};
  owner.rpc = async (method, params) => { calls.push([method, params]); return answer(calls.length); };
  const body = { dataset: {}, innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
  owner.element = { querySelector: () => ({ querySelector: () => body }) };
  t.after(() => clearTimeout(owner._calendarChangedTimer));
  const draw = () => { owner.renderCalendarWidget(body, widget, new Date(2026, 11, 23, 12)); return body.innerHTML; };
  const agenda = () => body.innerHTML.slice(body.innerHTML.indexOf("calendar-agenda"));
  return { owner, widget, body, calls, handlers, draw, agenda };
}

test("the chosen day lists its events, and days with events are marked", async (t) => {
  const f = fixture(t, () => EVENTS);
  assert.match(f.draw(), /Loading…/, "not \"No events\" before the answer");
  await settle();
  assert.match(f.agenda(), /All day<\/b> <span data-i18n-skip>Holiday[\s\S]*Dentist &lt;b&gt;/);
  assert.doesNotMatch(f.agenda(), /No events/);
  assert.equal(f.body.innerHTML.match(/has-events/g).length, 3, "the 23rd to the 25th");
  assert.equal(f.calls[0][0], "CalendarRpc.getOccurrences");
  assert.ok(f.calls[0][1].start < at(2026, 11, 1) && f.calls[0][1].end > at(2026, 11, 31, 23, 59));
});

test("another day and month", async (t) => {
  const f = fixture(t, () => EVENTS);
  f.draw(); await settle();
  f.widget.selectedDate = "2026-12-28"; f.draw();
  assert.match(f.agenda(), /No events/);
  assert.equal(f.calls.length, 1, "the month is read once");
  f.widget.viewMonth = 10; f.draw(); await settle();
  assert.equal(f.calls.length, 2);
});

test("a failed read says so, is tried again, and never empties a month already shown", async (t) => {
  const f = fixture(t, (call) => { if (call !== 2) throw new Error("ECONNREFUSED"); return EVENTS; });
  f.draw(); await settle();
  assert.match(f.agenda(), /can(?:&#39;|')t be shown right now/);
  assert.doesNotMatch(f.agenda(), /ECONN|No events/);
  f.owner.calendarEvents.month(2026, 11).failedAt = 0;
  f.body.dataset.renderedCalendar = ""; f.draw(); await settle();
  assert.match(f.agenda(), /Holiday/);
  f.owner.calendarEvents.refresh(); await settle();
  assert.equal(f.calls.length, 3);
  assert.match(f.agenda(), /Holiday/);
});

test("a changed calendar is read again", async (t) => {
  let events = EVENTS;
  const f = fixture(t, () => events);
  f.draw(); await settle();
  events = [];
  f.handlers["calendar-events-changed"]();
  f.handlers["calendar-events-changed"]();
  await new Promise(resolve => setTimeout(resolve, 600));
  assert.equal(f.calls.length, 2, "two reports, one read");
  assert.match(f.agenda(), /No events/);
});

test("many events are summed up, and days are local ones", async (t) => {
  const f = fixture(t, () => Array.from({ length: 7 }, (_, i) => ({ title: `e${i}`, startAtUtc: at(2026, 11, 23, 8 + i), endAtUtc: at(2026, 11, 23, 9 + i) })));
  f.draw(); await settle();
  assert.match(f.agenda(), /e3[\s\S]*3 more/);
  const days = byDay([
    { title: "late", startAtUtc: at(2026, 11, 23, 22), endAtUtc: at(2026, 11, 24, 0) },
    { title: "night", startAtUtc: at(2026, 11, 24, 23), endAtUtc: at(2026, 11, 25, 2) },
    { title: "long", allDay: true, startDate: "2026-01-01", endDate: "2026-12-31" },
    { title: "gone", status: "cancelled", startAtUtc: at(2026, 11, 26), endAtUtc: at(2026, 11, 26, 1) },
    { title: "broken", startAtUtc: "?" }
  ], new Date(2026, 11, 1));
  const titles = day => (days.get(`2026-12-${day}`) || []).map(event => event.title);
  assert.deepEqual([titles(23), titles(24), titles(25), titles(26), titles(31)], [["long", "late"], ["long", "night"], ["long", "night"], ["long"], ["long"]]);
  assert.equal(days.has("2027-01-01"), false);
});
