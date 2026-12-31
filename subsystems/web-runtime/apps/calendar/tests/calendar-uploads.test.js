// Spec: docs/usage.md, "Changes on their way to an online calendar". Real service, SQLite and Google provider; its
// HTTP calls go to a local fake of the account.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import UnifiedCalendarService from "../../system-ui-server/src/server/services/UnifiedCalendarService.js";
import GoogleProvider from "../../system-ui-server/src/server/accounts/providers/GoogleProvider.js";
import { accountProviderRegistry } from "../../system-ui-server/src/server/accounts/AccountProviderRegistry.js";
import { uploadNote } from "../src/client/components/EventDetailModal.js";

const refusal = (status, message = "refused") => Object.assign(new Error(`${status} ${message}`), { status });
const offline = () => new TypeError("fetch failed");

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "appmage-uploads-"));
  const account = { events: new Map(), sent: [], answer: null };
  const provider = new GoogleProvider();
  const send = (method) => async (address, body) => {
    const id = decodeURIComponent(new URL(address).pathname.split("/events/")[1] || "") || null;
    const event = method === "POST" || method === "PATCH" ? JSON.parse(body) : {}; // the others pass the sign-in here
    account.sent.push([method, event.summary ?? null]);
    await new Promise((done) => setTimeout(done, 5));
    const outcome = await account.answer?.(method, event, id);
    if (outcome instanceof Error && !outcome.afterwards) throw outcome;
    if (method === "POST") {
      const at = event.id || `made-by-account-${account.events.size}`;
      if (account.events.has(at)) throw refusal(409, "The requested identifier already exists.");
      account.events.set(at, { ...event, id: at });
      if (outcome instanceof Error) throw outcome; // stored there, the answer got lost
      return account.events.get(at);
    }
    if (!account.events.has(id)) throw refusal(404);
    if (method === "GET") return account.events.get(id);
    if (method === "DELETE") { account.events.delete(id); return {}; }
    account.events.set(id, { ...account.events.get(id), ...event, id });
    if (outcome instanceof Error) throw outcome;
    return account.events.get(id);
  };
  Object.assign(provider, { _httpPost: send("POST"), _httpGet: send("GET"), _httpPatch: send("PATCH"), _httpDelete: send("DELETE") });
  accountProviderRegistry.getProvider = () => provider;
  let connectivity = null;
  const services = {
    UserAccountService: { getAccount: () => ({ id: "a", providerId: "google" }), getAccounts: () => [], listAccounts: () => [], getCredentials: async () => ({ accessToken: "made-up" }), storeCredentials: async () => {} },
    PlatformCapabilityService: { onConnectivity: (listener) => { connectivity = listener; return () => {}; } },
  };
  const service = new UnifiedCalendarService({ io: { emit() {}, on() {} }, getService: async (name) => services[name] }, { baseDir: directory });
  await service.storage.init();
  const calendar = await service.storage.createCalendar({ name: "Work", providerType: "google", accountId: "a", providerCalendarId: "work@example.test" });
  t.after(async () => { delete accountProviderRegistry.getProvider; await service.reminderEngine?.stop(); clearTimeout(service.syncTimer); clearInterval(service.syncTimer); await service.storage.db.close(); await rm(directory, { recursive: true, force: true }); });
  const make = (title) => service.createEvent({ calendarId: calendar.id, title, startAtUtc: "2031-01-10T09:00:00.000Z", endAtUtc: "2031-01-10T10:00:00.000Z" });
  const settle = async () => { while (service._queueRun) await service._queueRun; };
  return { service, account, make, settle, upload: async () => { await service._processMutationQueue(); await settle(); }, titles: () => [...account.events.values()].map((event) => event.summary).sort(),
    connectivity: (state) => connectivity({ state }), state: async (id) => (await service.storage.getEvent(id))?.syncState,
    later: () => service.storage.db.prepare("UPDATE calendar_mutations SET next_attempt_at = '2020-01-01T00:00:00.000Z' WHERE next_attempt_at IS NOT NULL").run([]) };
}

