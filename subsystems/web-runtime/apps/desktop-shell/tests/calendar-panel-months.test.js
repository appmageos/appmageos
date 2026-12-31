// The calendar in the panel (project/docs/user/desktop/calendar-and-clock.md): other months, weekday names, a day's events, the keyboard.
import test from "node:test";
import assert from "node:assert/strict";
import { calendarMonthModel } from "../src/client/DesktopCalendarModel.js";
import { OsCalendarPanel } from "../src/client/components/overlays/OsCalendarPanel.js";

/** The parts of a page the panel uses: each selector is one node; the grid's buttons come from its markup. */
function panel({ rtl = false, markers = {}, events = [] } = {}) {
  const node = () => ({ dataset: {}, attributes: {}, classes: new Set(), hidden: false, textContent: "", innerHTML: "", isConnected: true,
    setAttribute(name, value) { this.attributes[name] = value; }, removeAttribute(name) { delete this.attributes[name]; delete this[name]; },
    classList: null, replaceChildren() { this.innerHTML = ""; }, focus() { focused = this.dataset.calendarDate; }, closest() { return this; } });
  let focused = null, days = [], markup = "";
  const nodes = Object.fromEntries([".os-calendar-month", ".os-calendar-weekdays", ".os-calendar-day", ".os-calendar-problem"].map(name => [name, node()]));
  const day = (date, extra = "") => { const it = node(); it.dataset.calendarDate = date; it.classList = { toggle: (name, on) => on ? it.classes.add(name) : it.classes.delete(name) }; if (extra.includes("today")) it.classes.add("today"); return it; };
  const grid = nodes[".os-calendar-grid"] = { get innerHTML() { return markup; }, set innerHTML(text) { markup = text; days = [...text.matchAll(/data-calendar-date="([^"]+)" class="([^"]*)"/gu)].map(match => day(match[1], match[2])); }, querySelectorAll: () => days };
  const owner = Object.create(OsCalendarPanel.prototype), calls = [];
  Object.defineProperty(owner, "log", { value: { warn() {} } });
  Object.assign(owner, { active: true, systemTimezone: "UTC", use24h: true, worldClocks: [], appClient: { tx: { currentLanguage: "en" } }, t: (text, values = {}) => Object.entries(values).reduce((out, [key, value]) => out.replace(`{${key}}`, value), text),
    container: { isConnected: true, querySelector: selector => /data-calendar-date="/u.test(selector) ? days.find(item => selector.includes(item.dataset.calendarDate)) : nodes[selector] || null, querySelectorAll: () => [] },
    rpc: async (method, params) => { calls.push([method, params]); return method.endsWith("getMonthMarkers") ? markers : events; } });
  globalThis.getComputedStyle = () => ({ direction: rtl ? "rtl" : "ltr" });
  globalThis.localStorage = { getItem: () => null };
  owner.updateHeaderTime();
  return { owner, nodes, calls, days: () => days, focused: () => focused, press: (key, on) => owner.calendarKey({ key, target: days.find(item => item.dataset.calendarDate === on), preventDefault() {} }), grid };
}
const settled = () => new Promise(resolve => setTimeout(resolve, 5));
const now = calendarMonthModel(new Date(), "UTC");

test("another month is shown with its days, its events are asked for, and today is marked only in its own month", async () => {
  const p = panel();
  const next = new Date(Date.UTC(now.year, now.month, 1)), key = next.toISOString().slice(0, 7);
  assert.equal(p.days().filter(day => day.classes.has("today")).length, 1);
  p.owner.showMonth(1);
  await settled();
  assert.ok(p.days().every(day => day.dataset.calendarDate.startsWith(key)));
  assert.equal(p.days().filter(day => day.classes.has("today")).length, 0);
  assert.match(p.nodes[".os-calendar-month"].textContent, new RegExp(String(next.getUTCFullYear()), "u"));
  assert.deepEqual(p.calls.at(-1), ["CalendarRpc.getMonthMarkers", { year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, timeZone: "UTC" }]);
  assert.deepEqual([p.owner.readAgentState().date, p.owner.readAgentState().month], [now.date, key]);
  p.owner.showMonth(-1);
  assert.equal(p.owner._shownMonth, null, "back in the current month it follows the date again");
});

test("the weekdays are named, from the first weekday chosen in Calendar", () => {
  assert.equal([...panel().nodes[".os-calendar-weekdays"].innerHTML.matchAll(/title="(\w+)"/gu)].map(match => match[1].slice(0, 2)).join(""), "MoTuWeThFrSaSu");
});

test("a selected day lists its events or says that they can't be shown; selecting it again closes the list", async () => {
  const at = `${now.date}T10:00:00Z`;
  const p = panel({ markers: { [now.date]: { count: 1 } }, events: [{ title: "<b>Dentist</b>", allDay: true, startDate: now.date, startAtUtc: at }] });
  const box = p.nodes[".os-calendar-day"];
  assert.equal(box.hidden, true);
  await p.owner.fetchMonthMarkers();
  assert.match(p.days().find(day => day.dataset.calendarDate === now.date).attributes["aria-label"], /Events: 1/u);
  p.owner.selectDay(now.date);
  await settled();
  assert.match(box.innerHTML, /All day<\/b> <span data-i18n-skip>&lt;b&gt;Dentist/u);
  p.owner.selectDay(now.date);
  assert.equal(box.hidden, true);
  const failing = panel(); failing.owner.rpc = async () => { throw new Error("starting"); };
  failing.owner.selectDay(now.date);
  await settled();
  assert.match(failing.nodes[".os-calendar-day"].innerHTML, /can(&#39;|')t be shown right now/u);
});

test("the keyboard moves the day through the months, in the reading direction, with one Tab stop", () => {
  const p = panel();
  p.owner.selectDay("2026-01-31");
  p.press("ArrowRight", "2026-01-31");
  assert.deepEqual([p.owner._selectedDay, p.focused()], ["2026-02-01", "2026-02-01"]);
  p.press("ArrowUp", "2026-02-01");
  assert.equal(p.owner._selectedDay, "2026-01-25");
  p.owner.selectDay("2026-01-31", { toggle: false }); p.press("PageDown", "2026-01-31");
  assert.equal(p.owner._selectedDay, "2026-02-28", "the last day when the month is shorter");
  assert.deepEqual(p.days().filter(day => day.tabIndex === 0).map(day => day.dataset.calendarDate), ["2026-02-28"]);
  const arabic = panel({ rtl: true });
  arabic.owner.selectDay("2026-01-10"); arabic.press("ArrowLeft", "2026-01-10");
  assert.equal(arabic.owner._selectedDay, "2026-01-11");
});
