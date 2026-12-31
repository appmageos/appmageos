// Spec: docs/usage.md, "Settings for new events", "What is read from an .ics file" and the event card. The window's own components over the real store, model and commands.
process.env.TZ = "America/New_York"; // west of UTC, where a date read as UTC is the day before
import test from "node:test";
import assert from "node:assert/strict";
import { CalendarStateStore, newEventMinutes } from "../src/client/CalendarStateStore.js";
import { CalendarAgendaView } from "../src/client/components/CalendarAgendaView.js";
import { CalendarHeader } from "../src/client/components/CalendarHeader.js";
import { CalendarMonthView } from "../src/client/components/CalendarMonthView.js";
import { CalendarSettingsModal } from "../src/client/components/CalendarSettingsModal.js";
import { CalendarSidebar } from "../src/client/components/CalendarSidebar.js";
import { CalendarWeekView } from "../src/client/components/CalendarWeekView.js";
import { EventDetailModal } from "../src/client/components/EventDetailModal.js";
import { EventEditorModal, reminderChoice } from "../src/client/components/EventEditorModal.js";
import { EventQuickCreatePopover } from "../src/client/components/EventQuickCreatePopover.js";
import { IcsImportExportModal, importedText } from "../src/client/components/IcsImportExportModal.js";
import { calendarComponent, destroyCalendarComponent } from "./helpers/calendar-component-fixture.js";

const CALENDARS = [{ id: "mine", name: "Mine", providerType: "local", capabilities: { create: true } }, { id: "read", name: "Holidays", providerType: "caldav", capabilities: { create: false } },
  { id: "dav", name: "Team", providerType: "caldav", capabilities: { create: true } }, { id: "gone", name: "Old", providerType: "local", isVisible: false }];

/** An element that keeps what is written to it; each selector has one child, `lists` gives the ones a selector finds several of. */
function element(lists = {}) {
  const children = new Map(), listeners = {};
  return { innerHTML: "", textContent: "", style: {}, dataset: {}, value: "", listeners,
    querySelector(selector) { if (!children.has(selector)) children.set(selector, element()); return children.get(selector); },
    querySelectorAll(selector) { return lists[selector] || []; }, addEventListener(name, run) { listeners[name] = run; }, removeEventListener() {}, appendChild() {}, removeChild() {}, remove() { this.removed = true; }, click() {},
    setAttribute(name, value) { this[name] = value; }, getAttribute(name) { return this[name] ?? null; }, focus() {}, contains: () => false, classList: { add() {}, remove() {}, toggle() {}, contains: () => false } };
}

/** The page and its storage for one test; `made` holds the elements the window created, `lists` what they find. */
async function page(run, { lists, saved = {} } = {}) {
  const prior = { document: globalThis.document, window: globalThis.window, localStorage: globalThis.localStorage }, made = [], kept = new Map(Object.entries(saved));
  globalThis.localStorage = { getItem: (key) => kept.get(key) ?? null, setItem: (key, value) => kept.set(key, value) };
  globalThis.document = { querySelector: () => null, createElement: () => { const item = element(lists); made.push(item); return item; }, body: element(), addEventListener() {}, removeEventListener() {}, documentElement: { lang: "en" } };
  globalThis.window = { Logger: class { info() {} warn() {} error() {} debug() {} }, addEventListener() {}, removeEventListener() {} };
  const calls = [], events = new Map();
  const store = new CalendarStateStore({ t: (key, params) => key.replace(/\{(\w+)\}/gu, (_all, name) => params?.[name]), rpc: async (method, params) => {
    calls.push([method, params]);
    if (method === "CalendarRpc.listCalendars") return CALENDARS;
    if (method === "CalendarRpc.createEvent") { const event = { id: `e${events.size}`, ...params }; events.set(event.id, event); return event; }
    if (method === "CalendarRpc.getEvent") return events.get(params.eventId);
    return [];
  } });
  store.state = { ...store.state, calendars: CALENDARS, loaded: true };
  const app = calendarComponent(store);
  store.setExecutor((id, input) => app.executeCommand(id, input));
  try { return await run({ app, store, made, calls, kept }); } finally { destroyCalendarComponent(app); store.dispose(); Object.assign(globalThis, prior); }
}
const created = (calls) => calls.filter(([method]) => method === "CalendarRpc.createEvent").map(([, params]) => params);
const run = (app, id, input) => app.commands.execute(id, input);

