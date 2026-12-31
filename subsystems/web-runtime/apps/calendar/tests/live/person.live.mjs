// Calendar's other jobs by a person's hands: own calendars, views and dates, settings, an invitation, a file. In a
// calendar of this run, next month; it is taken away again, and the view and the settings are put back.
// Changes an account refused, changes in two places and questions about a whole calendar need an online account; a
// person's part of them is in everyday.live.mjs, where there is a test server.
// Run: just test-apps-live --instance <n> --app org.appmage.Calendar
import assert from "node:assert/strict";
import { LiveApp } from "./live-app.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Calendar", name: "Calendar" });
const rpc = (method, input = {}) => app.rpc(`CalendarRpc.${method}`, input);
const word = `Live${Date.now().toString(36)}`, NAME = `${word} home`, AGAIN = `${word} club`, TITLE = `Plan ${word}`;
const now = new Date(), at = (day, hour = 0) => new Date(now.getFullYear(), now.getMonth() + 1, day, hour);
const two = (n) => String(n).padStart(2, "0"), date = (d) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
const mine = async () => (await rpc("listCalendars")).filter((item) => item.name.startsWith(word));
const state = async () => { const read = await app.assistant("app.state.read", { id: "calendar.state", input: {} }); return read.value ?? read; };
const is = (test, what) => app.until(async () => { const seen = await state(); return test(seen) && seen; }, what);
const click = (selector, words) => ({ action: "click", selector, ...(words ? { words } : {}) });
const type = (selector, value) => ({ action: "type", selector, value });
const wait = (selector, to = "visible") => ({ action: "wait", selector, state: to, timeout: 15_000 });
const press = (key, more = {}) => app.person([{ action: "key", selector: "body", key, ...more }]);
const menu = async (words) => { await app.person([click(".oas-menu-button")]); await app.overlay([click(".os-context-menu .menu-item-left", words)]); };
const answer = (which) => app.overlay([click(`.oud-actions [data-action="${which}"]`)]);
const go = (direction) => click(`[data-command="calendar.navigate"][data-command-input*="${direction}"]`);
const box = (id) => `.calendar-visibility-checkbox[data-cal-id="${id}"]`, pencil = (id) => `[data-change-calendar="${id}"]`, chip = (id) => `[data-event-id=${JSON.stringify(id)}]`;
const refused = (method, input) => assert.rejects(rpc(method, input), `${method} took ${JSON.stringify(input)}`);
const page = async () => (await app.person([{ action: "eval", code: "return document.body.innerText;" }]))[0];
let calendar, event, was;
app.cleanup(async () => { for (const { id } of await mine()) await rpc("deleteCalendar", { calendarId: id }); });
app.whileOpen(async () => { if (was && app.target) await app.assistant("calendar.settings.set", { view: was.view, firstDayOfWeek: was.firstDayOfWeek, use24h: was.use24h }); });

