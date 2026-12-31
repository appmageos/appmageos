// Calendar, the everyday jobs as a person does them: add, change, find and delete an event, one day of a
// repeating one, a reminder, an .ics file, and an online account: the same on both sides, changed in two
// places, invitations from one account to another. Each job is also done the Assistant's way, has a failure
// case and is checked at the calendar service, in the account or in the notification list, not in the window.
// Events carry the word of this run and are in a calendar of its own, next month. The accounts are on a server
// of our own in a container on this machine (dav-server.mjs) that can't send mail; other accounts are never
// synchronized.
// Run: just test-apps-live --instance <n> --app org.appmage.Calendar
import assert from "node:assert/strict";
import { chown, lstat, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { LiveApp } from "./live-app.mjs";
import { leftOver, startDavServer } from "./dav-server.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Calendar", name: "Calendar" });
const word = `Live${Date.now().toString(36)}`;
const named = (what) => `${what} ${word}`;
const EDITOR = "#event-editor-form";
const two = (number) => String(number).padStart(2, "0");
const now = new Date();
/** A day of next month at a time of this computer. Each job has days of its own, so that every event has room in the month. */
const at = (day, hour = 0, minute = 0) => new Date(now.getFullYear(), now.getMonth() + 1, day, hour, minute);
const date = (moment) => `${moment.getFullYear()}-${two(moment.getMonth() + 1)}-${two(moment.getDate())}`;
const time = (moment) => `${two(moment.getHours())}:${two(moment.getMinutes())}`;
const iso = (moment) => moment.toISOString();
const same = (value, moment, what) => assert.equal(new Date(value).toISOString(), moment.toISOString(), what);

const mine = async () => app.rpc("CalendarRpc.searchEvents", { query: word, limit: 200, includeHidden: true });
/** The one event of that title in the service, or null; two of them are a fault of their own. */
const stored = async (title) => {
  const found = (await mine()).filter((item) => item.title === title);
  assert.ok(found.length < 2, `${title} is there ${found.length} times`);
  return found[0] ? app.rpc("CalendarRpc.getEvent", { eventId: found[0].id }) : null;
};
/** The days of next month on which events of this run stand, as the service works them out. */
const days = async (title) => (await app.rpc("CalendarRpc.getOccurrences", { start: iso(at(1)), end: iso(new Date(now.getFullYear(), now.getMonth() + 2, 1)), includeHidden: true }))
  .filter((item) => item.title === title).sort((a, b) => (a.startAtUtc < b.startAtUtc ? -1 : 1));
const idOf = (occurrence) => occurrence.occurrenceId || occurrence.id;
const notices = async () => (await app.rpc("NotificationRpc.list")).filter((item) => String(item.title).includes(word));
const eventually = (probe, what, ms) => app.until(probe, what, ms);

const click = (selector) => ({ action: "click", selector });
const type = (selector, value) => ({ action: "type", selector, value });
const select = (selector, value) => ({ action: "select", selector, value });
const wait = (selector, state = "visible") => ({ action: "wait", selector, state });
const answer = async (action) => app.overlay([wait(`.oud-actions [data-action="${action}"]`), click(`.oud-actions [data-action="${action}"]`)]);
const from = (start, end) => [type("#event-start-date", date(start)), type("#event-start-time", time(start)), type("#event-end-date", date(end)), type("#event-end-time", time(end))];
const newEvent = (title, start, end, steps = [], calendarId = calendar.id) => app.person([click("#btn-sidebar-new-event"), wait(EDITOR), type("#event-title", title), select("#event-calendar", calendarId), ...from(start, end), ...steps, click("#btn-editor-save")]);
const saved = () => app.person([{ ...wait(EDITOR, "absent"), timeout: 20_000 }]);
/** Only a narrow window hides the search field behind a button. */
const search = async (text) => {
  const [hidden] = await app.person([{ action: "eval", code: 'return Boolean([...document.querySelectorAll(".oas-tb-search-toggle")].find((e) => e.getClientRects().length && getComputedStyle(e).visibility !== "hidden"));' }]);
  return app.person([...(hidden ? [click(".oas-tb-search-toggle")] : []), type(".oas-tb-search-input", text), { action: "sleep", ms: 1000 }]);
};
const key = (name) => ({ action: "key", selector: ".oas-tb-search-input", key: name });
const go = (direction) => click(`[data-command="calendar.navigate"][data-command-input*="${direction}"]`);
/** Goes to next month with the buttons of the title bar and opens the event, on the day that is meant. */
const open = async (title, occurrence) => {
  const chip = `.calendar-event-chip[data-event-id=${JSON.stringify(occurrence ? idOf(occurrence) : (await stored(title)).id)}]`;
  await app.person([go("today"), { action: "sleep", ms: 500 }, go("next"), { ...wait(chip), timeout: 15_000 }, click(chip), wait("#btn-detail-edit")]);
};
const edit = async (title, steps) => { await open(title); await app.person([click("#btn-detail-edit"), wait(EDITOR), ...steps, click("#btn-editor-save")]); };
const byAssistant = (title, start, end, more = {}) => app.assistant("calendar.event.create", { calendarId: calendar.id, title, start: iso(start), end: iso(end), ...more });