test("the length and the reminder of new events are what the settings say, everywhere an event starts", () => page(async ({ app, store, made, calls, kept }) => {
  assert.deepEqual([newEventMinutes(store.state), store.state.defaultReminderMinutes], [60, 10]);
  CalendarSettingsModal.show(store);
  const dialog = made.at(-1);
  assert.match(dialog.innerHTML, /<option value="60" selected data-i18n="60 minutes">/u, "the dialog shows what holds now");
  assert.match(dialog.innerHTML, /<option value="10" selected data-i18n="10 minutes before">/u);
  for (const [id, value] of [["default-calendar", "mine"], ["default-view", "month"], ["first-day", "1"], ["time-format", "24"], ["default-duration", "30"], ["default-reminder", "15"]]) dialog.querySelector(`#setting-${id}`).value = value;
  dialog.querySelector("#calendar-settings-form").onsubmit({ preventDefault() {} });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual([dialog.removed, newEventMinutes(store.state), store.state.defaultReminderMinutes], [true, 30, 15]);
  assert.deepEqual([kept.get("appmage.calendar.defaultDurationMinutes"), kept.get("appmage.calendar.defaultReminderMinutes")], ["30", "15"]);

  EventQuickCreatePopover.show({ startDate: "2031-03-14" }, store);
  made.at(-1).querySelector("#quick-title-input").value = "Dentist";
  await made.at(-1).querySelector("#btn-quick-save").onclick();
  const [quick] = created(calls);
  assert.deepEqual([quick.startAtUtc, quick.endAtUtc, quick.reminders.map((item) => item.minutesBefore)], ["2031-03-14T13:00:00.000Z", "2031-03-14T13:30:00.000Z", [15]]);
  EventEditorModal.show({ startDate: "2031-03-14" }, store);
  assert.match(made.at(-1).innerHTML, /<option value="15" selected data-i18n="15 minutes before">/u);

  const cell = Object.assign(element(), { "data-date": "2031-03-14" }), asked = [];
  const month = new CalendarMonthView(store, { onQuickCreate: (data) => asked.push(data) });
  month.container = element({ ".month-grid-cell": [cell] }); month._bindEvents();
  cell.onclick({ target: { closest: () => null } });
  assert.equal(Date.parse(asked[0].endAtUtc) - Date.parse(asked[0].startAtUtc), 30 * 60_000);
}));

test("calendar.settings.set changes both, and calendar.event.create gives the reminder unless another or none is asked for", () => page(async ({ app, store, calls }) => {
  await run(app, "calendar.settings.set", { defaultDurationMinutes: 45, defaultReminderMinutes: 20 });
  const at = { start: "2031-03-14T09:00:00Z", end: "2031-03-14T10:00:00Z", calendarId: "mine" };
  await run(app, "calendar.event.create", { title: "Usual", ...at });
  await run(app, "calendar.event.create", { title: "Other", ...at, reminderMinutes: 5 });
  await run(app, "calendar.event.create", { title: "None", ...at, noReminder: true });
  await run(app, "calendar.event.create", { title: "Day", allDay: true, start: "2031-03-14", end: "2031-03-14", calendarId: "mine" });
  await run(app, "calendar.settings.set", { noDefaultReminder: true });
  await run(app, "calendar.event.create", { title: "After", ...at });
  assert.deepEqual(created(calls).map((event) => event.reminders?.map((item) => item.minutesBefore) ?? null), [[20], [5], [], null, null]);
  await assert.rejects(run(app, "calendar.settings.set", { noDefaultReminder: true, defaultReminderMinutes: 5 }), { code: "INVALID_COMMAND_INPUT" });
  assert.deepEqual([reminderChoice({}, null), reminderChoice({}, 20), reminderChoice({}, 30)], ["none", "default", "30"]);
}));

test("settings a page can't use fall back to an hour and 10 minutes", () => page(({ store }) => {
  assert.deepEqual([newEventMinutes(store.state), store.state.defaultReminderMinutes], [60, 10]);
}, { saved: { "appmage.calendar.defaultDurationMinutes": "soon", "appmage.calendar.defaultReminderMinutes": "-4" } }));

test("an event without a title is shown in every view", () => page(({ store }) => {
  const event = { id: "a", occurrenceId: "a", calendarId: "mine", title: "", allDay: false, startAtUtc: "2031-03-14T13:00:00.000Z", endAtUtc: "2031-03-14T14:00:00.000Z", attendees: [{ email: "a@example.org" }, { email: "b@example.org" }] };
  store.state = { ...store.state, currentDate: new Date(2031, 2, 14, 12), occurrences: [event], visibleCalendarIds: new Set(["mine"]) };
  for (const View of [CalendarMonthView, CalendarWeekView, CalendarAgendaView]) {
    const view = new View(store), host = element();
    view.mount(host);
    assert.match(host.innerHTML, /\(Untitled\)/u, View.name);
    if (View === CalendarAgendaView) assert.match(host.innerHTML, /Guests: 2/u);
  }
}));