try {
  await app.test("Make a calendar, give it another name and color", { job: ["list-calendars", "create-calendar", "read-calendar", "change-calendar"], way: "person" }, async () => {
    await app.openFromLauncher();
    was = await state();
    await app.person([click("#btn-add-calendar"), type("#input-cal-name", NAME), click('.color-swatch-opt[data-color="#10b981"]'), click("#btn-submit-add-cal"), wait("#add-calendar-form", "absent")]);
    [calendar] = await app.until(async () => { const found = await mine(); return found.length === 1 && found; }, "The calendar was not made");
    assert.deepEqual([calendar.name, calendar.color], [NAME, "#10b981"]);
    await app.person([click(pencil(calendar.id)), type("#input-cal-name", AGAIN), click('.color-swatch-opt[data-color="#ef4444"]'), click("#btn-submit-add-cal"), wait("#add-calendar-form", "absent")]);
    await app.until(async () => { const seen = await rpc("getCalendar", { calendarId: calendar.id }); return seen.name === AGAIN && seen.color === "#ef4444"; }, "Name and color are the old ones");
    await app.person([wait(`.calendar-name-label[title="${AGAIN}"]`)]);
  });
  ({ id: event } = await rpc("createEvent", { calendarId: calendar.id, title: TITLE, location: "Room 4", startAtUtc: at(15, 9).toISOString(), endAtUtc: at(15, 10).toISOString(), attendees: [{ email: `${word.toLowerCase()}@people.test` }], reminders: [], notifyAttendees: "none" }));

  await app.test("Month, week, day, list; next, back, today, a day in the small month", { job: ["set-view", "navigate", "set-date", "read-events-of-a-time", "read-upcoming", "read-month-markers"], way: "person" }, async () => {
    await press("m");
    await is((seen) => seen.view === "month", "The month is not shown");
    await app.person([go("today"), go("next"), wait(chip(event)), go("previous")]);
    await is((seen) => seen.date.slice(0, 7) === date(now).slice(0, 7), "This month is not shown");
    await app.person([wait(chip(event), "absent"), click("#mini-next"), click('.mini-day[data-day="15"]')]);
    await is((seen) => seen.date === date(at(15)), "The day of the small month is not shown");
    for (const [key, view] of [["w", "week"], ["d", "day"], ["a", "agenda"]]) { await press(key); await is((seen) => seen.view === view, `${view} is not shown`); await app.person([wait(chip(event))]); }
    await menu("Month View");
    await is((seen) => seen.view === "month", "The menu does not show the month");
  });
  await app.test("Hide a calendar and show it again", { job: "set-visibility", way: "person" }, async () => {
    await app.person([wait(chip(event)), click(box(calendar.id)), wait(chip(event), "absent"), click(box(calendar.id)), wait(chip(event))]);
  });
  await app.test("Open an event, read it, and say no to it", { job: ["select-event", "read-event", "answer-local-invitation", "read-free-busy"], way: "person" }, async () => {
    await app.person([click(chip(event)), wait("#btn-detail-edit")]);
    const text = await page();
    for (const part of [TITLE, "Room 4"]) assert.ok(text.includes(part), `${part} is not shown`);
    await app.person([click("#btn-rsvp-no")]);
    await app.until(async () => (await rpc("getEvent", { eventId: event })).userResponse === "declined", "The answer was not kept");
    assert.deepEqual((await rpc("getFreeBusy", { start: at(1).toISOString(), end: at(28).toISOString(), calendarIds: [calendar.id] })).busy, []);
  });
  await app.test("The first day of the week and the clock", { job: "set-settings", way: "person" }, async () => {
    const first = 1 - was.firstDayOfWeek;
    await press(",", { ctrl: true });
    await app.person([{ action: "select", selector: "#setting-first-day", value: String(first) }, click("#btn-settings-save"), wait("#calendar-settings-form", "absent")]);
    await is((seen) => seen.firstDayOfWeek === first, "The first day is the old one");
  });
  await app.test("The calendar as a file", { job: "export-ics", way: "person" }, async () => {
    await menu("Import / Export (.ics)");
    await app.person([click('.ics-tab-toggle[data-tab="export"]'), { action: "select", selector: "#export-source-calendar", value: calendar.id }, click("#btn-do-export")]);
    // It closes by itself after a good export only.
    await app.person([wait("#btn-close-ics-modal", "absent")]);
  });

  await app.test("What isn't there or isn't possible is refused, and nothing changes", { job: ["create-calendar", "list-calendars", "read-calendar", "change-calendar", "set-visibility", "set-view", "set-date", "navigate", "set-settings", "read-event", "select-event", "read-events-of-a-time", "read-upcoming", "read-month-markers", "read-meetings-of-a-contact", "read-meetings-of-contacts", "read-free-busy", "answer-local-invitation", "export-ics", "read-refused-changes", "retry-uploads", "read-conflicts", "read-sync-questions", "answer-sync-question", "delete-calendar"], way: "failure" }, async () => {
    const picture = async () => { const { view, firstDayOfWeek, use24h } = await state(); return JSON.stringify([await mine(), await rpc("getEvent", { eventId: event }), view, firstDayOfWeek, use24h]); };
    const before = await picture();
    for (const [command, input] of [["calendar.calendar.create", { name: " " }], ["calendar.calendar.update", { calendarId: calendar.id, color: "red" }], ["calendar.calendar.delete", { calendarId: "none" }], ["calendar.visibility.set", { calendarId: "none", visible: false }], ["calendar.view.set", { view: "year" }], ["calendar.date.set", { date: "2031-13-99" }],
      ["calendar.navigate", { direction: "sideways" }], ["calendar.settings.set", { firstDayOfWeek: 5 }], ["calendar.event.read", { eventId: "none" }], ["calendar.event.select", { eventId: "none" }], ["calendar.ics.export", { calendarId: "none" }], ["calendar.uploads.retry", { more: 1 }]]) await assert.rejects(app.assistant(command, input), `${command} took ${JSON.stringify(input)}`);
    for (const [method, input] of [["listCalendars", "x"], ["getCalendar", {}], ["getOccurrences", { calendarIds: "all" }], ["getUpcoming", { limit: "many" }], ["getMonthMarkers", { year: "x" }], ["getUpcomingForContact", {}], ["getUpcomingForContacts", { contactIds: "all" }], ["getFreeBusy", { calendarIds: 4 }],
      ["respondToEvent", { eventId: event, response: "perhaps" }], ["answerSyncQuestion", { calendarId: calendar.id, choice: "delete-here" }]]) await refused(method, input);
    assert.equal(await picture(), before);
  });

  await app.test("Closed and opened again, everything is there and works", { job: ["list-calendars", "create-calendar", "read-calendar", "change-calendar", "set-visibility", "set-view", "set-date", "navigate", "set-settings", "read-event", "select-event", "read-events-of-a-time", "read-upcoming", "read-month-markers", "answer-local-invitation", "read-free-busy", "export-ics", "delete-calendar"], way: "reopen" }, async () => {
    const { firstDayOfWeek } = await state();
    await app.close();
    await app.openFromLauncher();
    assert.equal((await state()).firstDayOfWeek, firstDayOfWeek, "the setting is remembered");
    await press("m");
    await app.person([go("today"), go("next"), wait(chip(event)), click(chip(event)), wait("#btn-detail-edit"), click("#btn-rsvp-yes")]);
    await app.until(async () => (await rpc("getEvent", { eventId: event })).userResponse === "accepted", "The answer was not kept");
    await app.person([click(box(calendar.id)), wait(chip(event), "absent"), click(box(calendar.id)), wait(chip(event))]);
    await press(",", { ctrl: true });
    await app.person([{ action: "select", selector: "#setting-first-day", value: String(was.firstDayOfWeek) }, click("#btn-settings-save"), wait("#calendar-settings-form", "absent")]);
    await menu("Import / Export (.ics)");
    await app.person([click('.ics-tab-toggle[data-tab="export"]'), { action: "select", selector: "#export-source-calendar", value: calendar.id }, click("#btn-do-export"), wait("#btn-close-ics-modal", "absent")]);
    await app.person([click("#btn-add-calendar"), type("#input-cal-name", `${word} short`), click("#btn-submit-add-cal"), wait("#add-calendar-form", "absent")]);
    const { id } = await app.until(async () => (await mine()).find((item) => item.name === `${word} short`), "The calendar was not made");
    await app.person([click(pencil(id)), click("#btn-delete-calendar")]);
    await answer("confirm");
    await app.until(async () => (await mine()).length === 1, "The calendar is still there");
  });
  await app.test("Delete the calendar: no, then yes, and its events are gone", { job: "delete-calendar", way: "person" }, async () => {
    await app.person([click(pencil(calendar.id)), click("#btn-delete-calendar")]);
    await answer("cancel");
    assert.equal((await mine()).length, 1, "it went although the answer was no");
    await app.person([click(pencil(calendar.id)), click("#btn-delete-calendar")]);
    await answer("confirm");
    await app.until(async () => !(await mine()).length, "The calendar is still there");
    assert.equal(await rpc("getEvent", { eventId: event }), null);
  });
} finally { await app.finish(); }
