// Spec: docs/usage.md, "Online calendars". Real service, SQLite and providers; the CalDAV server is one on this computer, over HTTP.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import UnifiedCalendarService from "../../system-ui-server/src/server/services/UnifiedCalendarService.js";
import { accountProviderRegistry } from "../../system-ui-server/src/server/accounts/AccountProviderRegistry.js";
import { caldavServer, ics, vevent } from "./helpers/caldav-server.js";

const at = (date, hour = "09") => `2031-03-${date}T${hour}:00:00.000Z`;
const [first, second, third, fourth] = ["07", "14", "21", "28"].map((date) => at(date));
const weekly = ["DTSTART:20310307T090000Z", "DTEND:20310307T100000Z", "RRULE:FREQ=WEEKLY;COUNT=4", "SUMMARY:Standup"];
const guests = ["ORGANIZER:mailto:me@example.test", "ATTENDEE;PARTSTAT=ACCEPTED:mailto:me@example.test", "ATTENDEE;PARTSTAT=ACCEPTED;X-NUM-GUESTS=2:mailto:guest@example.test"];

const listed = async (service) => (await service.getOccurrences({ start: "2031-03-01T00:00:00.000Z", end: "2031-06-01T00:00:00.000Z" })).map((item) => [item.title, item.startAtUtc || item.startDate]);

async function fixture(t, options = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "appmage-caldav-")), dav = await caldavServer(options);
  const account = { id: "a", providerId: options.provider || "caldav-carddav", services: { calendar: { enabled: true } } }, sent = [];
  const accounts = { getAccount: () => account, listAccounts: () => [account], getCredentials: async () => ({ ...dav.credentials, ...options.credentials }), storeCredentials: async () => {} };
  const service = new UnifiedCalendarService({ io: { emit: (name, payload) => sent.push([name, payload]), on() {} }, getService: async (name) => (name === "UserAccountService" ? accounts : null) }, { baseDir: directory });
  await service.storage.init();
  t.after(async () => { await service.storage.db.close(); await dav.close(); await rm(directory, { recursive: true, force: true }); });
  const settle = async () => { while (service._queueRun) await service._queueRun; };
  const f = { service, dav, account, sent, settle, sync: async () => { await settle(); return service._runAccountSync(); },
    work: async () => (await service.listCalendars()).find((calendar) => calendar.name === "Work & more"),
    here: () => listed(service),
    find: async (title) => (await service.getOccurrences({ start: "2031-03-01T00:00:00.000Z", end: "2031-06-01T00:00:00.000Z" })).find((item) => item.title === title),
    waiting: () => service.storage.db.all("SELECT operation, state, last_error, next_attempt_at FROM calendar_mutations") };
  /** Here, and on another computer that reads the same account for the first time: the same. */
  f.same = async (expected) => {
    await settle();
    assert.deepEqual(await f.here(), expected, "here");
    assert.deepEqual((await f.sync()).accounts, [{ accountId: "a", ok: true, error: null }]);
    assert.deepEqual(await f.here(), expected, "here after a sync");
    assert.equal((await f.waiting()).length, 0);
    const other = new UnifiedCalendarService({ io: { emit() {}, on() {} }, getService: service.appServer.getService }, { baseDir: path.join(directory, `other-${Math.random()}`) });
    await other.storage.init();
    try { await other._runAccountSync(); assert.deepEqual(await listed(other), expected, "on another computer"); }
    finally { await other.storage.db.close(); }
  };
  return f;
}

for (const lists of [true, false]) test(`events come and go with the server, ${lists ? "by its list of changes" : "by comparing versions"}`, async (t) => {
  const f = await fixture(t, { lists });
  f.dav.put("lunch", ics(vevent("lunch", "DTSTART:20310310T120000Z", "DTEND:20310310T130000Z", "SUMMARY:Lunch\\, late", "LOCATION:Café; back", "DESCRIPTION:one\\ntwo")));
  f.dav.put("trip", ics(vevent("trip", "DTSTART;VALUE=DATE:20310311", "DTEND;VALUE=DATE:20310314", "SUMMARY:Trip")));
  f.dav.put("task", ics(["BEGIN:VTODO", "UID:task", "SUMMARY:Not an event", "END:VTODO"]));
  /** What an open window heard of this sync, beside that there was one. */
  const told = () => f.sent.splice(0).map(([name]) => name).filter((name) => name !== "calendar-sync-state-changed").sort();
  f.sent.length = 0;
  assert.equal((await f.sync()).ok, true);
  assert.deepEqual([...new Set(told())], ["calendar-calendars-changed", "calendar-events-changed"], "a new calendar and its events are not shown in an open window");
  const calendars = await f.service.listCalendars();
  assert.deepEqual(calendars.filter((calendar) => calendar.accountId === "a").map(({ name, color, capabilities }) => [name, color, capabilities.create]), [["Work & more", "#11AA33", true], ["Holidays", "#11AA33", false]]);
  const lunch = await f.find("Lunch, late");
  assert.deepEqual([lunch.location, lunch.description, lunch.startAtUtc], ["Café; back", "one\ntwo", at("10", "12")]);
  assert.deepEqual([(await f.find("Trip")).startDate, (await f.find("Trip")).endDate], ["2031-03-11", "2031-03-13"]);
  f.dav.edit("lunch", "SUMMARY:Lunch\\, late", "SUMMARY:Dinner"); f.dav.put("trip", null);
  f.dav.requests.length = 0;
  await f.sync();
  assert.deepEqual(await f.here(), [["Dinner", at("10", "12")]]);
  assert.equal((await f.find("Dinner")).id, lunch.id, "the same event");
  assert.deepEqual(told(), ["calendar-events-changed"]);
  f.dav.requests.length = 0;
  await f.sync();
  assert.ok(!f.dav.requests.some(({ text }) => text.includes("multiget")), "nothing is read again when nothing changed");
  assert.deepEqual(told(), [], "a sync that brought nothing makes no window read again");
});