test("offline for long, nothing is given up; back online it goes up once", async (t) => {
  const f = await fixture(t);
  f.account.answer = offline;
  const event = await f.make("Trip");
  for (let i = 0; i < 9; i++) await f.upload();
  assert.deepEqual([await f.state(event.id), await f.service.listFailedUploads()], ["pending_create", []]);
  f.account.answer = null;
  await f.upload();
  assert.deepEqual([f.titles(), await f.state(event.id)], [["Trip"], "clean"]);
});

test("two runs at the same time send a change once", async (t) => {
  const f = await fixture(t);
  await f.make("Lunch");
  await Promise.all([f.upload(), f.upload(), f.upload()]);
  assert.deepEqual(f.account.sent, [["POST", "Lunch"]]);
});

test("an event whose confirmation was lost is not made twice", async (t) => {
  const f = await fixture(t);
  f.account.answer = () => Object.assign(offline(), { afterwards: true });
  const event = await f.make("Dentist");
  await f.settle();
  f.account.answer = null;
  await f.upload();
  assert.deepEqual([f.titles(), await f.state(event.id)], [["Dentist"], "clean"]);
});

test("changes made before the event is up arrive in their order, and a delete too", async (t) => {
  const f = await fixture(t);
  f.account.answer = offline;
  const kept = await f.make("One"), gone = await f.make("Gone");
  await f.service.updateEvent(kept.id, { title: "Two" });
  await f.service.updateEvent(kept.id, { title: "Three" });
  await f.service.deleteEvent(gone.id);
  await f.settle();
  f.account.answer = null;
  await f.upload();
  assert.deepEqual([f.titles(), await f.state(kept.id)], [["Three"], "clean"]);
});

test("more changes than one batch all go up in one run", async (t) => {
  const f = await fixture(t);
  f.account.answer = offline;
  for (let i = 0; i < 25; i++) await f.make(`Event ${i}`);
  await f.settle();
  f.account.answer = null;
  await f.upload();
  assert.equal(f.titles().length, 25);
});

test("a busy account is asked again later, not at every run, and costs nothing", async (t) => {
  const f = await fixture(t);
  f.account.answer = () => refusal(503);
  const event = await f.make("Busy");
  await f.settle();
  const asked = f.account.sent.length;
  await f.upload(); await f.upload();
  assert.equal(f.account.sent.length, asked);
  for (let i = 0; i < 9; i++) { await f.later(); await f.upload(); }
  assert.deepEqual([await f.state(event.id), await f.service.listFailedUploads()], ["pending_create", []]);
  f.account.answer = () => refusal(403, "Rate Limit Exceeded");
  await f.later(); await f.upload();
  assert.equal(await f.state(event.id), "pending_create");
  f.account.answer = null;
  await f.later(); await f.upload();
  assert.deepEqual(f.titles(), ["Busy"]);
});

test("a refused change stays, says so, and goes up with Try again", async (t) => {
  const f = await fixture(t);
  f.account.answer = () => refusal(400);
  const event = await f.make("Refused");
  await f.settle();
  assert.equal(await f.state(event.id), "upload_failed");
  assert.deepEqual((await f.service.listFailedUploads()).map(({ eventId, title, calendarName, operation }) => [eventId, title, calendarName, operation]), [[event.id, "Refused", "Work", "create"]]);
  assert.equal(uploadNote(await f.service.storage.getEvent(event.id)).failed, true);
  assert.deepEqual(await f.service.retryUploads(), { retried: 1, failed: 1 });
  f.account.answer = null;
  assert.deepEqual(await f.service.retryUploads({ eventId: event.id }), { retried: 1, failed: 0 });
  assert.deepEqual([f.titles(), await f.state(event.id), uploadNote(await f.service.storage.getEvent(event.id))], [["Refused"], "clean", null]);
});

test("a refused delete shows the event again; a later change sends a refused one too", async (t) => {
  const f = await fixture(t);
  const event = await f.make("Stay");
  await f.settle();
  f.account.answer = () => refusal(403, "Forbidden");
  await f.service.deleteEvent(event.id);
  await f.settle();
  assert.equal(await f.state(event.id), "upload_failed");
  f.account.answer = null;
  await f.service.deleteEvent(event.id);
  await f.settle();
  assert.deepEqual([f.titles(), await f.service.storage.getEvent(event.id)], [[], null]);
});