test("a day is that day west of UTC too: in a quick event and in the search results", () => page(({ store, made }) => {
  EventQuickCreatePopover.show({ startDate: "2031-03-14" }, store);
  assert.match(made.at(-1).innerHTML, /Mar 14/u);
  assert.match(made.at(-1).innerHTML, /09:00/u);
  const header = new CalendarHeader(store), host = element();
  header.mount(host);
  header.render({ ...store.state, searchQuery: "x", searchResults: [{ id: "a", title: "Holiday", allDay: true, startDate: "2031-03-14" }] });
  assert.match(host.querySelector("#calendar-search-dropdown").innerHTML, /Mar 14/u);
  header.destroy();
}));

test("only calendars that take new events are offered for one, and each says where it is", () => page(({ store, made }) => {
  const offered = (html) => CALENDARS.filter(({ id }) => html.includes(`value="${id}"`)).map(({ id }) => id);
  EventQuickCreatePopover.show({ startDate: "2031-03-14" }, store);
  assert.deepEqual(offered(made.at(-1).innerHTML), ["mine", "dav"]);
  IcsImportExportModal.show(store);
  assert.deepEqual(offered(made.at(-1).innerHTML.split("export-source-calendar")[0]), ["mine", "dav"]);
  CalendarSettingsModal.show(store);
  assert.match(made.at(-1).innerHTML, /Mine \(This computer\)[\s\S]*Team \(Online\)/u);
}));

test("Email All and the envelope open Mail with the guests and the title; a link that doesn't open says so", async () => {
  const guest = Object.assign(element(), { "data-email": "ann+x@example.org" });
  await page(async ({ store, made }) => {
    const opened = [], notices = [];
    let fails = false;
    const calendar = { state: { ...store.state }, t: store.t.bind(store), rpc: async (method, params) => { if (fails) throw new Error("No app"); opened.push([method, params.url]); } };
    EventDetailModal.show({ id: "a", calendarId: "mine", title: "Plan & talk", allDay: true, startDate: "2031-03-14", conference: { joinUrl: "https://meet.example.org/x" },
      attendees: [{ email: "me@example.org", isSelf: true, responseStatus: "accepted" }, { email: "ann+x@example.org", displayName: "Ann", responseStatus: "needs_action" }, { email: "bo@example.org", responseStatus: "tentative" }] }, calendar, { onNotice: (text) => notices.push(text) });
    const card = made.at(-1), settled = () => new Promise((resolve) => setTimeout(resolve, 0));
    assert.match(card.innerHTML, /Guests: 3/u);
    assert.match(card.innerHTML, /No answer yet[\s\S]*Maybe/u);
    assert.doesNotMatch(card.innerHTML, /needs_action|tentative</u);
    card.querySelector("#btn-email-all-guests").onclick(); guest.onclick();
    await settled();
    assert.deepEqual(opened, [["DesktopAppRegistryRpc.openUrl", "mailto:ann%2Bx%40example.org,bo%40example.org?subject=Plan%20%26%20talk"], ["DesktopAppRegistryRpc.openUrl", "mailto:ann%2Bx%40example.org?subject=Plan%20%26%20talk"]]);
    fails = true;
    card.querySelector("#btn-join-meet").onclick();
    await settled();
    assert.deepEqual(notices, ["The link could not be opened. Try again."]);
  }, { lists: { ".btn-email-guest": [guest] } });
});

test("the import says what was left out, and the small month names its days in the language", () => page(({ store }) => {
  const t = (key, params) => key.replace("{count}", params?.count);
  assert.equal(importedText({ count: 2, withoutTime: 1 }, t), "Events imported: 2 · Left out, because the file gives them no day: 1");
  assert.equal(importedText({ count: 0, withoutTime: 0 }, t), "No events imported from calendar file");
  store.appClient.tx = { currentLanguage: "es" };
  const days = [...new CalendarSidebar(store)._renderMiniMonth(new Date(2031, 2, 14), 1).split("mini-weekdays-row")[1].split("</div>")[0].matchAll(/<span>(.*?)<\/span>/gu)].map(([, day]) => day);
  assert.deepEqual(days, ["L", "M", "X", "J", "V", "S", "D"]);
}));