test("a long first list arrives in parts, and a forgotten sync mark reads everything again", async (t) => {
  const f = await fixture(t);
  for (let index = 10; index < 23; index += 1) f.dav.put(`e${index}`, ics(vevent(`e${index}`, `DTSTART:203103${index}T090000Z`, `SUMMARY:Event ${index}`)));
  f.dav.page = 5;
  await f.sync();
  assert.equal((await f.here()).length, 13);
  f.dav.page = Infinity;
  f.dav.put("e10", null); f.dav.oldest = 1000;
  assert.equal((await f.sync()).ok, true);
  assert.equal((await f.here()).length, 12);
});

test("made, changed and deleted here: the server has it, and keeps what this program doesn't know", async (t) => {
  const f = await fixture(t);
  await f.sync();
  const calendarId = (await f.work()).id;
  const event = await f.service.createEvent({ calendarId, title: "Zürich, 100% — " + "ü".repeat(60), description: "a\nb", startAtUtc: at("10", "08"), endAtUtc: at("10", "09"), startTimezone: "Europe/Berlin", endTimezone: "Europe/Berlin", reminders: [{ method: "os_notification", minutesBefore: 15 }] });
  await f.settle();
  assert.match(f.dav.text(event.id), /DTSTART;TZID=Europe\/Berlin:20310310T090000/u);
  assert.match(f.dav.text(event.id), /BEGIN:DAYLIGHT\r\nDTSTART:20310330T020000\r\nTZOFFSETFROM:\+0100\r\nTZOFFSETTO:\+0200\r\nRRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU/u);
  await f.sync();
  assert.equal((await f.service.getEvent(event.id)).syncState, "clean");
  f.dav.edit(event.id, "END:VEVENT", "X-OTHER;P=\"a:b\":kept\r\nATTACH:https://example.test/f\r\nBEGIN:X-PART\r\nX-A:1\r\nEND:X-PART\r\nEND:VEVENT");
  await f.sync();
  await f.service.updateEvent(event.id, { title: "Short" }); await f.settle();
  for (const part of ["X-OTHER;P=\"a:b\":kept", "ATTACH:https://example.test/f", "BEGIN:X-PART\r\nX-A:1", "SUMMARY:Short", "TRIGGER:-PT15M", "DESCRIPTION:a\\nb"]) assert.ok(f.dav.text(event.id).includes(part), part);
  await f.same([["Short", at("10", "08")]]);
  await f.service.deleteEvent(event.id);
  await f.same([]);
  assert.equal(f.dav.objects.size, 0);
});

test("a server that gives no version for what it stored is asked for it", async (t) => {
  const f = await fixture(t); await f.sync(); f.dav.silent = true;
  const event = await f.service.createEvent({ calendarId: (await f.work()).id, title: "One", startAtUtc: first, endAtUtc: at("07", "10") });
  await f.settle();
  assert.equal((await f.service.getEvent(event.id)).providerEtag, "\"v1\"");
});

test("without a connection it waits; an answer that was lost makes no second event", async (t) => {
  const f = await fixture(t); await f.sync();
  const calendarId = (await f.work()).id;
  await f.dav.down();
  const event = await f.service.createEvent({ calendarId, title: "Offline", startAtUtc: first, endAtUtc: at("07", "10") });
  await f.service.updateEvent(event.id, { location: "Room 1" }); await f.settle();
  await f.dav.back();
  f.dav.answer = ({ method }) => (method === "PUT" ? "lose" : null);
  await f.service._processMutationQueue();
  assert.equal(f.dav.objects.size, 1);
  f.dav.answer = null;
  await f.sync();
  await f.same([["Offline", first]]);
  assert.equal(f.dav.objects.size, 1);
  assert.match(f.dav.text(event.id), /LOCATION:Room 1/u);
});

test("changed on the server a moment before: both changes stay", async (t) => {
  const f = await fixture(t);
  f.dav.put("a", ics(vevent("a", "DTSTART:20310307T090000Z", "DTEND:20310307T100000Z", "SUMMARY:One")));
  await f.sync();
  f.dav.edit("a", "SUMMARY:One", "SUMMARY:One\r\nLOCATION:Hall");
  await f.service.updateEvent((await f.find("One")).id, { title: "Two" });
  await f.same([["Two", first]]);
  assert.match(f.dav.text("a"), /LOCATION:Hall/u);
  // And one that comes between reading and writing.
  let once = true;
  f.dav.answer = ({ method }) => { if (method === "PUT" && once) { once = false; f.dav.edit("a", "LOCATION:Hall", "LOCATION:Attic"); } return null; };
  await f.service.updateEvent((await f.find("Two")).id, { title: "Three" });
  await f.same([["Three", first]]);
  assert.match(f.dav.text("a"), /LOCATION:Attic/u);
});

test("the same thing changed in both places waits for the person", async (t) => {
  const f = await fixture(t);
  f.dav.put("a", ics(vevent("a", "DTSTART:20310307T090000Z", "DTEND:20310307T100000Z", "SUMMARY:One")));
  await f.sync();
  await f.dav.down();
  await f.service.updateEvent((await f.find("One")).id, { title: "Mine" }); await f.settle();
  await f.dav.back();
  f.dav.edit("a", "SUMMARY:One", "SUMMARY:Theirs");
  f.dav.answer = ({ method }) => (method === "PUT" || method === "GET" ? "drop" : null);
  await f.sync(); f.dav.answer = null; await f.sync();
  const [conflict] = await f.service.listConflicts();
  assert.deepEqual([conflict.here.title, conflict.account.title], ["Mine", "Theirs"]);
  assert.match(f.dav.text("a"), /SUMMARY:Theirs/u);
  await f.service.resolveConflict(conflict.id, "local");
  await f.same([["Mine", first]]);
});