test("deleting an event the account refused removes it here", async (t) => {
  const f = await fixture(t);
  f.account.answer = () => refusal(400);
  const event = await f.make("Never up");
  await f.settle();
  await f.service.deleteEvent(event.id);
  await f.settle();
  assert.deepEqual([await f.service.storage.getEvent(event.id), await f.service.listFailedUploads()], [null, []]);
});

test("coming back online sends what waited, without waiting for the next round", async (t) => {
  const f = await fixture(t);
  await f.service.initialize();
  f.connectivity("unavailable");
  f.account.answer = offline;
  await f.make("Waited");
  await f.settle();
  f.account.answer = null;
  f.connectivity("available");
  for (let i = 0; i < 100 && !f.titles().length; i++) await new Promise((done) => setTimeout(done, 10));
  assert.deepEqual(f.titles(), ["Waited"]);
});

// Spec: "Going back to the previous version". Version 0.3.0 sends what is "pending" or "retry", without an id of its own.
test("a new event that may be in the account already is left alone by the previous version, and sent once by this one", async (t) => {
  const f = await fixture(t);
  const waiting = async () => (await f.service.storage.db.all("SELECT state FROM calendar_mutations")).map((row) => row.state);
  f.account.answer = () => Object.assign(new Error("connect"), { code: "ENOTFOUND" });
  await f.make("Trip"); await f.upload();
  assert.deepEqual(await waiting(), ["retry"], "it never left this computer");
  f.account.answer = () => Object.assign(new Error("socket hang up"), { code: "ECONNRESET", afterwards: true });
  await f.upload();
  assert.deepEqual(await waiting(), ["sending"]);
  f.account.answer = () => Object.assign(new Error("connect"), { code: "ENOTFOUND" });
  await f.upload();
  assert.deepEqual(await waiting(), ["sending"], "a later try that never left doesn't make it certain");
  f.account.answer = null;
  await f.upload();
  assert.deepEqual([await waiting(), f.titles()], [[], ["Trip"]]);
});

test("a change that arrived though its answer was lost isn't sent again", async (t) => {
  const f = await fixture(t);
  const event = await f.make("Lunch");
  await f.settle();
  f.account.answer = (method) => (method === "PATCH" ? Object.assign(offline(), { afterwards: true }) : null);
  await f.service.updateEvent(event.id, { title: "Late lunch" }); await f.settle();
  f.account.answer = null; f.account.sent.length = 0;
  await f.upload();
  assert.deepEqual([f.titles(), await f.state(event.id), f.account.sent.filter(([method]) => method !== "GET")], [["Late lunch"], "clean", []]);
});

test("an event without a time, or with an impossible one, is refused before it is saved; an end that is left out is filled in", async (t) => {
  const f = await fixture(t);
  const calendarId = (await f.service.storage.getCalendars()).find((c) => c.name === "Work").id, start = "2031-01-10T09:00:00.000Z";
  for (const time of [{}, { endAtUtc: start }, { allDay: true }, { allDay: true, startAtUtc: start }, { startAtUtc: "tomorrow" }, { startAtUtc: start, endAtUtc: "2031-01-10T08:00:00.000Z" }, { allDay: true, startDate: "2031-01-10", endDate: "2031-01-09" }])
    for (const calendar of [calendarId, null]) await assert.rejects(f.service.createEvent({ calendarId: calendar, title: "x", ...time }), { code: "EVENT_TIME_INVALID" }, JSON.stringify(time));
  assert.deepEqual(await f.service.searchEvents("x"), []);
  const timed = await f.service.createEvent({ calendarId, title: "Call", startAtUtc: start }), day = await f.service.createEvent({ calendarId, title: "Fair", startDate: "2031-01-11" });
  assert.deepEqual([timed.endAtUtc, day.allDay, day.endDate], ["2031-01-10T10:00:00.000Z", true, "2031-01-11"]);
  await f.settle();
  assert.deepEqual(f.titles(), ["Call", "Fair"]);
  await assert.rejects(f.service.updateEvent(timed.id, { startAtUtc: null, endAtUtc: null }), { code: "EVENT_TIME_INVALID" });
  await assert.rejects(f.service.updateEvent(timed.id, { endAtUtc: "2031-01-10T08:00:00.000Z" }), { code: "EVENT_TIME_INVALID" });
  await f.service.updateEvent(timed.id, { title: "Call Ada" }); await f.settle();
  assert.deepEqual([f.titles(), (await f.service.getEvent(timed.id)).startAtUtc], [["Call Ada", "Fair"], start]);
});

