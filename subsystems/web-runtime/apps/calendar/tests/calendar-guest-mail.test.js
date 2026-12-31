// Spec: docs/usage.md, "Guests and email". The person's choice about mailing the guests reaches the account, and the
// app asks for it wherever an event with guests is saved or deleted.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import UnifiedCalendarService from "../../system-ui-server/src/server/services/UnifiedCalendarService.js";
import GoogleProvider from "../../system-ui-server/src/server/accounts/providers/GoogleProvider.js";
import { accountProviderRegistry } from "../../system-ui-server/src/server/accounts/AccountProviderRegistry.js";
import { EventEditorModal } from "../src/client/components/EventEditorModal.js";
import { OsCalendarApp } from "../src/client/components/OsCalendarApp.js";

const guests = [{ email: "ana@example.org" }];
const times = { startAtUtc: "2031-03-14T09:00:00.000Z", endAtUtc: "2031-03-14T10:00:00.000Z" };

/** The service with one online calendar; every request to the account is recorded, none is sent. */
async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "appmage-guest-mail-"));
  const accounts = { getAccount: () => ({ id: "acc", providerId: "google" }), getCredentials: async () => ({ accessToken: "made-up" }), storeCredentials: async () => {} };
  const service = new UnifiedCalendarService({ io: { emit() {}, on() {} }, getService: async () => accounts }, { baseDir: directory });
  const provider = accountProviderRegistry.getProvider("google");
  const urls = [];
  const answer = (kind) => async (url) => { urls.push([kind, new URL(url).searchParams.get("sendUpdates")]); return { id: "remote-1", etag: "e" }; };
  Object.assign(provider, { _httpPost: answer("create"), _httpPatch: answer("update"), _httpDelete: answer("delete"), _httpGet: async () => ({ id: "remote-1", etag: "e" }) });
  t.after(async () => { for (const name of ["_httpGet", "_httpPost", "_httpPatch", "_httpDelete"]) delete provider[name]; await service.storage.db.close(); await rm(directory, { recursive: true, force: true }); });
  await service.storage.init();
  const local = await service.storage.ensureDefaultLocalCalendar();
  const online = await service.storage.createCalendar({ accountId: "acc", providerType: "google", providerCalendarId: "main", name: "Work", isVisible: true, capabilities: { create: true } });
  const process = service._processMutationQueue.bind(service);
  service._processMutationQueue = async () => {}; // uploaded below, one step at a time
  return { service, local, online, urls, upload: async () => { await process(); return urls.splice(0); } };
}

test("create, change and delete give the account the person's choice", async (t) => {
  const { service, online, upload } = await fixture(t);
  for (const [notifyAttendees, sent] of [["none", "none"], ["external_only", "externalOnly"], ["all", "all"], ["default", "all"], [undefined, "all"]]) {
    const event = await service.createEvent({ calendarId: online.id, title: "Lunch", ...times, attendees: guests, notifyAttendees });
    assert.deepEqual(await upload(), [["create", sent]], `create, ${notifyAttendees}`);
    await service.updateEvent(event.id, { location: "Cafe" }, "event", notifyAttendees);
    assert.deepEqual(await upload(), [["update", sent]], `update, ${notifyAttendees}`);
    await service.deleteEvent(event.id, "event", notifyAttendees);
    assert.deepEqual(await upload(), [["delete", sent]], `delete, ${notifyAttendees}`);
  }
});