test("a refused change is kept here and shown; a full server is asked again later", async (t) => {
  const f = await fixture(t); await f.sync();
  const calendarId = (await f.work()).id;
  f.dav.answer = ({ method }) => (method === "PUT" ? { status: 403 } : null);
  const event = await f.service.createEvent({ calendarId, title: "No", startAtUtc: first, endAtUtc: at("07", "10") }); await f.settle();
  assert.deepEqual((await f.service.listFailedUploads()).map((item) => item.eventId), [event.id]);
  f.dav.answer = ({ method }) => (method === "PUT" ? { status: 507 } : null);
  await f.service.retryUploads();
  assert.deepEqual((await f.waiting()).map((row) => [row.state, row.next_attempt_at > new Date().toISOString()]), [["sending", true]], "asked first whether it arrived, then sent again");
  assert.deepEqual([await f.here(), (await f.service.listFailedUploads()).length], [[["No", first]], 0]);
});

test("one day, this and following, and the rest of a series", async (t) => {
  const f = await fixture(t);
  f.dav.put("s", ics(vevent("s", ...weekly)));
  await f.sync();
  const [a, b, c, d] = await f.service.getOccurrences({ start: "2031-03-01T00:00:00.000Z", end: "2031-06-01T00:00:00.000Z" });
  assert.equal(a.startAtUtc, first);
  await f.service.updateEvent(b.id, { startAtUtc: at("15", "11"), endAtUtc: at("15", "12"), title: "Moved" }, "event");
  await f.service.deleteEvent(c.id, "event");
  await f.same([["Standup", first], ["Moved", at("15", "11")], ["Standup", fourth]]);
  assert.match(f.dav.text("s"), /RECURRENCE-ID:20310314T090000Z/u);
  assert.match(f.dav.text("s"), /EXDATE:20310321T090000Z/u);
  await f.service.updateEvent(d.id, { title: "New" }, "following");
  await f.same([["Standup", first], ["Moved", at("15", "11")], ["New", fourth]]);
  assert.equal(f.dav.objects.size, 2);
  await f.service.deleteEvent((await f.find("Moved")).id, "following");
  await f.same([["Standup", first], ["New", fourth]]);
  await f.service.deleteEvent((await f.find("Standup")).id, "series");
  await f.same([["New", fourth]]);
});

test("a series made offline with a changed day goes up whole", async (t) => {
  const f = await fixture(t); await f.sync();
  const calendarId = (await f.work()).id;
  await f.dav.down();
  const series = await f.service.createEvent({ calendarId, title: "Class", allDay: true, startDate: "2031-03-07", endDate: "2031-03-07", recurrence: { rrule: ["RRULE:FREQ=WEEKLY;COUNT=3"] } });
  await f.service.updateEvent(`${series.id}_2031-03-14`, { allDay: true, startDate: "2031-03-15", endDate: "2031-03-15" }, "event");
  await f.service.deleteEvent(`${series.id}_2031-03-21`, "event"); await f.settle();
  await f.dav.back();
  await f.same([["Class", "2031-03-07"], ["Class", "2031-03-15"]]);
  assert.match(f.dav.text(series.id), /RECURRENCE-ID;VALUE=DATE:20310314/u);
});

test("a day changed at the server, and changed back, is followed here", async (t) => {
  const f = await fixture(t);
  f.dav.put("s", ics(vevent("s", ...weekly), vevent("s", "RECURRENCE-ID:20310314T090000Z", "DTSTART:20310314T150000Z", "DTEND:20310314T160000Z", "SUMMARY:Late")));
  await f.sync();
  assert.deepEqual(await f.here(), [["Standup", first], ["Late", at("14", "15")], ["Standup", third], ["Standup", fourth]]);
  f.dav.put("s", ics(vevent("s", ...weekly, "EXDATE:20310328T090000Z")));
  await f.sync();
  assert.deepEqual(await f.here(), [["Standup", first], ["Standup", second], ["Standup", third]]);
});

test("time zones of other programs: Windows names, long names and described ones", async (t) => {
  const f = await fixture(t);
  const zone = (id) => ["BEGIN:VTIMEZONE", `TZID:${id}`, "BEGIN:STANDARD", "DTSTART:16010101T030000", "TZOFFSETFROM:+0200", "TZOFFSETTO:+0100", "RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=-1SU;BYMONTH=10", "END:STANDARD", "BEGIN:DAYLIGHT", "DTSTART:16010101T020000", "TZOFFSETFROM:+0100", "TZOFFSETTO:+0200", "RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=-1SU;BYMONTH=3", "END:DAYLIGHT", "END:VTIMEZONE"];
  const ids = ["W. Europe Standard Time", "/mozilla.org/20050126_1/Europe/Berlin", "Customized Time Zone"];
  ids.forEach((id, index) => f.dav.put(`z${index}`, ics(zone(id), vevent(`z${index}`, `DTSTART;TZID=${id}:20310307T100000`, `DTEND;TZID=${id}:20310307T110000`, "RRULE:FREQ=WEEKLY;COUNT=5", `SUMMARY:Z${index}`))));
  await f.sync();
  for (const index of ids.keys()) assert.deepEqual((await f.here()).filter(([title]) => title === `Z${index}`).map(([, start]) => start), [first, second, third, fourth, "2031-04-04T08:00:00.000Z"], ids[index]);
});

test("guests: nobody is mailed without a yes, their answers stay, and a quiet change is refused", async (t) => {
  const f = await fixture(t);
  f.dav.put("g", ics(vevent("g", ...weekly, ...guests)));
  await f.sync();
  assert.deepEqual((await f.work()).guestNotices.choices, ["all"]);
  const day = (await f.service.getOccurrences({ start: second, end: at("14", "10") }))[0];
  for (const change of [() => f.service.updateEvent(day.id, { title: "X" }, "event", "none"), () => f.service.updateEvent(day.id, { title: "X" }, "following", "none"), () => f.service.deleteEvent(day.id, "event", "none"), () => f.service.deleteEvent(day.masterEventId, "series", "none")]) await assert.rejects(change(), { code: "GUESTS_ARE_EMAILED" });
  const calendarId = (await f.work()).id;
  await assert.rejects(f.service.importIcs(ics(vevent("i", ...weekly, ...guests)), calendarId), { code: "GUESTS_ARE_EMAILED" });
  await f.settle();
  assert.deepEqual([f.dav.mails, (await f.waiting()).length], [[], 0]);
  await f.service.updateEvent(day.id, { title: "Told" }, "event", "all");
  await f.same([["Standup", first], ["Told", second], ["Standup", third], ["Standup", fourth]]);
  assert.deepEqual(f.dav.mails, ["REQUEST"]);
  assert.equal(f.dav.text("g").match(/ATTENDEE;PARTSTAT=ACCEPTED;X-NUM-GUESTS=2:mailto:guest@example\.test/gu).length, 2);
});

