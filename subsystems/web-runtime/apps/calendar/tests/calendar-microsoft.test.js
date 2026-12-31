// Spec: docs/usage.md, "Online calendars". Real service, SQLite and Microsoft provider; Microsoft is one on this computer, over HTTP.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import UnifiedCalendarService from "../../system-ui-server/src/server/services/UnifiedCalendarService.js";
import MicrosoftProvider from "../../system-ui-server/src/server/accounts/providers/MicrosoftProvider.js";
import { accountProviderRegistry } from "../../system-ui-server/src/server/accounts/AccountProviderRegistry.js";
import { graphRecurrence, ruleOf } from "../../system-ui-server/src/server/accounts/calendars/graphRecurrence.js";
import { fakeMicrosoft } from "../../system-ui-server/tests/helpers/fake-microsoft.js";
import { graphCalendar } from "./helpers/fake-graph-calendar.js";

const at = (date, hour = "09") => `2031-03-${date}T${hour}:00:00.000Z`;
const [first, second, third, fourth] = ["07", "14", "21", "28"].map((date) => at(date));
const time = (dateTime, timeZone = "UTC") => ({ dateTime, timeZone });
const weekly = { subject: "Standup", start: time("2031-03-07T09:00:00"), end: time("2031-03-07T10:00:00"), recurrence: { pattern: { type: "weekly", interval: 1, daysOfWeek: ["friday"], firstDayOfWeek: "sunday" }, range: { type: "numbered", startDate: "2031-03-07", numberOfOccurrences: 4, recurrenceTimeZone: "UTC" } } };
const guest = { emailAddress: { address: "guest@example.test", name: "Guest" }, type: "required", status: { response: "accepted" } };

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "appmage-graph-calendar-")), ms = await fakeMicrosoft(), graph = graphCalendar(ms), provider = ms.connect(new MicrosoftProvider());
  accountProviderRegistry.getProvider = () => provider; // taken away again below; putting a kept one back would keep the fake one when a test makes two of these
  let credentials = ms.credentials();
  const account = { id: "a", providerId: "microsoft", services: { calendar: { enabled: true } } };
  const accounts = { getAccount: () => account, listAccounts: () => [account], getCredentials: async () => credentials, storeCredentials: async (_id, renewed) => { credentials = renewed; } };
  const service = new UnifiedCalendarService({ io: { emit() {}, on() {} }, getService: async (name) => (name === "UserAccountService" ? accounts : null) }, { baseDir: directory });
  await service.storage.init();
  t.after(async () => { delete accountProviderRegistry.getProvider; await service.storage.db.close(); await ms.close(); await rm(directory, { recursive: true, force: true }); });
  const settle = async () => { while (service._queueRun) await service._queueRun; }, sync = async () => { await settle(); return service._runAccountSync(); };
  const range = { start: "2031-03-01T00:00:00.000Z", end: "2031-06-01T00:00:00.000Z" }, here = async () => (await service.getOccurrences(range)).map((item) => [item.title, item.startAtUtc || item.startDate]);
  return { service, ms, graph, provider, settle, sync, here, calendar: async () => (await service.listCalendars()).find((item) => item.name === "Calendar"), days: () => service.getOccurrences(range), find: async (title) => (await service.getOccurrences(range)).find((item) => item.title === title),
    waiting: () => service.storage.db.all("SELECT operation, state, last_error FROM calendar_mutations"),
    async same(expected) {
      await settle();
      assert.deepEqual(await here(), expected, "here");
      assert.deepEqual(graph.shown(), expected, "at Microsoft");
      assert.deepEqual((await sync()).accounts, [{ accountId: "a", ok: true, error: null }]);
      assert.deepEqual(await here(), expected, "here after a sync");
      assert.equal((await this.waiting()).length, 0);
    } };
}