const calendar = await app.rpc("CalendarRpc.createCalendar", { name: named("Test") });
app.cleanup(async () => {
  await app.rpc("CalendarRpc.deleteCalendar", { calendarId: calendar.id });
  // An opened .ics file goes into the person's own calendar.
  for (const { id, isRecurringMaster } of await mine()) await app.rpc("CalendarRpc.deleteEvent", { eventId: id, scope: isRecurringMaster ? "series" : "event", notifyAttendees: "all" }); // our server is gone and never sent mail
  assert.equal((await mine()).length, 0, "events of this run are left");
  for (const { id } of await notices()) await app.rpc("NotificationRpc.dismiss", { id });
});
const { home } = await app.rpc("FileManagerRpc.getUserDirectories");
const owner = await lstat(home);
const folder = await mkdtemp(path.join(home, "appmage-live-calendar-"));
await chown(folder, owner.uid, owner.gid);
app.cleanup(() => rm(folder, { recursive: true, force: true }));
const file = async (name, text) => { const where = path.join(folder, name); await writeFile(where, text); await chown(where, owner.uid, owner.gid); return where; };
const stamp = (moment) => iso(moment).replace(/[-:]|\.\d+/gu, "");
const ics = (...events) => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Another program//EN", ...events.flat(), "END:VCALENDAR"];
const vevent = (uid, title, start, end, ...more) => ["BEGIN:VEVENT", `UID:${uid}-${word}`, `DTSTAMP:${stamp(now)}`, `DTSTART:${stamp(start)}`, `DTEND:${stamp(end)}`, `SUMMARY:${title}`, ...more, "END:VEVENT"];
let viewBefore = null;