test("a server without invitations mails nobody, so nothing is asked", async (t) => {
  const f = await fixture(t, { scheduling: false });
  await f.sync();
  const calendar = await f.work();
  assert.equal(calendar.guestNotices, null);
  assert.equal(await f.service.reachesGuests({ calendarId: calendar.id, notifyAttendees: "all" }), false);
});

test("an invitation is answered, for one day or for all", async (t) => {
  const f = await fixture(t);
  f.dav.put("i", ics(vevent("i", ...weekly, "ORGANIZER;CN=Ana:mailto:ana@example.test", "ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:me@example.test", "ATTENDEE;PARTSTAT=ACCEPTED:mailto:ana@example.test")));
  await f.sync();
  const [a, b] = await f.service.getOccurrences({ start: "2031-03-01T00:00:00.000Z", end: "2031-06-01T00:00:00.000Z" });
  await f.service.respondToEvent(b.id, "declined", "event"); await f.settle();
  assert.deepEqual(f.dav.text("i").match(/^ATTENDEE.*me@example\.test/gmu), ["ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:me@example.test", "ATTENDEE;PARTSTAT=DECLINED:mailto:me@example.test"]);
  await f.service.respondToEvent(a.masterEventId, "accepted"); await f.sync();
  assert.deepEqual(f.dav.text("i").match(/PARTSTAT=ACCEPTED:mailto:me@example\.test/gu).length, 2);
  assert.equal((await f.service.getEvent(a.masterEventId)).userResponse, "accepted");
  assert.deepEqual(f.dav.mails, ["REPLY", "REPLY"]);
});

test("a failed sync is said, not shown as done; a wrong address too", async (t) => {
  const f = await fixture(t);
  f.dav.password = "changed";
  const result = await f.sync();
  assert.equal(result.ok, false);
  const last = f.sent.filter(([name]) => name === "calendar-sync-state-changed").at(-1)[1];
  assert.deepEqual([last.ok, "lastSyncAt" in last], [false, false]);
  f.dav.password = "made-up";
  const provider = accountProviderRegistry.getProvider("caldav-carddav");
  assert.equal((await provider.verifyConnection(f.account, f.dav.credentials)).services.calendar.healthy, true);
  provider.calendars.accounts.clear();
  f.dav.answer = ({ method }) => (method === "OPTIONS" ? null : { status: 404 });
  const wrong = await provider.verifyConnection(f.account, f.dav.credentials);
  assert.deepEqual([wrong.services.calendar.healthy, wrong.services.calendar.error], [false, "No calendars were found at this address"]);
});

test("the password goes to no other server, and XML with a document type is not read", async (t) => {
  const f = await fixture(t), other = await caldavServer();
  t.after(() => other.close());
  f.dav.answer = ({ path }) => (path === "/" ? { status: 302, headers: { Location: `${other.origin}/dav/` } } : null);
  assert.equal((await f.sync()).ok, false);
  assert.equal(other.requests.length, 0);
  f.dav.answer = ({ method }) => (method === "PROPFIND" ? { status: 207, type: "application/xml", body: "<!DOCTYPE d [<!ENTITY a \"b\">]><d:multistatus xmlns:d=\"DAV:\">&a;</d:multistatus>" } : null);
  assert.match((await f.sync()).accounts[0].error, /document type/u);
});

test("Nextcloud's calendars are found below its address", async (t) => {
  const f = await fixture(t, { provider: "nextcloud", credentials: {} });
  const paths = new Map([["/remote.php/dav/", "/dav/"]]);
  f.dav.answer = ({ method, path: place }) => (method === "PROPFIND" && paths.has(place) ? { status: 301, headers: { Location: paths.get(place) } } : null);
  f.dav.put("a", ics(vevent("a", "DTSTART:20310307T090000Z", "SUMMARY:Cloud")));
  await f.sync();
  assert.deepEqual(await f.here(), [["Cloud", first]]);
  assert.equal((await f.work()).providerType, "nextcloud");
});

for (const lists of [true, false]) test(`an answer that isn't whole deletes nothing, ${lists ? "by its list of changes" : "by comparing versions"}`, async (t) => {
  const f = await fixture(t, { lists }), all = [["One", first], ["Two", second], ["Three", third]];
  for (const [title, at] of all) f.dav.put(title, ics(vevent(title, `DTSTART:${at.replace(/[-:]|\.000/gu, "")}`, `SUMMARY:${title}`)));
  await f.sync();
  assert.deepEqual(await f.here(), all);
  // Every event is read again; what is wrong with the answer differs.
  const touch = () => { for (const [title] of all) f.dav.edit(title, "DTSTAMP:2030", "DTSTAMP:2030"); };
  const asked = (words) => ({ text }) => text.includes(words), multiget = asked("calendar-multiget"), list = asked(lists ? "sync-collection" : "getetag");
  const NS = "xmlns:d=\"DAV:\" xmlns:c=\"urn:ietf:params:xml:ns:caldav\"", answer = (body) => ({ status: 207, type: "application/xml", body });
  const cut = [
    [multiget, answer(`<d:multistatus ${NS}><d:response><d:href>${f.dav.work}One.ics</d:href>`), false],
    [multiget, answer(`<d:multistatus ${NS}></d:multistatus>`), true], // each is asked for by itself then
    [multiget, answer(`<d:multistatus ${NS}>${all.map(([title]) => `<d:response><d:href>${f.dav.work}${title}.ics</d:href><d:status>HTTP/1.1 500 Internal Server Error</d:status></d:response>`).join("")}</d:multistatus>`), true],
    [multiget, answer(`<d:multistatus ${NS}>${all.map(([title]) => `<d:response><d:href>${f.dav.work}${title}.ics</d:href><d:propstat><d:prop><d:getetag>"x"</d:getetag><c:calendar-data>BEGIN:VCALENDAR\nBEGIN:VEVENT\nSUMMARY:${title}</c:calendar-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`).join("")}</d:multistatus>`), true],
    [list, answer(`<d:multistatus ${NS}><d:response>`), false],
    ...(lists ? [] : [[list, answer(`<d:multistatus ${NS}></d:multistatus>`), false]]),
  ];
  for (const [which, wrong, ok] of cut) {
    touch();
    f.dav.answer = (request) => (which(request) ? wrong : null);
    assert.equal((await f.sync()).ok, ok, wrong.body);
    assert.deepEqual(await f.here(), all, wrong.body);
    f.dav.answer = null;
  }
  touch();
  f.dav.answer = ({ method, text }) => (multiget({ text }) ? answer(`<d:multistatus ${NS}></d:multistatus>`) : method === "GET" ? { status: 200, type: "text/html", body: "<html>Sign in</html>" } : null);
  assert.equal((await f.sync()).ok, true);
  assert.deepEqual(await f.here(), all, "another page instead of the event");
  f.dav.answer = null; f.dav.put("Two", null);
  assert.equal((await f.sync()).ok, true);
  assert.deepEqual(await f.here(), [all[0], all[2]], "what the server says is gone goes");
});