test("events come, change and go with the account, page by page, and nothing unchanged is read again", async (t) => {
  const f = await fixture(t);
  for (let hour = 10; hour < 18; hour += 1) f.graph.put({ subject: `E${hour}`, start: time(`2031-03-10T${hour}:00:00`), end: time(`2031-03-10T${hour + 1}:00:00`), body: { contentType: "text", content: "Notes\n" }, location: { displayName: "Hall" }, isReminderOn: true });
  const trip = f.graph.put({ subject: "Trip", isAllDay: true, start: time("2031-03-11T00:00:00"), end: time("2031-03-14T00:00:00") });
  assert.equal((await f.sync()).ok, true);
  assert.equal((await f.here()).length, 9);
  const event = await f.find("E10"), days = await f.find("Trip");
  assert.deepEqual([event.location, event.description, event.reminders[0].minutesBefore, days.startDate, days.endDate], ["Hall", "Notes", 15, "2031-03-11", "2031-03-13"]);
  assert.deepEqual((await f.service.listCalendars()).filter((item) => item.accountId).map((item) => [item.name, item.capabilities.create, item.isPrimary]), [["Calendar", true, true], ["Birthdays", false, false]]);
  f.graph.edit("ev1", { subject: "Moved", start: time("2031-03-12T10:00:00"), end: time("2031-03-12T11:00:00") }); f.graph.events.delete(trip);
  f.ms.requests.length = 0;
  await f.sync();
  assert.deepEqual(f.ms.requests.map((item) => item.place).filter((place) => place.startsWith("me/events/")), ["me/events/ev1"]);
  assert.deepEqual([(await f.find("Moved")).id, (await f.here()).length], [event.id, 8]);
});

test("made, changed and deleted here, also after the sign-in ran out", async (t) => {
  const f = await fixture(t); await f.sync();
  const calendarId = (await f.calendar()).id;
  const event = await f.service.createEvent({ calendarId, title: "Call", description: "One", startAtUtc: at("10", "08"), endAtUtc: at("10", "09"), startTimezone: "Europe/Madrid", endTimezone: "Europe/Madrid", conference: { type: "link", joinUrl: "https://meet.example.test/a" }, reminders: [{ method: "os_notification", minutesBefore: 5 }] });
  await f.settle();
  const [there] = f.graph.events.values();
  assert.deepEqual([there.start, there.reminderMinutesBeforeStart, there.recurrence], [{ dateTime: "2031-03-10T09:00:00", timeZone: "W. Europe Standard Time" }, 5, undefined]);
  await f.same([["Call", at("10", "08")]]);
  assert.equal((await f.service.getEvent(event.id)).conference.joinUrl, "https://meet.example.test/a");
  f.ms.expire();
  f.graph.edit(there.id, { location: { displayName: "Hall" } });
  await f.service.updateEvent(event.id, { title: "Longer call", description: "One" }); await f.settle();
  assert.deepEqual([there.subject, there.location.displayName, f.ms.requests.at(-1).json], ["Longer call", "Hall", { subject: "Longer call" }], "only what was changed is sent");
  await f.sync();
  assert.equal((await f.service.getEvent(event.id)).location, "Hall");
  await f.service.deleteEvent(event.id);
  await f.same([]);
});

test("a lost answer makes no second event; a refusal is kept and shown; busy is asked again later", async (t) => {
  const f = await fixture(t); await f.sync();
  const calendarId = (await f.calendar()).id, when = { startAtUtc: first, endAtUtc: at("07", "10") };
  f.ms.next({ method: "POST", place: /events$/u, drop: true, after: true });
  await f.service.createEvent({ calendarId, title: "Once", ...when }); await f.settle();
  assert.equal(f.graph.events.size, 1);
  await f.same([["Once", first]]);
  f.ms.next({ method: "POST", place: /events$/u, status: 403, json: { error: { code: "ErrorAccessDenied" } } });
  const refused = await f.service.createEvent({ calendarId, title: "No", ...when }); await f.settle();
  assert.deepEqual((await f.service.listFailedUploads()).map((item) => item.eventId), [refused.id]);
  f.ms.next({ method: "POST", place: /events$/u, status: 503, json: {} });
  await f.service.retryUploads();
  assert.equal((await f.waiting()).length, 1);
  assert.equal(f.graph.events.size, 1);
});