test("a guest somebody else added in the account stays; who was taken off here goes", async (t) => {
  const { service, online, upload } = await fixture(t);
  const provider = accountProviderRegistry.getProvider("google");
  const event = await service.createEvent({ calendarId: online.id, title: "Lunch", ...times, attendees: [...guests, { email: "bob@example.org" }] });
  await upload();
  // As the account has it now: somebody else added Cid, and Ana has accepted.
  let there = [{ email: "Ana@example.org", responseStatus: "accepted" }, { email: "bob@example.org" }, { email: "cid@example.org" }];
  const patch = provider._httpPatch, emails = () => there.map((guest) => guest.email);
  provider._httpGet = async () => ({ id: "remote-1", etag: "e", attendees: there });
  provider._httpPatch = async (url, body, ...rest) => { there = JSON.parse(body).attendees ?? there; return patch(url, body, ...rest); };
  t.after(() => { delete provider._httpGet; });
  await service.updateEvent(event.id, { title: "Long lunch", attendees: [...guests, { email: "bob@example.org" }] }); // as the editor saves a new title
  await upload();
  assert.deepEqual(emails(), ["Ana@example.org", "bob@example.org", "cid@example.org"]);
  await service.updateEvent(event.id, { attendees: [...guests, { email: "dora@example.org" }] });
  await upload();
  assert.deepEqual([emails(), there[0].responseStatus], [["Ana@example.org", "cid@example.org", "dora@example.org"], "accepted"]);
});

test("importing a file mails nobody", async (t) => {
  const { service, online, upload } = await fixture(t);
  await service.importIcs("BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nSUMMARY:Lunch\r\nDTSTART:20310314T090000Z\r\nDTEND:20310314T100000Z\r\nATTENDEE:mailto:ana@example.org\r\nEND:VEVENT\r\nEND:VCALENDAR", online.id);
  assert.deepEqual(await upload(), [["create", "none"]]);
});

test("whether guests are reached: never from a local calendar, always where the account shows them the event", async (t) => {
  const { service, local, online } = await fixture(t);
  assert.equal(await service.reachesGuests({ calendarId: null, notifyAttendees: "all" }), false, "the default calendar is local");
  assert.equal(await service.reachesGuests({ calendarId: local.id, notifyAttendees: "all" }), false);
  for (const notifyAttendees of ["all", "external_only", "default", "none", undefined]) assert.equal(await service.reachesGuests({ calendarId: online.id, notifyAttendees }), true, `${notifyAttendees}`);
  assert.equal(await service.reachesGuests({ calendarId: "gone", notifyAttendees: "none" }), true);
  const provider = accountProviderRegistry.getProvider("google"), own = provider.guestNotices;
  try {
    provider.guestNotices = { choices: { all: "all", none: "none" }, quietReachesGuests: false };
    assert.equal(await service.reachesGuests({ calendarId: online.id, notifyAttendees: "none" }), false, "an account that then tells guests nothing");
    assert.equal(await service.reachesGuests({ calendarId: online.id, notifyAttendees: "all" }), true);
    provider.guestNotices = { choices: { all: "all" }, quietReachesGuests: false };
    assert.equal(await service.reachesGuests({ calendarId: online.id, notifyAttendees: "none" }), true, "a choice the account doesn't have");
    provider.guestNotices = undefined;
    assert.equal(await service.reachesGuests({ calendarId: online.id, notifyAttendees: "none" }), true, "an account that says nothing");
  } finally { provider.guestNotices = own; }
  const listed = await service.listCalendars();
  assert.equal(listed.find((calendar) => calendar.id === local.id).guestNotices, null);
  assert.deepEqual(listed.find((calendar) => calendar.id === online.id).guestNotices, { choices: ["all", "external_only", "none"], quietReachesGuests: true });
});

test("a provider that uploads events says what guests get", () => {
  const silent = [...accountProviderRegistry._providers.values()].filter(({ instance }) => instance?.createCalendarEvent && !instance.guestNotices?.choices?.all);
  assert.deepEqual(silent.map(({ Class }) => Class.id), []);
  assert.ok(new GoogleProvider().guestNotices.quietReachesGuests);
});

// ---- the app ------------------------------------------------------------------------------------------------------------------
function element() {
  const children = new Map();
  return { innerHTML: "", textContent: "", style: {}, dataset: {}, value: "", checked: false,
    querySelector(selector) { if (!children.has(selector)) children.set(selector, element()); return children.get(selector); },
    querySelectorAll() { return []; }, appendChild() {}, remove() {}, setAttribute() {}, getAttribute() { return null; }, focus() {}, addEventListener() {} };
}
const calendars = [{ id: "local", name: "Local", providerType: "local", guestNotices: null }, { id: "work", name: "Work", providerType: "google", guestNotices: { choices: ["all", "external_only", "none"], quietReachesGuests: true } }];