test("when all is read again, an event that can't be read stays, with its changed days", async (t) => {
  const f = await fixture(t);
  f.dav.put("a", ics(vevent("a", ...weekly), vevent("a", "RECURRENCE-ID:20310314T090000Z", "DTSTART:20310314T110000Z", "DTEND:20310314T120000Z", "SUMMARY:Later")));
  f.dav.put("b", ics(vevent("b", "DTSTART:20310308T090000Z", "SUMMARY:Gone")));
  await f.sync();
  const before = await f.here();
  f.dav.put("b", null); f.dav.edit("a", "END:VCALENDAR", "END:VCALENDA"); f.dav.oldest = 1000;
  assert.equal((await f.sync()).ok, true);
  assert.deepEqual(await f.here(), before.filter(([title]) => title !== "Gone"));
});

test("changed without a connection, and there too: it is asked, not overwritten", async (t) => {
  const f = await fixture(t);
  for (const name of ["a", "b", "c", "d"]) f.dav.put(name, ics(vevent(name, "DTSTART:20310307T090000Z", "DTEND:20310307T100000Z", `SUMMARY:${name}`, "LOCATION:Hall")));
  await f.sync();
  const [a, b, c, d] = await Promise.all(["a", "b", "c", "d"].map((title) => f.find(title)));
  await f.dav.down();
  await f.service.updateEvent(a.id, { title: "Mine", location: "Hall" }); // the location isn't a change
  await f.service.updateEvent(b.id, { title: "Both" });
  await f.service.deleteEvent(c.id); await f.service.deleteEvent(d.id); await f.settle();
  await f.dav.back();
  f.dav.edit("a", "SUMMARY:a", "SUMMARY:Theirs"); f.dav.edit("b", "LOCATION:Hall", "LOCATION:Attic"); f.dav.edit("c", "SUMMARY:c", "SUMMARY:Still on"); f.dav.edit("d", "DTSTAMP:2030", "DTSTAMP:2031");
  f.dav.requests.length = 0;
  await f.service._processMutationQueue(); await f.settle(); // before anything was read
  assert.match(f.dav.text("a"), /SUMMARY:Theirs/u, "nothing is sent before the person chose");
  assert.match(f.dav.text("b"), /SUMMARY:Both\r\nLOCATION:Attic/u);
  assert.match(f.dav.text("c"), /SUMMARY:Still on/u);
  assert.equal(f.dav.text("d"), null, "only its version was new, so it goes");
  const conflicts = async () => Object.fromEntries((await f.service.listConflicts()).map((item) => [item.eventId, item]));
  let open = await conflicts();
  assert.deepEqual([open[a.id].fields, open[a.id].here.title, open[a.id].account.title], [["title"], "Mine", "Theirs"]);
  assert.deepEqual([open[c.id].fields, open[c.id].here.deleted, open[c.id].account.deleted, open[c.id].account.title], [["deleted", "title"], true, false, "Still on"]);
  assert.equal(Object.keys(open).length, 2);
  await f.sync();
  open = await conflicts();
  assert.equal(Object.keys(open).length, 2, "still waiting after a sync");
  await f.service.resolveConflict(open[a.id].id, "local"); await f.service.resolveConflict(open[c.id].id, "remote");
  await f.same([["Mine", first], ["Both", first], ["Still on", first]]);
  // Deleted all the same: once is enough.
  await f.dav.down(); await f.service.deleteEvent(c.id); await f.settle(); await f.dav.back();
  f.dav.edit("c", "SUMMARY:Still on", "SUMMARY:Again");
  await f.service._processMutationQueue(); await f.settle();
  await f.service.resolveConflict((await conflicts())[c.id].id, "local"); await f.settle();
  assert.equal(f.dav.text("c"), null);
  await f.same([["Mine", first], ["Both", first]]);
});

test("a day of a series, changed or deleted without a connection, and there too", async (t) => {
  const f = await fixture(t);
  f.dav.put("a", ics(vevent("a", ...weekly)));
  await f.sync();
  const days = await f.service.getOccurrences({ start: "2031-03-01T00:00:00.000Z", end: "2031-06-01T00:00:00.000Z" });
  await f.dav.down();
  await f.service.updateEvent(days[1].id, { title: "Mine" }, "event"); await f.service.deleteEvent(days[2].id, "event"); await f.service.deleteEvent(days[3].id, "event"); await f.settle();
  await f.dav.back();
  f.dav.put("a", ics(vevent("a", ...weekly), vevent("a", "RECURRENCE-ID:20310314T090000Z", "DTSTART:20310314T090000Z", "DTEND:20310314T100000Z", "SUMMARY:Theirs"), vevent("a", "RECURRENCE-ID:20310321T090000Z", "DTSTART:20310321T110000Z", "DTEND:20310321T120000Z", "SUMMARY:Standup")));
  await f.service._processMutationQueue(); await f.settle();
  const open = await f.service.listConflicts(), of = (title) => open.find((item) => item.account.title === title);
  assert.deepEqual([open.length, of("Theirs").here.title, of("Standup").here.deleted, of("Standup").account.startAtUtc], [2, "Mine", true, at("21", "11")]);
  await f.service.resolveConflict(of("Theirs").id, "remote"); await f.service.resolveConflict(of("Standup").id, "local"); await f.settle();
  await f.same([["Standup", first], ["Theirs", second]]);
});

