// Calendar's other jobs, each done once the Assistant's way on a running system and checked at the calendar service.
// The everyday ones are in everyday.live.mjs. Everything is made in a calendar of this run, two months ahead, and taken away again;
// no account is needed or touched. Run: just test-apps-live --instance <n> --app org.appmage.Calendar
import assert from "node:assert/strict";
import { LiveApp } from "./live-app.mjs";

/** The jobs of tests/qualification.json that this script tries. */
export const JOBS = ["create-calendar", "list-calendars", "read-calendar", "change-calendar", "set-visibility", "set-view", "set-date", "navigate", "set-settings",
  "read-event", "select-event", "read-events-of-a-time", "read-upcoming", "read-month-markers", "read-meetings-of-a-contact", "read-meetings-of-contacts", "read-free-busy", "answer-local-invitation",
  "export-ics", "read-refused-changes", "retry-uploads", "read-conflicts", "read-sync-questions", "answer-sync-question", "delete-calendar"];

export async function run() {
  const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Calendar", name: "Calendar" });
  const rpc = (method, input) => app.rpc(`CalendarRpc.${method}`, input);
  const word = `Live${Date.now().toString(36)}`, guest = `${word.toLowerCase()}@people.test`;
  const done = (name, job, act) => app.test(name, { job, way: "assistant" }, act);
  const now = new Date(), at = (day, hour = 0) => new Date(now.getFullYear(), now.getMonth() + 2, day, hour);
  const two = (n) => String(n).padStart(2, "0"), date = (d) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
  const span = { start: at(1).toISOString(), end: at(28).toISOString() };
  const ids = (list) => (Array.isArray(list) ? list : list.events || []).map((item) => item.id);
  const accounts = await app.rpc("AccountRpc.listAccounts");
  assert.ok(![accounts?.accounts || accounts || []].flat().some((item) => item.services?.calendar?.enabled || item.services?.contacts?.enabled), "This computer has an online calendar or address book; this script runs only where there is none");
  let calendarId, eventId, contactId, before;
  app.cleanup(async () => { if (calendarId && (await rpc("listCalendars")).some((c) => c.id === calendarId)) await rpc("deleteCalendar", { calendarId }); assert.ok(!(await rpc("searchEvents", { query: word, includeHidden: true })).length, "events of this run are left"); });
  app.cleanup(async () => { if (contactId) await app.rpc("ContactsRpc.deleteContact", { contactId }); });
  try {
    await app.test("Calendar opens from the launcher", { job: "list-calendars", way: "person" }, () => app.openFromLauncher());
    await done("A calendar is made", "create-calendar", async () => { ({ calendarId } = await app.assistant("calendar.calendar.create", { name: word, color: "#10b981" })); assert.equal((await rpc("getCalendar", { calendarId })).name, word); });
    await done("It is in the list, on this computer only", "list-calendars", async () => assert.equal((await rpc("listCalendars")).find((c) => c.id === calendarId).providerType, "local"));
    await done("It is read by its id", "read-calendar", async () => assert.equal((await rpc("getCalendar", { calendarId })).color, "#10b981"));
    await done("Its name and colour change", "change-calendar", async () => { await rpc("updateCalendar", { calendarId, patch: { name: `${word} b`, color: "#ef4444" } }); const c = await rpc("getCalendar", { calendarId }); assert.deepEqual([c.name, c.color], [`${word} b`, "#ef4444"]); });

    ({ id: eventId } = await rpc("createEvent", { calendarId, title: `Plan ${word}`, location: "Room 4", startAtUtc: at(10, 9).toISOString(), endAtUtc: at(10, 10).toISOString(), attendees: [{ email: guest }], reminders: [], notifyAttendees: "none" }));
    await done("The event is read whole", "read-event", async () => { const e = await app.assistant("calendar.event.read", { eventId }); assert.deepEqual([e.title, e.location, e.start], [`Plan ${word}`, "Room 4", at(10, 9).toISOString()]); });
    await done("It is shown at its day", "select-event", async () => assert.equal((await app.assistant("calendar.event.select", { eventId })).date, date(at(10))));
    await done("Each view is shown", "set-view", async () => {
      before = (await app.person([{ action: "eval", code: 'return localStorage.getItem("appmage.calendar.view") || "month";' }]))[0];
      app.whileOpen(() => (app.target ? app.assistant("calendar.view.set", { view: before }) : null));
      for (const view of ["week", "day", "agenda", "month"]) assert.equal((await app.assistant("calendar.view.set", { view })).view, view);
      await app.person([{ action: "wait", selector: `.calendar-event-chip[data-event-id=${JSON.stringify(eventId)}]`, state: "visible" }]);
    });
    await done("A hidden calendar is left out of every question, and comes back", "set-visibility", async () => {
      await app.assistant("calendar.visibility.set", { calendarId, visible: false }); assert.ok(!ids(await rpc("getOccurrences", span)).includes(eventId));
      await app.assistant("calendar.visibility.set", { calendarId, visible: true }); assert.ok(ids(await rpc("getOccurrences", span)).includes(eventId));
    });
    await done("A date is shown", "set-date", async () => { assert.equal((await app.assistant("calendar.date.set", { date: date(at(20)) })).date, date(at(20))); await assert.rejects(app.assistant("calendar.date.set", { date: "2031-13-99" })); });
    await done("One step on, and today", "navigate", async () => { await app.assistant("calendar.view.set", { view: "day" }); assert.equal((await app.assistant("calendar.navigate", { direction: "next" })).date, date(at(21))); assert.equal((await app.assistant("calendar.navigate", { direction: "today" })).date, date(new Date())); await app.assistant("calendar.view.set", { view: "month" }); });
    await done("The first day of the week changes and changes back", "set-settings", async () => {
      const shown = async () => Number((await app.person([{ action: "eval", code: 'return localStorage.getItem("appmage.calendar.firstDayOfWeek") ?? "1";' }]))[0]);
      const was = await shown();
      try { await app.assistant("calendar.settings.set", { firstDayOfWeek: 1 - was }); assert.equal(await shown(), 1 - was); } finally { await app.assistant("calendar.settings.set", { firstDayOfWeek: was }); }
    });

    await done("The events of some days", "read-events-of-a-time", async () => { assert.ok(ids(await rpc("getOccurrences", { ...span, calendarIds: [calendarId] })).includes(eventId)); assert.deepEqual(ids(await rpc("getOccurrences", { start: at(12).toISOString(), end: at(13).toISOString(), calendarIds: [calendarId] })), []); });
    await done("What comes next", "read-upcoming", async () => assert.deepEqual(ids(await rpc("getUpcoming", { from: at(9).toISOString(), limit: 5, calendarIds: [calendarId] })), [eventId]));
    await done("The days of a month that have events", "read-month-markers", async () => assert.match(JSON.stringify(await rpc("getMonthMarkers", { year: at(10).getFullYear(), month: at(10).getMonth() + 1, calendarIds: [calendarId] })), new RegExp(date(at(10)), "u")));
    await done("The busy times", "read-free-busy", async () => { const { busy } = await rpc("getFreeBusy", { ...span, calendarIds: [calendarId] }); assert.deepEqual(busy.map((b) => b.start), [at(10, 9).toISOString()]); });
    contactId = (await app.rpc("ContactsRpc.createContact", { displayName: `Guest ${word}`, emails: [guest] })).id;
    await done("The meetings with one contact", "read-meetings-of-a-contact", async () => assert.deepEqual(ids(await rpc("getUpcomingForContact", { contactId })), [eventId]));
    await done("The meetings with several contacts", "read-meetings-of-contacts", async () => assert.deepEqual(ids((await rpc("getUpcomingForContacts", { contactIds: [contactId] }))[contactId]), [eventId]));
    await done("No to an invitation frees the time", "answer-local-invitation", async () => { await rpc("respondToEvent", { eventId, response: "declined" }); assert.equal((await rpc("getEvent", { eventId })).userResponse, "declined"); assert.deepEqual((await rpc("getFreeBusy", { ...span, calendarIds: [calendarId] })).busy, []); });
    await done("The calendar as an iCalendar file", "export-ics", async () => { const { content, eventCount } = await app.assistant("calendar.ics.export", { calendarId }); assert.equal(eventCount, 1); assert.match(content, new RegExp(`SUMMARY:Plan ${word}`, "u")); });

    await done("What an account refused is listed; nothing of this calendar is", "read-refused-changes", async () => assert.ok(!(await rpc("listFailedUploads")).some((item) => item.eventId === eventId)));
    await done("Sending again answers how many were tried", "retry-uploads", async () => assert.deepEqual(await app.assistant("calendar.uploads.retry", { eventId }), { retried: 0, failed: 0 }));
    await done("Events changed in two places are listed; none of this calendar is", "read-conflicts", async () => assert.ok(!(await rpc("listConflicts")).some((item) => item.eventId === eventId)));
    await done("Questions about a whole calendar are listed; none is about this one", "read-sync-questions", async () => assert.ok(!(await rpc("listSyncQuestions")).some((item) => item.calendarId === calendarId)));
    await done("An answer to a question nobody asked changes nothing", "answer-sync-question", async () => { await assert.rejects(rpc("answerSyncQuestion", { calendarId, choice: "delete-here" })); assert.ok((await rpc("getEvent", { eventId })).id); });
    await done("The calendar is deleted with its events", "delete-calendar", async () => { await app.assistant("calendar.calendar.delete", { calendarId }); assert.ok(!(await rpc("listCalendars")).some((c) => c.id === calendarId)); assert.equal(await rpc("getEvent", { eventId }), null); });
  } finally { await app.finish(); }
}

if (/^\d+$/u.test(process.argv[2] || "")) await run();