test("one day, this and following, and all of a series", async (t) => {
  const f = await fixture(t);
  f.graph.put(weekly); await f.sync();
  const [, b, c, d] = await f.days();
  await f.service.updateEvent(b.id, { title: "Moved", startAtUtc: at("15", "11"), endAtUtc: at("15", "12") }, "event");
  await f.service.deleteEvent(c.id, "event");
  await f.same([["Standup", first], ["Moved", at("15", "11")], ["Standup", fourth]]);
  await f.service.updateEvent(d.id, { title: "New" }, "following");
  await f.same([["Standup", first], ["Moved", at("15", "11")], ["New", fourth]]);
  assert.equal(f.graph.events.size, 2, "the changed day survives the new end of its series");
  await f.service.updateEvent((await f.find("Moved")).id, { title: "Again" }, "event");
  await f.same([["Standup", first], ["Again", at("15", "11")], ["New", fourth]]);
  await f.service.deleteEvent((await f.find("Again")).id, "following");
  await f.same([["Standup", first], ["New", fourth]]);
  await f.service.deleteEvent((await f.find("Standup")).id, "series");
  await f.same([["New", fourth]]);
});

test("a series made offline, with a day changed and one taken out", async (t) => {
  const f = await fixture(t); await f.sync();
  const calendarId = (await f.calendar()).id;
  await f.ms.down();
  const series = await f.service.createEvent({ calendarId, title: "Class", allDay: true, startDate: "2031-03-07", endDate: "2031-03-07", recurrence: { rrule: ["RRULE:FREQ=WEEKLY;COUNT=4"], exdate: ["2031-03-28"] } });
  await f.service.updateEvent(`${series.id}_2031-03-14`, { title: "Trip" }, "event");
  await f.service.deleteEvent(`${series.id}_2031-03-21`, "event"); await f.settle();
  await f.ms.back();
  await f.service._processMutationQueue();
  await f.same([["Class", "2031-03-07"], ["Trip", "2031-03-14"]]);
});

test("a day changed or cancelled at Microsoft is followed here", async (t) => {
  const f = await fixture(t), id = f.graph.put({ ...weekly, start: time("2031-03-07T10:00:00", "W. Europe Standard Time"), end: time("2031-03-07T11:00:00", "W. Europe Standard Time"), recurrence: { ...weekly.recurrence, range: { ...weekly.recurrence.range, numberOfOccurrences: 5, recurrenceTimeZone: "W. Europe Standard Time" } } });
  f.graph.edit(`${id}_2031-03-14`, { subject: "Late", start: time("2031-03-14T15:00:00"), end: time("2031-03-14T16:00:00") });
  await f.sync();
  assert.deepEqual(await f.here(), [["Standup", first], ["Late", at("14", "15")], ["Standup", third], ["Standup", fourth], ["Standup", "2031-04-04T08:00:00.000Z"]], "10:00 in Berlin, also after the clocks change");
  const event = f.graph.events.get(id); event.changed.clear(); event.cancelled.add("2031-03-21"); f.graph.edit(id, {});
  await f.sync();
  assert.deepEqual((await f.here()).map(([title]) => title), ["Standup", "Standup", "Standup", "Standup"]);
  assert.ok(!(await f.here()).some(([, start]) => start === third));
});