test("a change that can never be sent is shown as failed and holds up no other", async (t) => {
  const f = await fixture(t);
  f.account.answer = (_method, event) => (event.summary === "Broken" ? new TypeError("Cannot read properties of null (reading 'date')") : null);
  const broken = await f.make("Broken"), next = await f.make("Next");
  await f.upload();
  assert.deepEqual([f.titles(), await f.state(next.id), await f.state(broken.id)], [["Next"], "clean", "upload_failed"]);
  assert.deepEqual((await f.service.listFailedUploads()).map((item) => item.title), ["Broken"]);
  f.account.answer = null;
  assert.deepEqual(await f.service.retryUploads({ eventId: broken.id }), { retried: 1, failed: 0 });
  assert.deepEqual(f.titles(), ["Broken", "Next"]);
});

test("a fault of unknown kind keeps its change waiting, and the others go up", async (t) => {
  const f = await fixture(t);
  f.account.answer = (_method, event) => (event.summary === "Odd" ? new Error("something odd") : null);
  const odd = await f.make("Odd"); await f.make("Next");
  await f.upload();
  assert.deepEqual([f.titles(), await f.state(odd.id)], [["Next"], "pending_create"]);
});

test("a change that gives an event a start alone gives it an end too", async (t) => {
  const f = await fixture(t), start = "2031-01-10T09:00:00.000Z", end = "2031-01-10T10:00:00.000Z";
  const calendarId = (await f.service.storage.getCalendars()).find((c) => c.name === "Work").id;
  const time = async (id) => { const { allDay, startAtUtc, endAtUtc } = await f.service.getEvent(id); return [Boolean(allDay), startAtUtc, endAtUtc]; };
  const day = await f.service.createEvent({ calendarId, title: "Day", startDate: "2031-01-10" });
  await f.service.updateEvent(day.id, { startAtUtc: start });
  const old = await f.service.storage.createEvent({ calendarId, title: "Old", syncState: "clean" });
  await f.service.updateEvent(old.id, { startAtUtc: start });
  const call = await f.make("Call");
  await f.service.updateEvent(call.id, { endAtUtc: null });
  for (const { id } of [day, old, call]) assert.deepEqual(await time(id), [false, start, end]);
  const back = await f.make("Back");
  await f.service.updateEvent(back.id, { allDay: true, startDate: "2031-01-12" });
  assert.equal((await f.service.getEvent(back.id)).endDate, "2031-01-12");
});

test("a new start alone changes an event between all-day and a time, as often as it is done", async (t) => {
  const f = await fixture(t), { id } = await f.make("Turns");
  const now = async () => { const event = await f.service.getEvent(id); return event.allDay ? [event.startDate, event.endDate] : [event.startAtUtc, event.endAtUtc]; };
  for (const day of ["12", "13"]) {
    await f.service.updateEvent(id, { startDate: `2031-01-${day}` });
    assert.deepEqual(await now(), [`2031-01-${day}`, `2031-01-${day}`]);
    await f.service.updateEvent(id, { startAtUtc: `2031-01-${day}T14:00:00.000Z` });
    assert.deepEqual(await now(), [`2031-01-${day}T14:00:00.000Z`, `2031-01-${day}T15:00:00.000Z`]);
  }
});