try {
  // --- Add -------------------------------------------------------------------------------------------------------------
  await app.test("New event with time, place and notes", { job: "create-event", way: "person" }, async () => {
    await app.openFromLauncher();
    viewBefore = (await app.assistant("app.state.read", { id: "calendar.state", input: {} }))?.view ?? null;
    await app.person([{ action: "key", selector: "body", key: "m" }, wait(".calendar-month-view")]);
    await newEvent(named("Dentist"), at(3, 14, 30), at(3, 15, 15), [type("#event-location", "Ringstrasse 1"), type("#event-desc", "Bring the card")]);
    await saved();
    const event = await eventually(() => stored(named("Dentist")), "The event is not in the service");
    assert.equal(event.calendarId, calendar.id);
    same(event.startAtUtc, at(3, 14, 30), "it starts when it was typed");
    same(event.endAtUtc, at(3, 15, 15), "it ends when it was typed");
    assert.deepEqual([event.location, event.description], ["Ringstrasse 1", "Bring the card"]);
  });
  await app.test("New event by the Assistant is the same", { job: "create-event", way: "assistant" }, async () => {
    await byAssistant(named("Hairdresser"), at(4, 14, 30), at(4, 15, 15), { location: "Ringstrasse 2" });
    const [first, second] = [await stored(named("Dentist")), await stored(named("Hairdresser"))];
    same(second.startAtUtc, at(4, 14, 30));
    assert.deepEqual([second.calendarId, second.allDay, second.startTimezone], [first.calendarId, first.allDay, first.startTimezone], "it is kept the same way");
  });
  await app.test("An end before the start is said in the dialog and nothing is saved", { job: "create-event", way: "failure" }, async () => {
    await newEvent(named("Backwards"), at(5, 15, 0), at(5, 14, 0));
    const [, , title] = await app.person([wait("#event-time-error"), wait(EDITOR), { action: "eval", code: 'return document.querySelector("#event-title").value;' }]);
    assert.equal(title, named("Backwards"), "what was typed stays");
    await app.person([click("#btn-editor-cancel"), wait(EDITOR, "absent")]);
    assert.equal(await stored(named("Backwards")), null);
  });

  // --- Change ----------------------------------------------------------------------------------------------------------
  await app.test("Move an event to another day and time", { job: "update-event", way: "person" }, async () => {
    const before = await stored(named("Dentist"));
    await edit(named("Dentist"), from(at(6, 9, 0), at(6, 9, 45)));
    await saved();
    const event = await eventually(async () => { const found = await stored(named("Dentist")); return found.startAtUtc !== before.startAtUtc && found; }, "The new time is not in the service");
    same(event.startAtUtc, at(6, 9, 0));
    same(event.endAtUtc, at(6, 9, 45));
    assert.deepEqual([event.id, event.location, event.description], [before.id, before.location, before.description], "the rest stays");
  });
  await app.test("Change by the Assistant gives the same", { job: "update-event", way: "assistant" }, async () => {
    const before = await stored(named("Hairdresser"));
    await app.assistant("calendar.event.update", { eventId: before.id, start: iso(at(7, 9, 0)), end: iso(at(7, 9, 45)) });
    const event = await stored(named("Hairdresser"));
    same(event.startAtUtc, at(7, 9, 0));
    assert.deepEqual([event.id, event.location], [before.id, before.location]);
  });
  const wholeDay = async (title, day) => app.assistant("calendar.event.create", { calendarId: calendar.id, title, allDay: true, start: date(at(day)), end: date(at(day)) });
  await app.test("An all-day event gets a time", { job: "update-event", way: "person" }, async () => {
    const title = named("Fair");
    await wholeDay(title, 27);
    const before = await stored(title);
    assert.deepEqual([before.allDay, before.startDate], [true, date(at(27))]);
    await edit(title, [click("#event-allday"), wait("#event-start-time"), ...from(at(27, 9, 0), at(27, 10, 30))]);
    await saved();
    const event = await eventually(async () => { const found = await stored(title); return !found.allDay && found; }, "The event is still all day in the service");
    same(event.startAtUtc, at(27, 9, 0));
    same(event.endAtUtc, at(27, 10, 30));
    assert.equal(event.id, before.id);
    assert.equal((await days(title)).length, 1, "it stands once in the month");
    await app.rpc("CalendarRpc.deleteEvent", { eventId: event.id, notifyAttendees: "none" });
  });
  await app.test("An all-day event gets a time by the Assistant", { job: "update-event", way: "assistant" }, async () => {
    const title = named("Parade");
    await wholeDay(title, 28);
    await app.assistant("calendar.event.update", { eventId: (await stored(title)).id, allDay: false, start: iso(at(28, 9, 0)), end: iso(at(28, 10, 30)) });
    const event = await stored(title);
    assert.ok(!event.allDay, "it is still all day");
    same(event.startAtUtc, at(28, 9, 0));
    same(event.endAtUtc, at(28, 10, 30));
    await app.rpc("CalendarRpc.deleteEvent", { eventId: event.id, notifyAttendees: "none" });
  });
  await app.test("What isn't a time is not saved as another one", { job: "update-event", way: "failure" }, async () => {
    const before = await stored(named("Dentist"));
    await edit(named("Dentist"), [type("#event-start-time", "half past")]);
    const [, , typed] = await app.person([wait("#event-time-error"), wait(EDITOR), { action: "eval", code: 'return document.querySelector("#event-start-time").value;' }]);
    assert.equal(typed, "half past", "it stays as typed");
    await app.person([click("#btn-editor-cancel"), wait(EDITOR, "absent")]);
    assert.equal((await stored(named("Dentist"))).startAtUtc, before.startAtUtc);
  });

  // --- Find ------------------------------------------------------------------------------------------------------------
  const results = async () => (await app.person([{ action: "eval", code: 'return [...document.querySelectorAll(".search-result-item")].map((item) => item.dataset.eventId).sort();' }]))[0];
  await app.test("Find an event by its title, and by its place", { job: "search-events", way: "person" }, async () => {
    await search(named("Dentist"));
    assert.deepEqual(await results(), [(await stored(named("Dentist"))).id]);
    await search("Ringstrasse 1");
    assert.ok((await results()).includes((await stored(named("Dentist"))).id));
    await search("");
  });
  await app.test("The results can be seen and chosen with the keyboard", { job: "search-events", way: "person" }, async () => {
    const title = named("Dentist"), { id } = await stored(title), chosen = '.search-result-item[aria-selected="true"]';
    await search(title);
    await app.person([wait(`.search-result-item[data-event-id=${JSON.stringify(id)}]`), key("ArrowDown"), wait(chosen), key("Escape"), wait(".calendar-search-dropdown", "hidden"),
      key("ArrowDown"), wait(chosen), key("Enter"), wait(".calendar-search-dropdown", "hidden"), wait(`.calendar-event-chip[data-event-id=${JSON.stringify(id)}]`)]);
    assert.deepEqual(await results(), [], "the search is empty again");
  });
  await app.test("The Assistant's search finds the same", { job: "search-events", way: "assistant" }, async () => {
    const { resultCount } = await app.assistant("calendar.search.set", { query: word });
    const found = await mine();
    assert.equal(resultCount, found.length);
    assert.deepEqual(await results(), found.map((item) => item.id).sort());
  });
  await app.test("A word no event has finds none", { job: "search-events", way: "failure" }, async () => {
    await search(`${word}nothing`);
    await app.person([wait(".calendar-search-dropdown .search-res-empty")]);
    assert.deepEqual(await results(), []);
    await search("");
    assert.equal((await mine()).length, 2, "searching changed nothing");
  });

  // --- Delete ----------------------------------------------------------------------------------------------------------
  await app.test("Delete asks, and Cancel keeps the event", { job: "delete-event", way: "failure" }, async () => {
    await byAssistant(named("Party"), at(8, 18, 0), at(8, 20, 0));
    await open(named("Party"));
    await app.person([click("#btn-detail-delete")]);
    await answer("cancel");
    await app.person([{ action: "sleep", ms: 1000 }]);
    assert.ok(await stored(named("Party")));
  });
  await app.test("Delete takes the event away", { job: "delete-event", way: "person" }, async () => {
    await open(named("Party"));
    await app.person([click("#btn-detail-delete")]);
    await answer("confirm");
    await eventually(async () => !(await stored(named("Party"))), "The event is still in the service");
    assert.equal((await mine()).length, 2, "the others are still there");
  });
  await app.test("Delete by the Assistant gives the same", { job: "delete-event", way: "assistant" }, async () => {
    const { eventId } = await byAssistant(named("Picnic"), at(8, 12, 0), at(8, 13, 0));
    await app.assistant("calendar.event.delete", { eventId });
    assert.equal(await stored(named("Picnic")), null);
    assert.equal((await mine()).length, 2);
  });

  // --- Repeating -------------------------------------------------------------------------------------------------------
  const weeks = [2, 9, 16, 23];
  const stands = async (title) => (await days(title)).map((item) => new Date(item.startAtUtc).getDate());
  await app.test("Every week, four times, and only one of the days is changed", { job: "repeat-event", way: "person" }, async () => {
    await newEvent(named("Choir"), at(2, 19, 0), at(2, 20, 0), [select("#event-repeat", "weekly"), select("#event-repeat-ends", "count"), type("#event-repeat-count", "4")]);
    await saved();
    await eventually(async () => (await days(named("Choir"))).length > 0, "The event is not in the service");
    assert.deepEqual(await stands(named("Choir")), weeks);
    await open(named("Choir"), (await days(named("Choir")))[1]);
    await app.person([click("#btn-detail-edit"), wait("#btn-confirm-scope"), click("#btn-confirm-scope"), wait(EDITOR), type("#event-title", named("Concert")), click("#btn-editor-save")]);
    await saved();
    await eventually(async () => (await days(named("Concert"))).length === 1, "The changed day is not in the service");
    assert.deepEqual([await stands(named("Concert")), await stands(named("Choir"))], [[9], [2, 16, 23]], "the other days stay as they were");
  });
  await app.test("The Assistant takes out one day only", { job: "repeat-event", way: "assistant" }, async () => {
    await app.assistant("calendar.event.delete", { eventId: idOf((await days(named("Choir")))[1]), scope: "event" });
    assert.deepEqual(await stands(named("Choir")), [2, 23]);
    assert.deepEqual(await stands(named("Concert")), [9]);
  });
  await app.test("Without saying which day, nothing of a series is deleted", { job: "repeat-event", way: "failure" }, async () => {
    const series = (await days(named("Choir")))[0].masterEventId;
    await assert.rejects(app.assistant("calendar.event.delete", { eventId: series }));
    assert.deepEqual(await stands(named("Choir")), [2, 23]);
  });

  // --- Reminder --------------------------------------------------------------------------------------------------------
  const reminded = async (title) => (await notices()).filter((item) => item.title === title).length;
  await app.test("A reminder at the start comes once", { job: "remind", way: "person" }, async () => {
    const start = new Date(Math.ceil((Date.now() + 45_000) / 60_000) * 60_000), end = new Date(start.getTime() + 30 * 60_000);
    await newEvent(named("Call home"), start, end, [select("#event-reminder", "0")]);
    await saved();
    assert.equal(await reminded(named("Call home")), 0, "not before its time");
    await eventually(() => reminded(named("Call home")), "No reminder came", start.getTime() - Date.now() + 45_000);
    assert.ok(Date.now() >= start.getTime(), "not before its time");
    assert.equal(await reminded(named("Call home")), 1);
  });
  await app.test("A reminder set by the Assistant comes too", { job: "remind", way: "assistant" }, async () => {
    const start = new Date(Date.now() + 12_000), end = new Date(start.getTime() + 30 * 60_000);
    await byAssistant(named("Take the bread out"), start, end, { reminderMinutes: 0 });
    await byAssistant(named("Quiet"), start, end, { noReminder: true });
    await eventually(() => reminded(named("Take the bread out")), "No reminder came", 60_000);
  });
  await app.test("An event without a reminder stays quiet", { job: "remind", way: "failure" }, async () => {
    assert.ok(new Date((await stored(named("Quiet"))).startAtUtc) < new Date(), "it has begun");
    await app.person([{ action: "sleep", ms: 5000 }]);
    assert.equal(await reminded(named("Quiet")), 0);
    assert.equal(await reminded(named("Take the bread out")), 1, "the other one came once");
  });

  // --- A file ----------------------------------------------------------------------------------------------------------
  /** As a double-click in Files does. */
  const openFile = (filePath) => app.rpc("DesktopAppRegistryRpc.launchApp", { id: app.appId, filePath });
  await app.test("An .ics file that is opened goes into the calendar of this computer", { job: "import-ics", way: "person" }, async () => {
    await openFile(await file("trip.ics", `${ics(vevent("train", named("Train"), at(10, 8, 0), at(10, 12, 0), "LOCATION:Platform 4"), vevent("hotel", named("Hotel"), at(11, 15, 0), at(11, 16, 0))).join("\r\n")}\r\n`));
    const train = await eventually(() => stored(named("Train")), "The event of the file is not in the service");
    same(train.startAtUtc, at(10, 8, 0));
    assert.equal(train.location, "Platform 4");
    assert.ok(await stored(named("Hotel")), "all of the file is there");
    assert.equal((await app.rpc("CalendarRpc.getCalendar", { calendarId: train.calendarId })).providerType, "local", "it was not uploaded anywhere");
  });
  await app.test("Import by the Assistant gives the same", { job: "import-ics", way: "assistant" }, async () => {
    const { count } = await app.assistant("calendar.ics.import", { icsContent: `${ics(vevent("ferry", named("Ferry"), at(12, 8, 0), at(12, 12, 0), "LOCATION:Pier 4")).join("\r\n")}\r\n`, calendarId: calendar.id });
    assert.equal(count, 1);
    const ferry = await stored(named("Ferry"));
    same(ferry.startAtUtc, at(12, 8, 0));
    assert.equal(ferry.location, "Pier 4");
  });
  await app.test("A file that is no calendar adds nothing", { job: "import-ics", way: "failure" }, async () => {
    const before = (await mine()).length;
    await openFile(await file("broken.ics", `This is no calendar, ${word}.\n`));
    await app.person([{ action: "sleep", ms: 3000 }]);
    await assert.rejects(app.assistant("calendar.ics.import", { icsContent: `No calendar, ${word}`, calendarId: calendar.id }));
    assert.equal((await mine()).length, before);
  });

  // --- Online accounts -------------------------------------------------------------------------------------------------
  const accountJobs = [["sync-now", "An event goes to the account and comes from it"], ["resolve-conflict", "The same event changed here and in the account"], ["answer-invitation", "Invitations between two accounts"]];
  // Only the script's own accounts: what never reached the test server is lost with them, and says so. An older system has no such question.
  const removeAccount = async (accountId) => {
    const { unsent } = await app.rpc("AccountRpc.accountRemoval", { accountId }).catch(() => ({ unsent: { count: 0, unknown: [] } }));
    return app.rpc("AccountRpc.removeAccount", { accountId, ...(unsent.unknown.length ? { loseUnsent: "unknown" } : unsent.count ? { loseUnsent: unsent.count } : {}) });
  };
  for (const { id } of (await app.rpc("AccountRpc.listAccounts")).filter(leftOver)) await removeAccount(id);
  const others = (await app.rpc("AccountRpc.listAccounts")).filter((item) => item.services?.calendar?.enabled);
  let dav = null, online = null, noAccount = others.length ? "Other online accounts are connected here, and Sync would reach them too" : null;
  if (!noAccount && app.target) {
    try {
      dav = await startDavServer({ users: ["anna", "ben"] });
      app.cleanup(() => dav.close());
      const { events } = dav.users.anna;
      // Three events that stay: with none left in the account Calendar would ask about the whole calendar instead.
      for (const [index, what] of ["Yoga", "Market", "Library"].entries()) await events.put(`${what}-${word}`, ics(vevent(what, named(what), at(13 + index, 10, 0), at(13 + index, 11, 0))));
      const account = await app.rpc("AccountRpc.addAccount", dav.users.anna.account);
      app.cleanup(() => removeAccount(account.id));
      await app.rpc("CalendarRpc.syncNow");
      online = await app.until(async () => (await app.rpc("CalendarRpc.listCalendars")).find((item) => item.accountId === account.id), "The account's calendar did not appear", 60_000);
    } catch (error) { noAccount = `The test server or its account could not be made: ${error.message}`.slice(0, 600); }
  }
  if (noAccount || !online) {
    for (const [job, what] of accountJobs) for (const way of ["person", "assistant", "failure", "reopen"]) app.notRun(`${what} (${way})`, { job, way }, noAccount || "Calendar is not open");
  } else {
    const { events } = dav.users.anna, theirs = dav.users.ben.events;
    const sync = () => app.person([click("#btn-sidebar-sync-now")]);
    const inAccount = (title, where = events) => eventually(() => where.find(`SUMMARY:${title}`), `${title} is not in the account`, 60_000);
    const remote = { calendarId: online.id, acknowledgeRemoteWrite: true };

    await app.test("Sync shows the account's events, and a new event reaches the account", { job: "sync-now", way: "person" }, async () => {
      await sync();
      for (const what of ["Yoga", "Market", "Library"]) await eventually(() => stored(named(what)), `${what} did not come from the account`, 60_000);
      await newEvent(named("Swimming"), at(17, 7, 0), at(17, 8, 0), [], online.id);
      await saved();
      const swimming = await inAccount(named("Swimming"));
      assert.match(swimming.text, new RegExp(`DTSTART[^\\r\\n]*(?:${stamp(at(17, 7, 0))}|T070000)`, "u"));
      const yoga = await events.find(`SUMMARY:${named("Yoga")}`);
      await events.edit(yoga.href, "END:VEVENT", "LOCATION:Hall 2\r\nEND:VEVENT");
      await sync();
      await eventually(async () => (await stored(named("Yoga"))).location === "Hall 2", "The place that was added in the account did not arrive", 60_000);
    });
    await app.test("The Assistant's change reaches the account, and what it doesn't know stays there", { job: "sync-now", way: "assistant" }, async () => {
      const market = await events.find(`SUMMARY:${named("Market")}`);
      await events.edit(market.href, "END:VEVENT", "X-BASKET:blue\r\nEND:VEVENT");
      await app.assistant("calendar.sync.now");
      await app.assistant("calendar.event.update", { eventId: (await stored(named("Market"))).id, location: "Old Square", acknowledgeRemoteWrite: true });
      const text = await eventually(async () => { const { text: found } = await events.read(market.href); return found.includes("LOCATION:Old Square") && found; }, "The place is not in the account", 60_000);
      assert.match(text, /X-BASKET:blue/u);
      const { eventId } = await app.assistant("calendar.event.create", { ...remote, title: named("Cinema"), start: iso(at(18, 20, 0)), end: iso(at(18, 22, 0)) });
      await inAccount(named("Cinema"));
      await app.assistant("calendar.event.delete", { eventId, acknowledgeRemoteWrite: true });
      await eventually(async () => !(await events.find(`SUMMARY:${named("Cinema")}`)), "The deleted event is still in the account", 60_000);
    });
    await app.test("Without the server a new event waits here and is sent once when it is back", { job: "sync-now", way: "failure" }, async () => {
      await dav.stop();
      try {
        await newEvent(named("Museum"), at(19, 11, 0), at(19, 12, 0), [], online.id);
        await saved();
        await eventually(() => stored(named("Museum")), "The event is not kept here");
        const { success } = await app.rpc("CalendarRpc.syncNow");
        assert.equal(success, false, "Sync must not claim success without the server");
        assert.ok(await stored(named("Yoga")), "the other events are still here");
      } finally { await dav.start(); }
      await sync();
      await inAccount(named("Museum"));
      await sync();
      await inAccount(named("Museum")); // an error when it is there twice
    });

    await app.test("An event that can't be uploaded doesn't hold up the others", { job: "sync-now", way: "failure" }, async () => {
      // The window always sends a time; another program can leave it out.
      const broken = await app.rpc("CalendarRpc.createEvent", { calendarId: online.id, title: named("Without a time"), notifyAttendees: "none" }).catch(() => null);
      try {
        await app.assistant("calendar.event.create", { ...remote, title: named("Zoo"), start: iso(at(26, 10, 0)), end: iso(at(26, 11, 0)) });
        await inAccount(named("Zoo"));
        if (broken?.id) assert.ok((await app.rpc("CalendarRpc.listFailedUploads")).some((item) => item.title === named("Without a time")), "it is taken, so Calendar has to say that the account doesn't have it");
      } finally { if (broken?.id) await app.rpc("CalendarRpc.deleteEvent", { eventId: broken.id, notifyAttendees: "none" }); }
    });

    await app.test("An all-day event that gets only a start lasts an hour, here and in the account", { job: "sync-now", way: "assistant" }, async () => {
      const title = named("Open day");
      const { eventId } = await app.assistant("calendar.event.create", { ...remote, title, allDay: true, start: date(at(28)), end: date(at(28)) });
      assert.match((await inAccount(title)).text, /DTSTART;VALUE=DATE:/u);
      // The Assistant's command always names both; another program can give the start alone.
      await app.rpc("CalendarRpc.updateEvent", { eventId, patch: { startAtUtc: iso(at(28, 9, 0)) }, notifyAttendees: "none" });
      const event = await stored(title);
      assert.ok(!event.allDay, "it is still all day");
      same(event.startAtUtc, at(28, 9, 0));
      same(event.endAtUtc, at(28, 10, 0));
      const moment = (hour) => `(?:${stamp(at(28, hour))}|${date(at(28)).replaceAll("-", "")}T${two(hour)}0000)`;
      await eventually(async () => { const { text } = await inAccount(title); return new RegExp(`DTSTART[^\\r\\n]*:${moment(9)}`, "u").test(text) && new RegExp(`DTEND[^\\r\\n]*:${moment(10)}`, "u").test(text); }, "The account has another time", 60_000);
      await app.rpc("CalendarRpc.deleteEvent", { eventId, notifyAttendees: "none" });
      await eventually(async () => !(await events.find(`SUMMARY:${title}`)), "The deleted event is still in the account", 60_000);
    });

    /** Somebody else gives the event a new title in the account, and here it gets another one before the two could meet. */
    const bothWays = async (what) => {
      const { href } = await events.find(`SUMMARY:${named(what)}`);
      await events.edit(href, `SUMMARY:${named(what)}`, `SUMMARY:${named(`${what} theirs`)}`);
      await edit(named(what), [type("#event-title", named(`${what} ours`))]);
      await saved();
      await sync();
      const conflict = await eventually(async () => (await app.rpc("CalendarRpc.listConflicts")).find((item) => item.title === named(`${what} ours`)), `Calendar does not ask about ${what}`, 60_000);
      return { href, conflict };
    };
    let swimming = null;
    await app.test("Changed in two places: neither version is lost before the answer", { job: "resolve-conflict", way: "failure" }, async () => {
      swimming = await bothWays("Swimming");
      assert.deepEqual([swimming.conflict.here.title, swimming.conflict.account.title], [named("Swimming ours"), named("Swimming theirs")]);
      await sync();
      await app.person([{ action: "sleep", ms: 3000 }]);
      assert.match((await events.read(swimming.href)).text, /SUMMARY:Swimming theirs/u);
      assert.ok(await stored(named("Swimming ours")));
      await assert.rejects(app.rpc("CalendarRpc.resolveConflict", { conflictId: `conflict_${word}`, resolution: "local" }));
    });
    await app.test("Choose, and Keep My Changes puts them into the account", { job: "resolve-conflict", way: "person" }, async () => {
      await app.person([wait("#btn-conflicts"), click("#btn-conflicts"), wait("#btn-keep-mine"), click("#btn-keep-mine")]);
      await eventually(async () => (await events.read(swimming.href)).text.includes(`SUMMARY:${named("Swimming ours")}`), "The account does not have our version", 60_000);
      await eventually(async () => !(await app.rpc("CalendarRpc.listConflicts")).length, "Calendar still asks");
    });
    await app.test("The Assistant settles it the other way: the account's version", { job: "resolve-conflict", way: "assistant" }, async () => {
      const { href, conflict } = await bothWays("Museum");
      // What `os calendar resolve` runs; the window has no command of its own for it.
      await app.rpc("CalendarRpc.resolveConflict", { conflictId: conflict.id, resolution: "remote" });
      await eventually(() => stored(named("Museum theirs")), "The account's version is not here");
      assert.equal(await stored(named("Museum ours")), null);
      await sync();
      assert.match((await events.read(href)).text, /SUMMARY:Museum theirs/u);
    });

    const [anna, ben] = [dav.users.anna.email, dav.users.ben.email];
    /** What a guest has answered, as the event of the organizer says it. */
    const answered = async (title, where, guest) => /PARTSTAT=([A-Z-]+)/u.exec((await where.find(`SUMMARY:${title}`))?.text.split(/\r?\n/u).find((line) => line.startsWith("ATTENDEE") && line.toLowerCase().includes(guest)) || "")?.[1] || "NEEDS-ACTION";
    const invite = (what, day) => theirs.put(`${what}-${word}`, ics(vevent(what, named(what), at(day, 16, 0), at(day, 17, 0), `ORGANIZER;CN=Ben:mailto:${ben}`, `ATTENDEE;CN=Ben;PARTSTAT=ACCEPTED:mailto:${ben}`, `ATTENDEE;CN=Anna;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${anna}`)));
    await app.test("An invitation arrives, and Yes reaches the one who invited", { job: "answer-invitation", way: "person" }, async () => {
      await invite("Birthday", 20);
      await sync();
      await eventually(() => stored(named("Birthday")), "The invitation did not arrive", 60_000);
      await open(named("Birthday"));
      await app.person([wait("#btn-rsvp-yes"), click("#btn-rsvp-yes")]);
      await eventually(async () => (await answered(named("Birthday"), theirs, anna)) === "ACCEPTED", "The answer did not reach the other account", 60_000);
    });
    await app.test("Inviting somebody puts the event into their calendar", { job: "answer-invitation", way: "person" }, async () => {
      await newEvent(named("Dinner"), at(21, 19, 0), at(21, 21, 0), [type("#event-guest-input", ben), { action: "key", selector: "#event-guest-input", key: "Enter" }], online.id);
      await saved();
      const { href, text } = await inAccount(named("Dinner"), theirs);
      const line = text.split(/\r?\n/u).find((item) => item.startsWith("ATTENDEE") && item.toLowerCase().includes(ben));
      await theirs.edit(href, line, line.includes("PARTSTAT=") ? line.replace(/PARTSTAT=[A-Z-]+/u, "PARTSTAT=DECLINED") : line.replace("ATTENDEE", "ATTENDEE;PARTSTAT=DECLINED"));
      await eventually(async () => (await answered(named("Dinner"), events, ben)) === "DECLINED", "The server did not pass the answer on");
      await sync();
      await eventually(async () => (await stored(named("Dinner"))).attendees.find((item) => item.email.toLowerCase() === ben)?.responseStatus === "declined", "The guest's answer is not here", 60_000);
    });
    await app.test("The Assistant invites and answers the same way", { job: "answer-invitation", way: "assistant" }, async () => {
      await app.assistant("calendar.event.create", { ...remote, title: named("Lunch"), start: iso(at(22, 12, 0)), end: iso(at(22, 13, 0)), attendees: [{ email: ben }], notifyAttendees: "all" });
      await inAccount(named("Lunch"), theirs);
      await invite("Walk", 24);
      await app.assistant("calendar.sync.now");
      const walk = await eventually(() => stored(named("Walk")), "The invitation did not arrive", 60_000);
      // What `os calendar respond` runs; the window has no command of its own for it.
      await app.rpc("CalendarRpc.respondToEvent", { eventId: walk.id, response: "declined" });
      await eventually(async () => (await answered(named("Walk"), theirs, anna)) === "DECLINED", "The answer did not reach the other account", 60_000);
    });
    await app.test("Without leave to write to the account nobody is invited", { job: "answer-invitation", way: "failure" }, async () => {
      await assert.rejects(app.assistant("calendar.event.create", { calendarId: online.id, title: named("Secret"), start: iso(at(25, 12, 0)), end: iso(at(25, 13, 0)), attendees: [{ email: ben }] }));
      await sync();
      await app.person([{ action: "sleep", ms: 3000 }]);
      assert.equal(await stored(named("Secret")), null);
      for (const where of [events, theirs]) assert.equal(await where.find(`SUMMARY:${named("Secret")}`), null);
    });
    await app.test("After closing and opening again both sides are still the same", { job: accountJobs.map(([job]) => job), way: "reopen" }, async () => {
      await app.close();
      await app.openFromLauncher();
      await sync();
      const titles = async (where) => (await where.all()).map((item) => /^SUMMARY:(.*)$/mu.exec(item.text)[1].trim()).sort();
      const expected = ["Birthday", "Dinner", "Library", "Lunch", "Market", "Museum theirs", "Swimming ours", "Yoga", "Zoo"].map(named).sort();
      const have = (await titles(events)).filter((title) => title !== named("Walk")); // a declined one may leave the calendar
      assert.deepEqual(have, expected);
      for (const title of expected) assert.ok(await stored(title), `${title} is not here`);
      assert.deepEqual(await app.rpc("CalendarRpc.listConflicts"), []);
      assert.deepEqual(await app.rpc("CalendarRpc.listFailedUploads"), []);
      assert.equal((await stored(named("Birthday"))).userResponse, "accepted");
    });
    await app.test("Removing an account in Settings: what was never sent is named, sent first or lost, as the person says", { job: "sync-now", way: "failure" }, async () => {
      const settings = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Settings", name: "Settings" });
      settings.folder = await app.scratch();
      app.cleanup(async () => { if (settings.target) await settings.close(); });
      const calendars = async (id) => (await app.rpc("CalendarRpc.listCalendars")).filter((item) => item.accountId === id);
      const here = async (id) => (await app.rpc("AccountRpc.listAccounts")).some((item) => item.id === id);
      /** Presses Remove on the account's card and reads the question. */
      const askedFor = async (id) => { await settings.person([click(`.btn-card-delete-account[data-id="${id}"]`)]); return question(); };
      const question = async () => {
        await app.overlay([{ ...wait('.oud-actions [data-action="cancel"]'), timeout: 20_000 }]);
        const [shown] = await app.overlay([{ action: "eval", code: 'return { items: [...document.querySelectorAll("#oud-items li")].map((item) => item.textContent.trim()), buttons: [...document.querySelectorAll(".oud-actions [data-action]")].map((button) => button.dataset.action) };' }]);
        return shown;
      };
      const unsent = async (id, count) => assert.deepEqual((await app.rpc("AccountRpc.accountRemoval", { accountId: id })).unsent, { count, apps: count ? { Calendar: count } : {}, unknown: [] });
      // The second account, for the way in which the change is lost.
      const ben = await app.rpc("AccountRpc.addAccount", dav.users.ben.account);
      app.cleanup(async () => { if (await here(ben.id)) await removeAccount(ben.id); });
      await app.rpc("CalendarRpc.syncNow");
      const [bens] = await eventually(async () => { const found = await calendars(ben.id); return found.length && found; }, "The second account's calendar did not appear", 60_000);
      await unsent(online.accountId, 0); await unsent(ben.id, 0);
      await dav.stop();
      try {
        for (const [what, day, calendarId] of [["Kept", 27, online.id], ["Lost", 28, bens.id]]) { await newEvent(named(what), at(day, 9, 0), at(day, 10, 0), [], calendarId); await saved(); }
        await unsent(online.accountId, 1); await unsent(ben.id, 1);
        await settings.openFromLauncher();
        await settings.person([click('[data-tab="online-accounts"]'), wait(`.btn-card-delete-account[data-id="${ben.id}"]`)]);
        assert.deepEqual(await askedFor(online.accountId), { items: ["Calendar: 1"], buttons: ["cancel", "remove"] }, "the question without the server");
        await answer("cancel");
        assert.ok(await here(online.accountId), "Cancel removed the account");
        await unsent(online.accountId, 1);
        assert.deepEqual(await askedFor(ben.id), { items: ["Calendar: 1"], buttons: ["cancel", "remove"] });
        await answer("remove");
        await eventually(async () => !(await here(ben.id)) && !(await calendars(ben.id)).length, "The account or its calendar is still here", 30_000);
        assert.ok(await here(online.accountId), "the other account went too");
      } finally { await dav.start(); }
      assert.equal(await theirs.find(`SUMMARY:${named("Lost")}`), null, "what the person agreed to lose was sent");
      assert.deepEqual(await askedFor(online.accountId), { items: ["Calendar: 1"], buttons: ["cancel", "send", "remove"] }, "the question with the server");
      await answer("send");
      // The next question has nothing to lose; its Remove is an ordinary one.
      await app.overlay([{ ...wait('.oud-actions [data-action="confirm"]'), timeout: 40_000 }]);
      assert.deepEqual((await question()).items, []);
      await inAccount(named("Kept"));
      assert.ok(await here(online.accountId), "Send first removed the account");
      await answer("confirm");
      await eventually(async () => !(await here(online.accountId)) && !(await calendars(online.accountId)).length, "The removed account's calendar is still here", 30_000);
      assert.ok(await events.find(`SUMMARY:${named("Yoga")}`), "removing it here deleted an event in the account");
      assert.ok(await stored(named("Dentist")), "an event of this computer's own calendar went too");
      await settings.close();
    });
  }

  // The keyring that holds the accounts' sign-ins. Only where it can be read and holds no AppMage login: this never signs a real one out.
  const locked = "Signing out of the AppMage Account with a locked keyring is refused with the way on", lockedAs = { job: "sync-now", way: "failure" };
  const appmage = await app.rpc("AppMageAccountRpc.status");
  if (appmage.keyring || !Array.isArray(appmage.logins) || appmage.logins.length) app.notRun(locked, lockedAs, appmage.logins?.length ? "An AppMage Account is signed in here" : `Whether an AppMage Account is signed in here can't be read (${appmage.keyring || "no list"})`);
  else await app.test(locked, lockedAs, async () => {
    const keyring = (await app.rpc("KeyringRpc.getDatabases")).find((item) => item.isDefault);
    assert.ok(keyring && !keyring.locked, "no open default keyring here");
    // It opens with its own key. A refusal is an answer, not an error.
    const unlock = async () => { const answer = await app.rpc("KeyringRpc.unlockDatabase", { path: keyring.path }); assert.equal(answer?.success, true, `The keyring is still locked: ${answer?.error || "no answer"}`); };
    app.cleanup(unlock);
    try {
      await app.rpc("KeyringRpc.lockDatabase", { path: keyring.path });
      const answer = await app.rpc("AppMageAccountRpc.signOut", {});
      assert.deepEqual([answer.ok, answer.code], [false, "KEYRING_LOCKED"]);
      assert.match(answer.error, /unlock/iu);
    } finally { await unlock(); }
    assert.equal((await app.rpc("AppMageAccountRpc.signOut", {})).ok, true, "with the keyring open and nothing saved there is nothing to do");
  });

  await app.test("After closing and opening again everything is still so", { job: ["create-event", "update-event", "search-events", "delete-event", "repeat-event", "remind", "import-ics"], way: "reopen" }, async () => {
    await app.close();
    await app.openFromLauncher();
    await app.person([wait(".calendar-month-view")]);
    await open(named("Dentist"));
    await app.person([click("#btn-close-detail")]);
    same((await stored(named("Dentist"))).startAtUtc, at(6, 9, 0));
    same((await stored(named("Hairdresser"))).startAtUtc, at(7, 9, 0));
    assert.deepEqual([await stands(named("Choir")), await stands(named("Concert"))], [[2, 23], [9]]);
    for (const gone of ["Backwards", "Party", "Picnic"]) assert.equal(await stored(named(gone)), null, `${gone} is back`);
    for (const there of ["Train", "Hotel", "Ferry"]) assert.ok(await stored(named(there)));
    assert.deepEqual([await reminded(named("Call home")), await reminded(named("Quiet"))], [1, 0], "no reminder came a second time");
  });
  if (app.target && viewBefore) await app.assistant("calendar.view.set", { view: viewBefore });
} finally {
  await app.finish();
}