test("changed in both places: joined, or the person chooses", async (t) => {
  const f = await fixture(t), id = f.graph.put({ subject: "One", start: time("2031-03-07T09:00:00"), end: time("2031-03-07T10:00:00") });
  await f.sync();
  const event = await f.find("One");
  await f.ms.down();
  await f.service.updateEvent(event.id, { title: "Mine" }); await f.settle();
  await f.ms.back();
  f.graph.edit(id, { subject: "Theirs", location: { displayName: "Hall" } });
  f.ms.next({ method: "GET", place: /^me\/events\//u, drop: true });
  await f.sync(); await f.sync();
  const [conflict] = await f.service.listConflicts();
  assert.deepEqual([conflict?.here.title, conflict?.account.title, f.graph.events.get(id).subject], ["Mine", "Theirs", "Theirs"]);
  await f.service.resolveConflict(conflict.id, "local");
  await f.same([["Mine", first]]);
  assert.equal(f.graph.events.get(id).location.displayName, "Hall");
});

test("guests: Microsoft mails every change, so a quiet one is refused and nothing is mailed twice", async (t) => {
  const f = await fixture(t), id = f.graph.put({ ...weekly, attendees: [guest] });
  await f.sync();
  assert.deepEqual((await f.calendar()).guestNotices, { choices: ["all"], quietReachesGuests: true });
  const [, day] = await f.days();
  await assert.rejects(f.service.updateEvent(day.id, { title: "X" }, "event", "none"), { code: "GUESTS_ARE_EMAILED" });
  await assert.rejects(f.service.deleteEvent(day.id, "series", "none"), { code: "GUESTS_ARE_EMAILED" });
  assert.deepEqual(day.attendees.map((item) => [item.email, item.isSelf, item.isOrganizer, item.responseStatus]), [["me@example.test", true, true, "accepted"], ["guest@example.test", false, false, "accepted"]]);
  await f.service.updateEvent(day.id, { title: "Told", attendees: [...day.attendees, { email: "new@example.test" }] }, "event", "all"); await f.settle();
  assert.deepEqual(f.graph.mails, ["update"]);
  assert.deepEqual(f.graph.events.get(id).changed.get("2031-03-14").attendees.map((item) => [item.emailAddress.address, item.status?.response]), [["guest@example.test", "accepted"], ["new@example.test", undefined]]);
});

test("an invitation is answered for a day or for all; a declined day goes, as at Microsoft", async (t) => {
  const f = await fixture(t);
  const id = f.graph.put({ ...weekly, isOrganizer: false, organizer: { emailAddress: { address: "ana@example.test", name: "Ana" } }, responseStatus: { response: "notResponded" }, attendees: [{ ...guest, emailAddress: { address: "me@example.test" }, status: { response: "none" } }] });
  await f.sync();
  const [, day] = await f.days();
  assert.equal(day.userResponse, "needs_action");
  await f.service.respondToEvent(day.masterEventId, "accepted"); await f.settle();
  assert.equal(f.graph.events.get(id).responseStatus.response, "accepted");
  await f.service.respondToEvent(day.id, "declined", "event"); await f.sync();
  assert.deepEqual(await f.here(), [["Standup", first], ["Standup", third], ["Standup", fourth]]);
  assert.deepEqual(f.graph.mails, ["accept", "decline"]);
});

test("the text of a Teams meeting isn't overwritten", async (t) => {
  const f = await fixture(t), id = f.graph.put({ subject: "Teams", start: time("2031-03-07T09:00:00"), end: time("2031-03-07T10:00:00"), isOnlineMeeting: true, onlineMeeting: { joinUrl: "https://teams.example.test/j" }, body: { contentType: "text", content: "Join here" } });
  await f.sync();
  const event = await f.find("Teams");
  assert.equal(event.conference.joinUrl, "https://teams.example.test/j");
  await f.service.updateEvent(event.id, { title: "Teams 2", description: "Join here" }); await f.settle();
  assert.equal(f.graph.events.get(id).subject, "Teams 2");
  await f.service.updateEvent(event.id, { description: "Gone" }); await f.settle();
  assert.deepEqual([f.graph.events.get(id).body.content, (await f.service.listFailedUploads()).length], ["Join here", 1]);
});

test("repeat rules go to Microsoft and back unchanged, and what it can't do is refused", () => {
  const event = (rule, startAtUtc = first) => ({ startAtUtc, startTimezone: "Europe/Berlin", recurrence: { rrule: [rule] } }), back = (rule, start) => ruleOf(graphRecurrence(event(rule, start)))?.replace(";WKST=MO", "");
  for (const rule of ["FREQ=DAILY;INTERVAL=2;COUNT=5", "FREQ=WEEKLY;BYDAY=MO,FR", "FREQ=MONTHLY;BYMONTHDAY=7;UNTIL=20311231", "FREQ=MONTHLY;BYDAY=1FR", "FREQ=MONTHLY;BYDAY=-1FR", "FREQ=YEARLY;BYMONTH=3;BYMONTHDAY=7", "FREQ=YEARLY;BYMONTH=3;BYDAY=1FR", "FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1", "FREQ=MONTHLY;BYMONTHDAY=28,29,30,31;BYSETPOS=-1"]) assert.equal(back(rule), `RRULE:${rule}`);
  assert.equal(back("FREQ=WEEKLY"), "RRULE:FREQ=WEEKLY;BYDAY=FR");
  assert.equal(back("FREQ=MONTHLY"), "RRULE:FREQ=MONTHLY;BYMONTHDAY=7");
  assert.equal(back("FREQ=WEEKLY;UNTIL=20310314T085959Z"), "RRULE:FREQ=WEEKLY;BYDAY=FR;UNTIL=20310313", "ends before the day whose start is later");
  assert.equal(back("FREQ=WEEKLY;UNTIL=20310314T090000Z"), "RRULE:FREQ=WEEKLY;BYDAY=FR;UNTIL=20310314");
  assert.equal(graphRecurrence({ startAtUtc: first }), null);
  for (const rule of ["FREQ=MONTHLY;BYMONTHDAY=1,15", "FREQ=HOURLY", "FREQ=MONTHLY;BYDAY=1MO,3WE", "FREQ=MONTHLY;BYMONTHDAY=-2", "FREQ=YEARLY;BYWEEKNO=5"]) assert.throws(() => graphRecurrence(event(rule)), { code: "RECURRENCE_UNSUPPORTED" }, rule);
});

test("an answer of Microsoft without its list deletes nothing", async (t) => {
  const f = await fixture(t);
  f.graph.put({ subject: "One", start: time("2031-03-07T09:00:00"), end: time("2031-03-07T10:00:00") });
  await f.sync();
  f.ms.next({ method: "GET", place: /^me\/calendars\/[^/]+\/events/u, status: 200, json: {} });
  assert.equal((await f.sync()).ok, false);
  assert.deepEqual(await f.here(), [["One", first]]);
  assert.equal((await f.sync()).ok, true);
  assert.deepEqual(await f.here(), [["One", first]]);
});

test("an answer whose confirmation was lost mails the organiser once", async (t) => {
  for (const response of ["accepted", "declined"]) {
    const f = await fixture(t);
    f.graph.put({ subject: "Party", start: time("2031-03-07T09:00:00"), end: time("2031-03-07T10:00:00"), isOrganizer: false, organizer: { emailAddress: { address: "host@example.test", name: "Host" } }, responseStatus: { response: "notResponded" }, attendees: [{ emailAddress: { address: "me@example.test", name: "Me" }, type: "required", status: { response: "none" } }] });
    await f.sync();
    f.ms.next({ method: "POST", place: /\/(?:accept|decline)$/u, after: true, drop: true });
    await f.service.respondToEvent((await f.find("Party")).id, response); await f.settle();
    await f.sync(); await f.sync();
    assert.equal(f.graph.mails.length, 1, response);
    assert.equal((await f.waiting()).length, 0);
    assert.deepEqual(await f.here(), response === "accepted" ? [["Party", first]] : []);
  }
});