async function editor(initial, act) {
  const prior = globalThis.document, saved = [];
  const root = element();
  globalThis.document = { querySelector: () => null, createElement: () => root, body: { appendChild() {} } };
  try {
    EventEditorModal.show(initial, { state: { calendars }, getDefaultCalendarId: () => "work", execute: async (...call) => saved.push(call) });
    const at = (id) => root.querySelector(id);
    Object.assign(at("#event-calendar"), { value: initial.calendarId || "work" });
    at("#event-start-date").value = "2031-03-14"; at("#event-start-time").value = "09:00"; at("#event-end-time").value = "10:00"; at("#event-repeat").value = "none"; at("#event-reminder").value = "10";
    await act?.(at);
    await at("#event-editor-form").onsubmit({ preventDefault() {} });
    return { at, input: saved[0][1] };
  } finally { globalThis.document = prior; }
}

test("the editor asks about guests, starts at all guests, and sends the choice", async () => {
  const event = { id: "e1", calendarId: "work", title: "Lunch", ...times, attendees: guests };
  const { at, input } = await editor(event);
  assert.equal(at("#guest-mail-wrapper").style.display, "block");
  assert.match(at("#event-guest-mail").innerHTML, /value="all" selected[\s\S]*value="external_only"[\s\S]*value="none"/u);
  assert.equal(input.notifyAttendees, "all");
  const quiet = await editor(event, (find) => { find("#event-guest-mail").value = "none"; find("#event-guest-mail").onchange(); });
  assert.equal(quiet.input.notifyAttendees, "none");
  assert.match(quiet.at("#guest-mail-note").textContent, /can still appear in their calendar/u);
});

test("the editor asks nothing without guests, and says that a local calendar mails nobody", async () => {
  const alone = await editor({ id: "e1", calendarId: "work", ...times, attendees: [{ email: "me@example.org", isSelf: true }] });
  assert.deepEqual([alone.at("#guest-mail-wrapper").style.display, alone.input.notifyAttendees], ["none", "none"]);
  const local = await editor({ id: "e1", calendarId: "local", ...times, attendees: guests });
  assert.deepEqual([local.at("#event-guest-mail").style.display, local.input.notifyAttendees], ["none", "none"]);
  assert.match(local.at("#guest-mail-note").textContent, /doesn't email guests/u);
});

test("deleting an event with guests asks whether to mail them; cancel deletes nothing", async () => {
  const prior = globalThis.window;
  const run = async (occ, answer) => {
    const asked = [], calls = [];
    globalThis.window = { Logger: class { warn() {} }, AppMageDialog: { request: async (request) => { asked.push(request); return answer; } } };
    const app = Object.create(OsCalendarApp.prototype);
    Object.assign(app, { store: { state: { calendars }, execute: async (...call) => calls.push(call) }, _showToast() {} });
    const done = await app._confirmDelete(occ);
    return { asked, calls, done };
  };
  try {
    const occ = { id: "e1", calendarId: "work", title: "Lunch", attendees: guests };
    for (const choice of ["all", "none"]) {
      const { asked, calls } = await run(occ, { action: choice, payload: { value: choice } });
      assert.deepEqual(asked[0].actions.map((action) => action.value), ["cancel", "none", "all"]);
      assert.deepEqual(calls.map(([id, input]) => [id, input.notifyAttendees]), [["calendar.event.delete", choice]]);
    }
    for (const answer of [null, { action: "cancel" }]) assert.deepEqual((await run(occ, answer)).calls, []);
    const alone = await run({ ...occ, attendees: [] }, true);
    assert.deepEqual([alone.asked[0].type, alone.calls[0][1].notifyAttendees], ["confirm", "none"]);
  } finally { globalThis.window = prior; }
});