test("changed here, deleted at the server: the person chooses, and a change isn't lost", async (t) => {
  const f = await fixture(t);
  for (const name of ["a", "b"]) f.dav.put(name, ics(vevent(name, "DTSTART:20310307T090000Z", "DTEND:20310307T100000Z", `SUMMARY:${name}`)));
  f.dav.put("s", ics(vevent("s", ...weekly)));
  await f.sync();
  await f.dav.down();
  await f.service.updateEvent((await f.find("a")).id, { title: "Kept" }); await f.service.updateEvent((await f.find("b")).id, { title: "Let go" });
  const days = (await f.service.getOccurrences({ start: "2031-03-01T00:00:00.000Z", end: "2031-06-01T00:00:00.000Z" })).filter((item) => item.title === "Standup");
  await f.service.updateEvent(days[1].id, { title: "Retro" }, "event"); await f.service.deleteEvent(days[2].id, "event"); await f.service.updateEvent(days[0].masterEventId, { location: "Hall" }, "series"); await f.settle();
  await f.dav.back();
  for (const name of ["a", "b", "s"]) f.dav.put(name, null);
  await f.service._processMutationQueue(); await f.settle(); await f.sync(); await f.sync();
  const open = await f.service.listConflicts();
  assert.deepEqual(open.map((item) => [item.title, item.fields, item.account.deleted]).sort(), [["Kept", ["deleted"], true], ["Let go", ["deleted"], true], ["Retro", ["deleted"], true], ["Standup", ["deleted"], true]]);
  const choose = (title, which) => f.service.resolveConflict(open.find((item) => item.title === title).id, which);
  await choose("Let go", "remote"); await choose("Kept", "local"); await choose("Standup", "local"); await f.settle();
  assert.equal((await f.service.listConflicts()).length, 0, "a day goes with its series");
  await f.same([["Kept", first], ["Standup", first], ["Retro", second], ["Standup", fourth]]);
});

test("a day changed here of a series that was deleted at the server stays until the person chose", async (t) => {
  for (const which of ["local", "remote"]) {
    const f = await fixture(t);
    f.dav.put("s", ics(vevent("s", ...weekly)));
    await f.sync();
    const days = await f.service.getOccurrences({ start: "2031-03-01T00:00:00.000Z", end: "2031-06-01T00:00:00.000Z" });
    await f.dav.down(); await f.service.updateEvent(days[1].id, { title: "Retro" }, "event"); await f.settle(); await f.dav.back();
    f.dav.put("s", null);
    await f.sync(); await f.sync();
    const [open] = await f.service.listConflicts();
    assert.deepEqual([open.title, open.account.deleted, await f.here()], ["Retro", true, [["Retro", second]]]);
    await f.service.resolveConflict(open.id, which); await f.settle();
    await f.same(which === "local" ? [["Retro", second]] : []);
  }
});

test("the account's version of a series takes back a split that wasn't sent yet", async (t) => {
  const f = await fixture(t);
  f.dav.put("s", ics(vevent("s", ...weekly), vevent("s", "RECURRENCE-ID:20310328T090000Z", "DTSTART:20310328T110000Z", "DTEND:20310328T120000Z", "SUMMARY:Later")));
  await f.sync();
  const days = await f.service.getOccurrences({ start: "2031-03-01T00:00:00.000Z", end: "2031-06-01T00:00:00.000Z" });
  await f.dav.down(); await f.service.updateEvent(days[2].id, { title: "Second part" }, "following"); await f.service.updateEvent(days[0].masterEventId, { title: "Mine" }, "series"); await f.settle(); await f.dav.back();
  f.dav.edit("s", "SUMMARY:Standup", "SUMMARY:Theirs");
  await f.service._processMutationQueue(); await f.settle();
  const [open] = await f.service.listConflicts();
  assert.equal(open.account.title, "Theirs");
  await f.service.resolveConflict(open.id, "remote"); await f.settle();
  await f.same([["Theirs", first], ["Theirs", second], ["Theirs", third], ["Later", at("28", "11")]]);
});

test("guests, repeat and reminder changed in both places", async (t) => {
  const f = await fixture(t, { scheduling: false }), alarm = (minutes) => ["BEGIN:VALARM", "ACTION:DISPLAY", `TRIGGER:-PT${minutes}M`, "DESCRIPTION:x", "END:VALARM"];
  f.dav.put("s", ics(vevent("s", ...weekly, ...guests, ...alarm(10))));
  await f.sync();
  const [{ masterEventId }] = await f.service.getOccurrences({ start: "2031-03-01T00:00:00.000Z", end: "2031-03-10T00:00:00.000Z" }), there = (await f.service.getEvent(masterEventId)).attendees;
  await f.dav.down();
  await f.service.updateEvent(masterEventId, { attendees: [...there.filter((guest) => guest.email !== "guest@example.test"), { email: "here@example.test" }] }, "series"); await f.settle();
  await f.dav.back();
  f.dav.edit("s", "SUMMARY:Standup", "SUMMARY:Standup\r\nATTENDEE:mailto:there@example.test");
  await f.service._processMutationQueue(); await f.settle();
  assert.deepEqual([...f.dav.text("s").matchAll(/mailto:(\w+)@/gu)].map((item) => item[1]).sort(), ["here", "me", "me", "there"]);
  assert.deepEqual((await f.service.listConflicts()).length, 0);
  await f.sync();
  await f.dav.down();
  await f.service.updateEvent(masterEventId, { recurrence: { rrule: ["RRULE:FREQ=WEEKLY;COUNT=3"] }, reminders: [{ method: "os_notification", minutesBefore: 30 }] }, "series"); await f.settle();
  await f.dav.back();
  f.dav.edit("s", "COUNT=4", "COUNT=2"); f.dav.edit("s", "-PT10M", "-PT60M");
  await f.service._processMutationQueue(); await f.settle();
  const [open] = await f.service.listConflicts();
  assert.deepEqual([open.fields.sort(), open.here.recurrence.rrule, open.account.recurrence.rrule, open.account.reminders.map((item) => item.minutesBefore)], [["recurrence", "reminders"], ["RRULE:FREQ=WEEKLY;COUNT=3"], ["RRULE:FREQ=WEEKLY;COUNT=2"], [60]]);
  await f.service.resolveConflict(open.id, "local"); await f.settle();
  await f.same([["Standup", first], ["Standup", second], ["Standup", third]]);
  assert.match(f.dav.text("s"), /TRIGGER:-PT30M/u);
});