test("an event without a time from an earlier version is shown as failed, holds up no other, and goes up once it has a time", async (t) => {
  const f = await fixture(t), { storage } = f.service;
  const calendarId = (await storage.getCalendars()).find((c) => c.name === "Work").id;
  const earlier = async (title) => {
    const event = await storage.createEvent({ calendarId, title, syncState: "pending_create" });
    await storage.enqueueMutation({ eventId: event.id, calendarId, operation: "create", scope: "event", payload: { title } });
    return event;
  };
  const kept = await earlier("Kept"), dropped = await earlier("Dropped"); await f.make("Next");
  await f.upload();
  assert.deepEqual(f.account.sent.filter(([method]) => method === "POST"), [["POST", "Next"]], "it isn't even sent, whatever the account would say");
  assert.deepEqual((await f.service.listFailedUploads()).map((item) => item.title).sort(), ["Dropped", "Kept"]);
  await f.service.updateEvent(kept.id, { startAtUtc: "2031-01-10T09:00:00.000Z" }); await f.settle();
  await f.service.deleteEvent(dropped.id); await f.settle();
  assert.deepEqual([f.titles(), await f.state(kept.id), await f.service.listFailedUploads()], [["Kept", "Next"], "clean", []]);
  const sent = [...f.account.events.values()].find((event) => event.summary === "Kept");
  assert.equal(Date.parse(sent.end.dateTime) - Date.parse(sent.start.dateTime), 3600_000);
});

test("a fault nobody knows is tried with longer and longer pauses, then the person is told", async (t) => {
  const f = await fixture(t);
  f.account.answer = () => new Error("something odd");
  const odd = await f.make("Odd"); await f.settle();
  f.account.sent.length = 0; await f.upload();
  assert.deepEqual(f.account.sent, [], "not again at once");
  for (let i = 0; i < 6; i++) { await f.later(); await f.upload(); }
  assert.deepEqual(await f.service.listFailedUploads(), []);
  await f.later(); await f.upload();
  assert.deepEqual([(await f.service.listFailedUploads()).map((item) => item.title), await f.state(odd.id)], [["Odd"], "upload_failed"]);
});

test("a sign-in page instead of an answer lets the whole account wait, and costs no try", async (t) => {
  const f = await fixture(t);
  f.account.answer = offline; await f.make("One"); await f.make("Two"); await f.settle();
  for (const fault of [new SyntaxError("Unexpected token '<'"), Object.assign(new Error("certificate"), { code: "SELF_SIGNED_CERT_IN_CHAIN" })]) {
    f.account.answer = () => fault; f.account.sent.length = 0;
    await f.upload();
    assert.equal(f.account.sent.filter(([method]) => method !== "GET").length <= 1, true, String(fault));
    assert.equal(new Set(f.account.sent.map(([, title]) => title)).has("Two"), false);
  }
  f.account.answer = null; await f.upload();
  assert.deepEqual(f.titles(), ["One", "Two"]);
});

test("a sign-in that can't be read ends the run for its account alone", async (t) => {
  const f = await fixture(t), { storage } = f.service, services = await f.service.appServer.getService("UserAccountService");
  const read = services.getCredentials;
  services.getCredentials = async (id) => { if (id === "a") throw new Error("keyring locked"); return read(id); };
  const second = await storage.createCalendar({ name: "Home", providerType: "google", accountId: "b", providerCalendarId: "home@example.test" });
  const one = await f.make("One");
  await f.service.createEvent({ calendarId: second.id, title: "Other", startAtUtc: "2031-01-10T09:00:00.000Z" });
  await f.upload();
  assert.deepEqual([f.titles(), await f.state(one.id)], [["Other"], "pending_create"]);
  services.getCredentials = read; await f.upload();
  assert.deepEqual(f.titles(), ["One", "Other"]);
});

test("an imported event that ends before it starts ends at its start, and the rest of the file comes too", async (t) => {
  const f = await fixture(t);
  const entry = (uid, title, from, to) => ["BEGIN:VEVENT", `UID:${uid}`, `SUMMARY:${title}`, `DTSTART:${from}`, `DTEND:${to}`, "END:VEVENT"];
  const file = ["BEGIN:VCALENDAR", "VERSION:2.0", ...entry("1", "Wrong", "20310110T090000Z", "20310110T080000Z"), ...entry("2", "Right", "20310111T090000Z", "20310111T100000Z"), "END:VCALENDAR"].join("\r\n");
  const { events } = await f.service.importIcs(file);
  assert.deepEqual(events.map((event) => [event.title, event.endAtUtc]), [["Wrong", "2031-01-10T09:00:00.000Z"], ["Right", "2031-01-11T10:00:00.000Z"]]);
});