test("a meeting kept after it was called off: its guests are invited again only to one's own", async (t) => {
  const f = await fixture(t), organizer = ["ORGANIZER:mailto:boss@example.test", "ATTENDEE;PARTSTAT=ACCEPTED:mailto:boss@example.test", "ATTENDEE;PARTSTAT=ACCEPTED:mailto:me@example.test", "ATTENDEE;PARTSTAT=ACCEPTED:mailto:guest@example.test"];
  const time = ["DTSTART:20310307T090000Z", "DTEND:20310307T100000Z"];
  f.dav.put("own", ics(vevent("own", ...time, "SUMMARY:Own", ...guests))); f.dav.put("other", ics(vevent("other", ...time, "SUMMARY:Other", ...organizer)));
  await f.sync();
  const ids = [(await f.find("Own")).id, (await f.find("Other")).id];
  await f.dav.down(); for (const id of ids) await f.service.updateEvent(id, { reminders: [{ method: "os_notification", minutesBefore: 5 }] }, "event", "all"); await f.settle(); await f.dav.back();
  f.dav.put("own", null); f.dav.put("other", null); f.dav.mails.length = 0;
  await f.service._processMutationQueue(); await f.settle();
  const open = Object.fromEntries((await f.service.listConflicts()).map((item) => [item.title, item]));
  assert.deepEqual([open.Own.guests, open.Other.guests], ["invited-again", "left-out"]);
  await f.service.resolveConflict(open.Other.id, "local"); await f.settle();
  assert.deepEqual(f.dav.mails, [], "nobody is invited to somebody else's meeting");
  const [{ text }] = f.dav.objects.values();
  assert.match(text, /SUMMARY:Other/u); assert.doesNotMatch(text, /ATTENDEE|ORGANIZER/u);
  await f.service.resolveConflict(open.Own.id, "local"); await f.settle();
  assert.deepEqual(f.dav.mails, ["REQUEST"]);
  await f.sync();
  assert.deepEqual((await f.here()).map(([title]) => title).sort(), ["Other", "Own"]);
});

test("the version kept here doesn't undo what only the account changed", async (t) => {
  const f = await fixture(t);
  f.dav.put("s", ics(vevent("s", ...weekly)));
  await f.sync();
  const [{ masterEventId }] = await f.service.getOccurrences({ start: "2031-03-01T00:00:00.000Z", end: "2031-03-10T00:00:00.000Z" });
  await f.dav.down(); await f.service.updateEvent(masterEventId, { recurrence: { rrule: ["RRULE:FREQ=WEEKLY;COUNT=3"] } }, "series"); await f.settle(); await f.dav.back();
  f.dav.edit("s", "COUNT=4", "COUNT=2"); f.dav.edit("s", "DTSTART:20310307T09", "DTSTART:20310307T11"); f.dav.edit("s", "DTEND:20310307T10", "DTEND:20310307T12"); f.dav.edit("s", "SUMMARY:Standup", "SUMMARY:Standup\r\nLOCATION:Attic");
  await f.service._processMutationQueue(); await f.settle();
  const [open] = await f.service.listConflicts();
  assert.deepEqual(open.fields, ["recurrence"]);
  await f.service.resolveConflict(open.id, "local"); await f.settle();
  await f.same([["Standup", at("07", "11")], ["Standup", at("14", "11")], ["Standup", at("21", "11")]]);
  assert.match(f.dav.text("s"), /LOCATION:Attic/u);
});

test("an answered series that is called off goes, but not a day of it that was changed here", async (t) => {
  const f = await fixture(t);
  f.dav.put("i", ics(vevent("i", ...weekly, "ORGANIZER;CN=Ana:mailto:ana@example.test", "ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:me@example.test", "ATTENDEE;PARTSTAT=ACCEPTED:mailto:ana@example.test")));
  await f.sync();
  const days = await f.service.getOccurrences({ start: "2031-03-01T00:00:00.000Z", end: "2031-06-01T00:00:00.000Z" });
  await f.dav.down();
  await f.service.respondToEvent(days[0].masterEventId, "accepted"); await f.service.updateEvent(days[1].id, { title: "Retro" }, "event", "all"); await f.settle();
  await f.dav.back(); f.dav.put("i", null);
  f.service._uploadWaiting = async () => {}; await f.sync(); delete f.service._uploadWaiting; // the account is read before anything is sent
  assert.deepEqual(await f.here(), [["Retro", second]]);
  assert.deepEqual((await f.service.listConflicts()).map((item) => [item.title, item.account.deleted, item.guests]), [["Retro", true, "left-out"]]);
});

test("an event made here while the account is being read doesn't vanish", async (t) => {
  const f = await fixture(t, { lists: false });
  f.dav.put("a", ics(vevent("a", "DTSTART:20310307T090000Z", "DTEND:20310307T100000Z", "SUMMARY:a")));
  await f.sync();
  const calendarId = (await f.work()).id, { gone } = f.service.losses;
  f.service.losses.gone = async function (id, ...given) {
    if (id === calendarId) { delete f.service.losses.gone; await f.service.createEvent({ calendarId, title: "New", startAtUtc: second, endAtUtc: at("14", "10") }); await f.settle(); }
    return gone.call(this, id, ...given);
  };
  f.dav.edit("a", "SUMMARY:a", "SUMMARY:b");
  await f.sync();
  assert.deepEqual(await f.here(), [["b", first], ["New", second]]);
});

test("many events gone or deleted at once are asked about, on either side", async (t) => {
  const names = Array.from({ length: 30 }, (_item, index) => `e${String(index).padStart(2, "0")}`), some = names.slice(0, 12);
  const fill = async (f) => { for (const name of names) f.dav.put(name, ics(vevent(name, "DTSTART:20310307T090000Z", "DTEND:20310307T100000Z", `SUMMARY:${name}`))); f.dav.put("s", ics(vevent("s", ...weekly))); await f.sync(); };
  const count = async (f) => (await f.here()).length, asked = async (f) => (await f.service.listSyncQuestions()).map((item) => [item.calendarName, item.kind, item.count]);
  for (const [choice, left] of [["keep-here", 34], ["delete-here", 22]]) {
    const f = await fixture(t); await fill(f);
    for (const name of some.slice(0, 5)) f.dav.put(name, null);
    await f.sync();
    assert.deepEqual([await count(f), await asked(f)], [29, []], "a few just go");
    for (const name of names.slice(5, 17)) f.dav.put(name, null);
    await f.sync(); await f.sync();
    assert.deepEqual([await count(f), await asked(f)], [29, [["Work & more", "gone-there", 12]]]);
    const calendarId = (await f.work()).id;
    await assert.rejects(f.service.answerSyncQuestion({ calendarId, choice: "restore" }), { code: "NO_SUCH_QUESTION" });
    if (choice === "keep-here") { // broken off halfway: the rest is asked about again
      const { keepHere } = f.service.storage; let left = 3;
      f.service.storage.keepHere = function (...given) { if (!left) throw new Error("no space"); left -= 1; return keepHere.apply(this, given); };
      await assert.rejects(f.service.answerSyncQuestion({ calendarId, choice })); f.service.storage.keepHere = keepHere;
      assert.deepEqual(await asked(f), [["Work & more", "gone-there", 9]]);
    }
    assert.equal((await f.service.answerSyncQuestion({ calendarId, choice })).count, choice === "keep-here" ? 9 : 12);
    await f.sync();
    assert.deepEqual([await count(f), await asked(f), f.dav.objects.size], [left - 5, [], 14], choice);
  }
  for (const choice of ["restore", "delete-there"]) {
    const f = await fixture(t); await fill(f);
    await f.dav.down();
    await f.service.updateEvent((await f.find("e00")).id, { location: "Attic" });
    for (const name of some) await f.service.deleteEvent((await f.find(name)).id);
    await f.settle(); await f.dav.back(); await f.sync();
    assert.deepEqual([await count(f), await asked(f), f.dav.objects.size], [22, [["Work & more", "deleted-here", 12]], 31]);
    await f.service.answerSyncQuestion({ calendarId: (await f.work()).id, choice }); await f.settle(); await f.sync();
    assert.deepEqual([await count(f), await asked(f), f.dav.objects.size], choice === "restore" ? [34, [], 31] : [22, [], 19], choice);
    if (choice === "restore") assert.match(f.dav.text("e00"), /LOCATION:Attic/u, "changed before the delete: that goes up now");
  }
});

test("a server that lists nothing empties no calendar without a yes", async (t) => {
  const f = await fixture(t, { lists: false });
  f.dav.put("s", ics(vevent("s", ...weekly), vevent("s", "RECURRENCE-ID:20310314T090000Z", "DTSTART:20310314T110000Z", "DTEND:20310314T120000Z", "SUMMARY:Later")));
  f.dav.put("a", ics(vevent("a", "DTSTART:20310308T090000Z", "DTEND:20310308T100000Z", "SUMMARY:A")));
  await f.sync();
  const all = await f.here();
  f.dav.objects.clear();
  await f.sync(); await f.sync();
  assert.deepEqual([await f.here(), (await f.service.listSyncQuestions()).map((item) => [item.kind, item.count])], [all, [["gone-there", 2]]]);
  await f.service.answerSyncQuestion({ calendarId: (await f.work()).id, choice: "keep-here" });
  await f.sync();
  assert.deepEqual(await f.here(), all, "kept on this computer, with the changed day");
});

test("an event with a date there isn't stops neither the others nor the calendar", async (t) => {
  const f = await fixture(t), day = (uid, date, ...more) => ics(vevent(uid, `DTSTART:${date}T120000Z`, ...more, `SUMMARY:${uid}`));
  f.dav.put("one", day("one", "20310310", "DTEND:20310310T130000Z")); f.dav.put("bad", day("bad", "20319910")); f.dav.put("two", day("two", "20310311", "DTEND:20310311T130000Z"));
  assert.equal((await f.sync()).ok, true);
  assert.deepEqual(await f.here(), [["one", at("10", "12")], ["two", at("11", "12")]]);
  f.dav.put("one", day("one", "20319910")); await f.sync();
  assert.deepEqual(await f.here(), [["one", at("10", "12")], ["two", at("11", "12")]], "one that was fine before stays as it was");
});

test("a list of changes without an end fails, and deletes nothing", async (t) => {
  const f = await fixture(t);
  f.dav.put("one", ics(vevent("one", "DTSTART:20310310T120000Z", "DTEND:20310310T130000Z", "SUMMARY:One"))); await f.sync();
  let mark = 0;
  f.dav.answer = ({ path: place, text }) => (text.includes("sync-collection") ? { status: 207, type: "application/xml", body: `<d:multistatus xmlns:d="DAV:"><d:response><d:href>${place}</d:href><d:status>HTTP/1.1 507 Insufficient Storage</d:status></d:response><d:sync-token>m${mark += 1}</d:sync-token></d:multistatus>` } : null);
  assert.equal((await f.sync()).ok, false);
  f.dav.answer = null;
  assert.deepEqual([await f.here(), mark % 1000], [[["One", at("10", "12")]], 0]);
});
