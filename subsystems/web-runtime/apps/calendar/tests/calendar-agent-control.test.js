import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { CalendarStateStore } from "../src/client/CalendarStateStore.js";
import { CalendarModel } from "../src/client/CalendarModel.js";
import { calendarComponent, destroyCalendarComponent } from "./helpers/calendar-component-fixture.js";
import { RecurrenceEngine } from "../../system-ui-server/src/server/calendar/RecurrenceEngine.js";
import { esc, safeUrl } from "../src/client/escape.js";
import { isoLocalDate, shiftMonth } from "../src/client/dates.js";

// Node has no localStorage: give the store an in-memory one so persisted preferences behave as in the app.
globalThis.localStorage ??= (() => { const map = new Map(); return { getItem: key => (map.has(key) ? map.get(key) : null), setItem: (key, value) => map.set(key, String(value)), removeItem: key => map.delete(key) }; })();
const dir = new URL("../src/client/components/", import.meta.url);
const read = name => fs.readFileSync(fileURLToPath(new URL(name, dir)), "utf8");
const SECRET = "SECRET-EVENT-DESCRIPTION";

// ---- in-memory CalendarRpc faithful to the service contract the domain depends on ---------------------------------------------
function backend({ failOccurrences = false } = {}) {
  const calendars = new Map([["cal_local", { id: "cal_local", name: "Local", providerType: "local", isVisible: true, capabilities: { create: true } }], ["cal_remote", { id: "cal_remote", name: "Remote", providerType: "google", isVisible: true, capabilities: { create: true } }], ["cal_ro", { id: "cal_ro", name: "Holidays", providerType: "google", isVisible: true, capabilities: { create: false } }]]);
  const events = new Map();
  const calls = [];
  let counter = 0;
  const ruled = (event, { repeat, ...change }) => ({ ...change, ...(repeat ? { recurrence: RecurrenceEngine.withRepeat({ ...event, ...change }, repeat) } : {}) });
  const rpc = async (method, params = {}) => {
    calls.push([method, params]);
    switch (method) {
      case "CalendarRpc.listCalendars": return [...calendars.values()].map(item => ({ ...item }));
      case "CalendarRpc.createCalendar": { const id = `cal_${++counter}`; const cal = { id, name: params.name, providerType: "local", isVisible: true, capabilities: { create: true } }; calendars.set(id, cal); return { ...cal }; }
      case "CalendarRpc.updateCalendar": { const cal = calendars.get(params.calendarId); if (!cal) throw new Error("not found"); Object.assign(cal, params.patch); return { ...cal }; }
      case "CalendarRpc.deleteCalendar": calendars.delete(params.calendarId); for (const [id, event] of events) if (event.calendarId === params.calendarId) events.delete(id); return { success: true };
      case "CalendarRpc.getOccurrences": {
        if (failOccurrences) throw new Error("service offline");
        const ids = params.calendarIds?.length ? params.calendarIds : [...calendars.keys()];
        return [...events.values()].filter(event => ids.includes(event.calendarId)).map(event => ({ ...event }));
      }
      case "CalendarRpc.getEvent": { const event = events.get(params.eventId); return event ? { ...event } : null; }
      case "CalendarRpc.createEvent": { const id = `ev${++counter}`; const event = { id, ...ruled({}, params), syncState: calendars.get(params.calendarId)?.providerType === "local" ? "clean" : "pending_create" }; events.set(id, event); return { ...event }; }
      case "CalendarRpc.updateEvent": { const event = events.get(params.eventId); if (!event) throw new Error("not found"); Object.assign(event, ruled(event, params.patch)); return { ...event }; }
      case "CalendarRpc.deleteEvent": events.delete(params.eventId); return { id: params.eventId, deleted: true };
      case "CalendarRpc.searchEvents": return [...events.values()].filter(event => JSON.stringify(event).toLowerCase().includes(params.query.toLowerCase())).slice(0, params.limit).map(event => ({ ...event }));
      case "CalendarRpc.importIcs": { const created = []; for (const match of params.icsContent.matchAll(/SUMMARY:(.*)/gu)) { const id = `ev${++counter}`; const event = { id, title: match[1], calendarId: params.targetCalendarId, allDay: false, startAtUtc: "2030-01-01T09:00:00.000Z", endAtUtc: "2030-01-01T10:00:00.000Z" }; events.set(id, event); created.push(event); } return { count: created.length, events: created }; }
      case "CalendarRpc.exportIcs": return `BEGIN:VCALENDAR\n${[...events.values()].filter(e => !params.calendarId || e.calendarId === params.calendarId).map(e => `BEGIN:VEVENT\nSUMMARY:${e.title}\nEND:VEVENT`).join("\n")}\nEND:VCALENDAR`;
      case "CalendarRpc.syncNow": return { success: true };
      default: throw new Error(`unexpected RPC ${method}`);
    }
  };
  return { rpc, calendars, events, calls };
}

async function build(options = {}) {
  const fake = backend(options);
  const store = new CalendarStateStore({ rpc: fake.rpc });
  let live = true;
  const app = calendarComponent(store, () => live);
  const domain = app.model, commands = app.commands;
  store.setExecutor((id, input) => commands.execute(id, input));
  await store.init();
  const make = async (title, extra = {}) => (await commands.execute("calendar.event.create", { calendarId: "cal_local", title, start: "2030-01-01T09:00:00.000Z", end: "2030-01-01T10:00:00.000Z", ...extra })).result.eventId;
  return { fake, store, domain, commands, make, kill: () => { live = false; } };
}
const state = fixture => fixture.commands.read("calendar.state", {}).value;
const code = expected => error => error.code === expected;
const anyCode = (...expected) => error => expected.includes(error.code);

test("production constructor mounts subscriptions before async app initialization",()=> {
  const app = calendarComponent();
  try {
    assert.equal(app.commands.read("calendar.state",{}).value.ready,false);
    assert.equal(app.commands.describe().commands.length,18);
  } finally {destroyCalendarComponent(app);}
});

test("contract describes strict bounded commands and states; RSVP and conflict resolution are not commands", async () => {
  const { commands } = await build();
  const description = commands.describe();
  assert.deepEqual(description.commands.map(item => item.id).sort(), ["calendar.calendar.create", "calendar.calendar.delete", "calendar.calendar.update", "calendar.date.set", "calendar.event.create", "calendar.event.delete", "calendar.event.read",
    "calendar.event.select", "calendar.event.update", "calendar.ics.export", "calendar.ics.import", "calendar.navigate", "calendar.search.set", "calendar.settings.set", "calendar.sync.now", "calendar.uploads.retry", "calendar.view.set", "calendar.visibility.set"]);
  assert.deepEqual(description.states.map(item => item.id).sort(), ["calendar.occurrences", "calendar.state"]);
  for (const item of [...description.commands, ...description.states]) { assert.equal(item.inputSchema.additionalProperties, false, item.id); assert.ok(item.description.length > 20, item.id); }
  assert.ok(!description.commands.some(item => /respond|rsvp|conflict/u.test(item.id)));
  assert.match(description.commands.find(item => item.id === "calendar.event.delete").description, /DESTRUCTIVE/u);
});

test("state is bounded and private; occurrences and event detail are explicit and omit attendee addresses", async () => {
  const fixture = await build();
  const id = await fixture.make("Board meeting", { description: SECRET, location: "Room 1", attendees: [{ email: "guest@example.org", displayName: "Guest" }], notifyAttendees: "none" });
  const json = JSON.stringify(fixture.commands.read("calendar.state", {}));
  assert.ok(!json.includes("Board") && !json.includes(SECRET) && !json.includes("guest@"), "state carries no event content");
  assert.deepEqual([state(fixture).ready, state(fixture).view, state(fixture).counts.calendars], [true, "month", 3]);
  const list = fixture.commands.read("calendar.occurrences", {}).value;
  assert.deepEqual([list.total, list.rows[0].title, list.rows[0].attendeeCount], [1, "Board meeting", 1]);
  assert.ok(!JSON.stringify(list).includes(SECRET));
  assert.throws(() => fixture.commands.read("calendar.occurrences", { limit: 51 }), code("INVALID_COMMAND_INPUT"));
  const detail = (await fixture.commands.execute("calendar.event.read", { eventId: id })).result;
  assert.equal(detail.description, SECRET);
  assert.ok(!JSON.stringify(detail).includes("guest@example.org") && detail.attendees[0].hasName === true, "third-party addresses are not returned");
  await assert.rejects(fixture.commands.execute("calendar.event.read", { eventId: "ghost" }), code("TARGET_NOT_FOUND"));
});

test("create and update verify by readback with stable ids; invalid timing is rejected before any RPC", async () => {
  const fixture = await build();
  const created = await fixture.commands.execute("calendar.event.create", { calendarId: "cal_local", title: "  Standup ", start: "2030-03-04T09:00:00Z", end: "2030-03-04T09:15:00Z", location: "Room 2", recurrence: "weekly", reminderMinutes: 5 });
  assert.equal(created.verification.passed, true);
  const id = created.result.eventId;
  assert.equal(fixture.fake.events.get(id).title, "Standup");
  assert.deepEqual(fixture.fake.events.get(id).recurrence, { rrule: ["RRULE:FREQ=WEEKLY"] });
  assert.equal((await fixture.commands.execute("calendar.event.update", { eventId: id, repeatEvery: 2, repeatUntil: "2030-06-01", scope: "series" })).verification.passed, true);
  assert.match(fixture.fake.events.get(id).recurrence.rrule[0], /^RRULE:FREQ=WEEKLY;INTERVAL=2;UNTIL=203006/u);
  await assert.rejects(fixture.commands.execute("calendar.event.update", { eventId: id, repeatUntil: "2030-02-30", scope: "series" }), code("INVALID_COMMAND_INPUT"));
  assert.equal(fixture.fake.events.get(id).notifyAttendees ?? "none", "none", "notifications default to none");
  const updated = await fixture.commands.execute("calendar.event.update", { eventId: id, title: "Standup (moved)", start: "2030-03-04T10:00:00Z", end: "2030-03-04T10:15:00Z", scope: "series" });
  assert.equal(updated.verification.passed, true);
  assert.equal(updated.result.eventId, id);
  const allDay = await fixture.commands.execute("calendar.event.create", { calendarId: "cal_local", title: "Holiday", allDay: true, start: "2030-12-25", end: "2030-12-25" });
  assert.equal(allDay.verification.passed, true);
  const calls = fixture.fake.calls.length;
  const bad = [
    { title: "", start: "2030-01-01T09:00:00Z", end: "2030-01-01T10:00:00Z" }, { title: "x\u0000", start: "2030-01-01T09:00:00Z", end: "2030-01-01T10:00:00Z" },
    { title: "ok", start: "2030-01-01T10:00:00Z", end: "2030-01-01T09:00:00Z" }, { title: "ok", start: "2030-01-01", end: "2030-01-02" },
    { title: "ok", allDay: true, start: "2030-01-02", end: "2030-01-01" }, { title: "ok", start: "garbage", end: "2030-01-01T10:00:00Z" },
    { title: "ok", start: "2030-01-01T09:00:00Z", end: "2030-01-01T10:00:00Z", attendees: [{ email: "not-an-address" }] }, { title: "ok", start: "2030-01-01T09:00:00Z", end: "2030-01-01T10:00:00Z", conferenceUrl: "javascript:alert(1)" },
    { title: "ok", start: "2030-01-01T09:00:00Z", end: "2030-01-01T10:00:00Z", extra: 1 }];
  for (const input of bad) await assert.rejects(fixture.commands.execute("calendar.event.create", { calendarId: "cal_local", ...input }), anyCode("INVALID_COMMAND_INPUT"), JSON.stringify(input).slice(0, 50));
  await assert.rejects(fixture.commands.execute("calendar.event.update", { eventId: id, start: "2030-01-01T09:00:00Z" }), code("INVALID_COMMAND_INPUT"), "start and end change together");
  await assert.rejects(fixture.commands.execute("calendar.event.update", { eventId: id }), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(fixture.commands.execute("calendar.event.update", { eventId: "ghost", title: "x" }), code("TARGET_NOT_FOUND"));
  assert.equal(fixture.fake.calls.slice(calls).filter(([method]) => /createEvent|updateEvent/u.test(method)).length, 0, "rejected inputs never reached a mutating RPC");
});

test("remote and read-only calendars: writes need an explicit acknowledgement, never claim delivery, and read-only is refused", async () => {
  const fixture = await build();
  const input = { calendarId: "cal_remote", title: "Remote event", start: "2030-02-01T09:00:00Z", end: "2030-02-01T10:00:00Z" };
  await assert.rejects(fixture.commands.execute("calendar.event.create", input), code("CONTROL_NOT_ACTIONABLE"));
  assert.equal(fixture.fake.events.size, 0, "unacknowledged remote write reached nothing");
  const created = await fixture.commands.execute("calendar.event.create", { ...input, acknowledgeRemoteWrite: true });
  assert.equal(created.verification.passed, true);
  assert.equal(created.verification.evidence.remoteDeliveryProven, false);
  assert.equal(created.result.syncState, "pending_create");
  assert.equal(fixture.fake.calls.at(-3)[1].notifyAttendees ?? fixture.fake.calls.find(([m]) => m === "CalendarRpc.createEvent")[1].notifyAttendees, "none");
  await assert.rejects(fixture.commands.execute("calendar.event.create", { ...input, calendarId: "cal_ro", acknowledgeRemoteWrite: true }), code("CONTROL_NOT_ACTIONABLE"));
  await assert.rejects(fixture.commands.execute("calendar.event.delete", { eventId: created.result.eventId }), code("CONTROL_NOT_ACTIONABLE"));
  assert.equal((await fixture.commands.execute("calendar.event.delete", { eventId: created.result.eventId, acknowledgeRemoteWrite: true })).verification.passed, true);
  await assert.rejects(fixture.commands.execute("calendar.calendar.delete", { calendarId: "cal_remote" }), code("CONTROL_NOT_ACTIONABLE"));
});

test("a mutation or delete the service silently dropped fails verification", async () => {
  const fixture = await build();
  const id = await fixture.make("Sticky");
  const original = fixture.fake.rpc;
  fixture.store.appClient.rpc = async (method, params) => (["CalendarRpc.updateEvent", "CalendarRpc.deleteEvent"].includes(method) ? { id: params.eventId } : original(method, params));
  await assert.rejects(fixture.commands.execute("calendar.event.update", { eventId: id, title: "Changed" }), code("VERIFICATION_FAILED"));
  await assert.rejects(fixture.commands.execute("calendar.event.delete", { eventId: id }), code("VERIFICATION_FAILED"));
});

test("failed Calendar readback cannot verify deletion or masquerade as missing target", async () => {
  const fixture = await build();
  const id = await fixture.make("Readback failure fixture");
  const original = fixture.fake.rpc;
  let deleted = false;
  fixture.store.appClient.rpc = async (method, params) => {
    if (method === "CalendarRpc.getEvent" && deleted) throw new Error("readback offline");
    const result = await original(method, params);
    if (method === "CalendarRpc.deleteEvent") deleted = true;
    return result;
  };
  await assert.rejects(fixture.commands.execute("calendar.event.delete", { eventId: id }), /readback offline/u);
  await assert.rejects(fixture.commands.execute("calendar.event.read", { eventId: id }), /readback offline/u);
  assert.equal(fixture.fake.events.has(id), false, "execution succeeded but verification is unavailable");
});

test("delete, select, calendars, visibility and settings are confirmed independently", async () => {
  const fixture = await build();
  const id = await fixture.make("Doomed");
  assert.equal((await fixture.commands.execute("calendar.event.select", { eventId: id })).verification.passed, true);
  assert.equal(state(fixture).selectedOccurrenceId, id);
  assert.equal((await fixture.commands.execute("calendar.event.delete", { eventId: id })).verification.passed, true);
  assert.equal(fixture.fake.events.size, 0);
  assert.equal(state(fixture).selectedOccurrenceId, null, "deleting clears the selection");
  await assert.rejects(fixture.commands.execute("calendar.event.delete", { eventId: id }), code("TARGET_NOT_FOUND"));
  const cal = (await fixture.commands.execute("calendar.calendar.create", { name: "Fixture", color: "#112233" })).result.calendarId;
  assert.ok(fixture.fake.calendars.has(cal));
  for (const bad of [{ name: "" }, { name: "x".repeat(65) }, { name: "ok", color: "red" }]) await assert.rejects(fixture.commands.execute("calendar.calendar.create", bad), code("INVALID_COMMAND_INPUT"));
  assert.equal((await fixture.commands.execute("calendar.visibility.set", { calendarId: cal, visible: false })).verification.passed, true);
  assert.equal(state(fixture).calendars.find(item => item.id === cal).visible, false);
  await assert.rejects(fixture.commands.execute("calendar.visibility.set", { calendarId: "ghost", visible: true }), code("TARGET_NOT_FOUND"));
  // Hidden calendars are never the default and take no new events.
  await assert.rejects(fixture.commands.execute("calendar.settings.set", { defaultCalendarId: cal }), code("CONTROL_NOT_ACTIONABLE"));
  await assert.rejects(fixture.commands.execute("calendar.event.create", { calendarId: cal, title: "Into hidden", start: "2030-01-01T09:00:00.000Z", end: "2030-01-01T10:00:00.000Z" }), code("CONTROL_NOT_ACTIONABLE"));
  assert.equal((await fixture.commands.execute("calendar.visibility.set", { calendarId: cal, visible: true })).verification.passed, true);
  assert.equal((await fixture.commands.execute("calendar.settings.set", { view: "week", firstDayOfWeek: 0, use24h: false, defaultCalendarId: cal })).verification.passed, true);
  assert.deepEqual([state(fixture).view, state(fixture).firstDayOfWeek, state(fixture).use24h], ["week", 0, false]);
  await assert.rejects(fixture.commands.execute("calendar.settings.set", {}), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(fixture.commands.execute("calendar.settings.set", { defaultCalendarId: "cal_ro" }), code("CONTROL_NOT_ACTIONABLE"));
  await assert.rejects(fixture.commands.execute("calendar.settings.set", { firstDayOfWeek: 3 }), code("INVALID_COMMAND_INPUT"));
  const changed = await fixture.commands.execute("calendar.calendar.update", { calendarId: cal, name: "Renamed", color: "#445566" });
  assert.equal(changed.verification.passed, true);
  assert.deepEqual([fixture.fake.calendars.get(cal).name, fixture.fake.calendars.get(cal).color], ["Renamed", "#445566"]);
  for (const bad of [{}, { name: " " }, { color: "red" }]) await assert.rejects(fixture.commands.execute("calendar.calendar.update", { calendarId: cal, ...bad }), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(fixture.commands.execute("calendar.calendar.update", { calendarId: "cal_remote", name: "Mine" }), code("CONTROL_NOT_ACTIONABLE"));
  assert.equal((await fixture.commands.execute("calendar.calendar.delete", { calendarId: cal })).verification.passed, true);
});

test("a person changes and deletes a calendar of this computer in its row; an online one has no such button", () => {
  const sidebar = read("CalendarSidebar.js"), app = read("OsCalendarApp.js"), dialog = read("AddCalendarModal.js");
  assert.match(sidebar, /providerType === "local" \? `<button[^`]*calendar-change-btn/u);
  assert.match(sidebar, /calendars\.map\(\(\{ id, name, color \}\) => \[id, name, color\]\)/u, "a new name or color is shown at once");
  assert.match(dialog, /execute\("calendar\.calendar\.update"/u);
  assert.match(app, /if \(ok && await this\.store\.run\("calendar\.calendar\.delete"/u, "deleting asks first");
});

test("navigation and search are verified, and a failing refresh is reported instead of silently stale", async () => {
  const fixture = await build();
  assert.equal((await fixture.commands.execute("calendar.view.set", { view: "agenda" })).verification.passed, true);
  await assert.rejects(fixture.commands.execute("calendar.view.set", { view: "year" }), code("INVALID_COMMAND_INPUT"));
  const date = await fixture.commands.execute("calendar.date.set", { date: "2030-02-28" });
  assert.equal(date.result.date, "2030-02-28");
  for (const bad of ["2030-02-30x", "2030-13-01", "tomorrow"]) await assert.rejects(fixture.commands.execute("calendar.date.set", { date: bad }), anyCode("INVALID_COMMAND_INPUT"), bad);
  assert.equal((await fixture.commands.execute("calendar.navigate", { direction: "next" })).verification.passed, true);
  assert.notEqual(state(fixture).date, "2030-02-28");
  await fixture.make("Searchable thing");
  const found = await fixture.commands.execute("calendar.search.set", { query: "searchable" });
  assert.deepEqual([found.result.resultCount, found.verification.passed], [1, true]);
  assert.equal((await fixture.commands.execute("calendar.search.set", { query: "" })).verification.passed, true);
  await assert.rejects(fixture.commands.execute("calendar.search.set", { query: "a\u0007" }), code("INVALID_COMMAND_INPUT"));
  const failing = await build({ failOccurrences: true });
  assert.equal(state(failing).refresh.ok, false);
  await assert.rejects(failing.commands.execute("calendar.view.set", { view: "week" }), code("CONTROL_NOT_ACTIONABLE"));
});

test("ICS import and export are bounded and verified by reading the created events back", async () => {
  const fixture = await build();
  const ics = "BEGIN:VCALENDAR\nBEGIN:VEVENT\nSUMMARY:Imported A\nEND:VEVENT\nBEGIN:VEVENT\nSUMMARY:Imported B\nEND:VEVENT\nEND:VCALENDAR";
  const imported = await fixture.commands.execute("calendar.ics.import", { icsContent: ics, calendarId: "cal_local" });
  assert.deepEqual([imported.result.count, imported.verification.passed], [2, true]);
  await assert.rejects(fixture.commands.execute("calendar.ics.import", { icsContent: "not a calendar" }), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(fixture.commands.execute("calendar.ics.import", { icsContent: ics, calendarId: "cal_remote" }), code("CONTROL_NOT_ACTIONABLE"));
  await assert.rejects(fixture.commands.execute("calendar.ics.import", { icsContent: "x".repeat(48_001) }), code("INVALID_COMMAND_INPUT"));
  const exported = await fixture.commands.execute("calendar.ics.export", { calendarId: "cal_local" });
  assert.deepEqual([exported.result.eventCount, exported.verification.passed], [2, true]);
  await assert.rejects(fixture.commands.execute("calendar.ics.export", { calendarId: "cal_local", eventId: "x" }), code("INVALID_COMMAND_INPUT"));
});

test("sync reports a local re-read and never claims remote freshness", async () => {
  const fixture = await build();
  const outcome = await fixture.commands.execute("calendar.sync.now");
  assert.equal(outcome.verification.passed, true);
  assert.deepEqual([outcome.result.remoteFreshnessProven, outcome.result.remoteCalendars], [false, 2]);
});

test("a replaced window or unloaded store fails structurally; listeners, sockets and timers are released", async () => {
  const fixture = await build();
  const base = fixture.commands.sequence;
  await fixture.make("Tick");
  assert.ok(fixture.commands.sequence > base);
  fixture.kill();
  await assert.rejects(fixture.commands.execute("calendar.view.set", { view: "week" }), anyCode("STALE_TARGET", "CONTROL_NOT_ACTIONABLE"));
  assert.equal(state(fixture).ready, false);
  const handlers = new Map();
  const socket = { on: (name, fn) => handlers.set(name, fn), off: (name, fn) => { if (handlers.get(name) === fn) handlers.delete(name); } };
  const store = new CalendarStateStore({ socket, rpc: async () => [] });
  assert.equal(handlers.size, 4);
  const app = calendarComponent(store), registry = app.commands;
  for (let i = 0; i < 50; i++) {
    const isolated = new CalendarStateStore({rpc: async () => []});
    const child = calendarComponent(isolated);
    destroyCalendarComponent(child);
    assert.equal(isolated.listeners.size, 0);
  }
  destroyCalendarComponent(app);
  assert.equal(store.listeners.size, 0);
  store.dispose();
  assert.equal(handlers.size, 0);
  assert.throws(() => registry.read("calendar.state", {}), code("CONTRACT_CLOSED"));
});

test("persisted preferences are untrusted: corrupt, out-of-range or blocked storage falls back; 12-hour clock survives reload", () => {
  const original = globalThis.localStorage;
  try {
    const values = { "appmage.calendar.view": "../../etc", "appmage.calendar.firstDayOfWeek": "9", "appmage.calendar.use24h": "false" };
    globalThis.localStorage = { getItem: key => values[key] ?? null, setItem() {} };
    const store = new CalendarStateStore({ rpc: async () => [] });
    assert.deepEqual([store.state.activeView, store.state.firstDayOfWeek, store.state.use24h], ["month", 1, false]);
    globalThis.localStorage = { getItem() { throw new Error("blocked"); }, setItem() { throw new Error("blocked"); } };
    const blocked = new CalendarStateStore({ rpc: async () => [] });
    assert.deepEqual([blocked.state.activeView, blocked.state.firstDayOfWeek, blocked.state.use24h], ["month", 1, true]);
    assert.doesNotThrow(() => blocked.applySettings({ view: "week", use24h: false }));
    assert.doesNotThrow(() => blocked.setDefaultCalendarId("x"));
    assert.doesNotThrow(() => blocked.getDefaultCalendarId());
  } finally { globalThis.localStorage = original; }
});

test("human UI runs the same commands: every bound id exists, no view or dialog mutates the store directly", async () => {
  const fixture = await build();
  const ids = new Set(fixture.commands.describe().commands.map(item => item.id));
  const names = ["CalendarHeader.js", "CalendarSidebar.js", "CalendarMonthView.js", "EventQuickCreatePopover.js", "EventDetailModal.js", "EventEditorModal.js", "CalendarSettingsModal.js", "IcsImportExportModal.js", "AddCalendarModal.js", "OsCalendarApp.js"];
  const sources = names.map(read);
  const bound = new Set(sources.flatMap(source => [...source.matchAll(/(?:run|execute|commandId:)\(?\s*"(calendar\.[a-z.-]+)"/gu)].map(match => match[1])));
  assert.ok(bound.size >= 12, `expected broad coverage, got ${[...bound].join(",")}`);
  for (const id of bound) assert.ok(ids.has(id), `${id} is used by the UI but absent from the contract`);
  for (const [name, source] of names.map((n, i) => [n, sources[i]])) assert.ok(!/store\.(createEvent|updateEvent|deleteEvent|setView|setDate|navigate(Today|Previous|Next)|toggleCalendarVisibility|syncNow|search)\(/u.test(source), `${name} still calls a store mutator directly`);
  assert.match(read("EventEditorModal.js"), /scope: initialData\.recurringScope \|\| "event"/u, "the chosen recurrence scope reaches the service");
  assert.ok(!/_showToast\("Event deleted", \(\) => \{\}\)/u.test(read("OsCalendarApp.js")), "no dead Undo button");
  fixture.store.setExecutor(async () => { throw Object.assign(new Error("denied"), { code: "X" }); });
  assert.equal(await fixture.store.run("calendar.view.set", { view: "week" }), null);
  assert.equal(fixture.store.getState?.().error ?? fixture.store.state.error, "denied");
});

test("event data is escaped everywhere it reaches innerHTML; links and dates are safe", () => {
  assert.equal(esc(`<img src=x onerror=alert(1)>"'&\``), "&lt;img src=x onerror=alert(1)&gt;&quot;&#39;&amp;&#96;");
  assert.equal(safeUrl("javascript:alert(1)"), "");
  assert.equal(safeUrl("https://meet.example/abc"), "https://meet.example/abc");
  const unsafeRoots = /^(evt|e|cal|c|res|a|occurrence|conflict|initialData|searchQuery|title|f|primaryEmail|name|err)\b/u;
  for (const name of ["CalendarAgendaView.js", "CalendarWeekView.js", "CalendarMonthView.js", "CalendarSidebar.js", "CalendarHeader.js", "CalendarSettingsModal.js", "EventQuickCreatePopover.js", "EventEditorModal.js", "EventDetailModal.js", "CalendarConflictModal.js", "IcsImportExportModal.js"]) {
    for (const match of read(name).matchAll(/\$\{([^}`]*)\}/gu)) {
      const expression = match[1].trim();
      if (!unsafeRoots.test(expression) || /\?\s|\.length|===|\.toLocale|\.getDate|\.getFullYear|isDayView|className|Date\(|Percent/u.test(expression) || /^(title|f)$/u.test(expression) && name === "CalendarHeader.js") continue;
      assert.ok(expression.startsWith("esc("), `${name}: unescaped data interpolation \${${expression}}`);
    }
  }
});

test("mini-month navigation clamps the day instead of overflowing into the next month", () => {
  assert.equal(isoLocalDate(shiftMonth(new Date(2030, 0, 31), 1)), "2030-02-28");
  assert.equal(isoLocalDate(shiftMonth(new Date(2032, 0, 31), 1)), "2032-02-29");
  assert.equal(isoLocalDate(shiftMonth(new Date(2030, 2, 31), -1)), "2030-02-28");
  assert.equal(isoLocalDate(shiftMonth(new Date(2030, 11, 15), 1)), "2031-01-15");
});

// -----------------------------------------------------------------------------
// Live Runner Guards: Preflight and Verified Cleanup
// -----------------------------------------------------------------------------
test("calendar live contract preflight enforces native window and controller isolation", async () => {
  const { startPreflight } = await import("../../../../../scripts/test/calendar-live-contract.mjs");

  // Clean baseline passes
  assert.deepEqual(startPreflight({ windows: [], controllers: [] }), { safe: true, problems: [] });

  // Native window presence blocks
  const winBlocked = startPreflight({
    windows: [{ id: "win-1", appId: "org.appmage.Calendar", windowInstanceId: "w1" }],
    controllers: []
  });
  assert.equal(winBlocked.safe, false);
  assert.match(winBlocked.problems[0], /CALENDAR_OPEN/);

  // Native app ID presence blocks
  const nativeAppBlocked = startPreflight({
    windows: [{ id: "win-2", nativeAppId: "org.appmage.Calendar", windowInstanceId: "w2" }],
    controllers: []
  });
  assert.equal(nativeAppBlocked.safe, false);
  assert.match(nativeAppBlocked.problems[0], /CALENDAR_OPEN/);

  // Controller presence blocks
  const ctrlBlocked = startPreflight({
    windows: [],
    controllers: [{ appId: "org.appmage.Calendar", controllerInstanceId: "c1" }]
  });
  assert.equal(ctrlBlocked.safe, false);
  assert.match(ctrlBlocked.problems[0], /CALENDAR_CONTROLLER_CONNECTED/);

  // Unreadable arrays block
  const unreadable = startPreflight({ windows: null, controllers: null });
  assert.equal(unreadable.safe, false);
  assert.ok(unreadable.problems.includes("UNREADABLE_WINDOWS"));
  assert.ok(unreadable.problems.includes("UNREADABLE_CONTROLLERS"));
});

test("Calendar cleanup refuses unbound/stale native targets and unverified fixture deletion", async () => {
  const { cleanupSession } = await import("../../../../../scripts/test/calendar-live-contract.mjs");
  const native = { id: "owned-native", appId: "org.appmage.Calendar", windowInstanceId: "owned" };
  const options = { owned: ["owned"], listWindows: async () => [native], surfaces: async () => [], rpc: async () => { throw new Error("must not act without incarnation"); } };
  await assert.rejects(cleanupSession(options), /native Calendar incarnation missing/u);
  native.nativeIncarnation = "incarnation-1";
  await assert.rejects(cleanupSession({ ...options, rpc: async (method, input) => {
    assert.equal(method, "DesktopWindowRpc.performAction");
    assert.equal(input.expectedIncarnation, "incarnation-1");
    throw Object.assign(new Error("stale native"), { code: "STALE_TARGET" });
  } }), { code: "STALE_TARGET" });
  await assert.rejects(cleanupSession({ owned: [], calendarId: "owned-calendar", rpc: async method => {
    if (method === "CalendarRpc.deleteCalendar") throw new Error("delete refused");
    return [];
  } }), /delete refused/u);
  await assert.rejects(cleanupSession({ owned: [], calendarId: "owned-calendar", rpc: async method =>
    method === "CalendarRpc.listCalendars" ? [{ id: "owned-calendar" }] : { success: true } }), /deletion must be independently confirmed/u);
});

test("Calendar preference recovery verifies actual state rather than accepted dispatch", async () => {
  const { restorePreferences } = await import("../../../../../scripts/test/calendar-live-contract.mjs");
  const initial = { view: "week", date: "2031-03-14", firstDayOfWeek: 0, use24h: false };
  const live = { view: "month", date: "2030-01-01", firstDayOfWeek: 1, use24h: true }, calls = [];
  const command = async (id, value) => { calls.push(id); Object.assign(live, value); };
  await restorePreferences(initial, command, async () => live);
  assert.deepEqual(live, initial);
  assert.deepEqual(calls, ["calendar.settings.set", "calendar.date.set", "calendar.view.set"]);
  await assert.rejects(restorePreferences(initial, async () => {}, async () => ({ ...initial, use24h: true })), /preferences restored exactly/u);
  await assert.rejects(restorePreferences(initial, async () => { throw new Error("restore refused"); }, async () => initial), /restore refused/u);
});

test("calendar form cleanup recovers only an exact new local fixture, refusing ambiguous and foreign ownership", async () => {
  const { ownedCalendarFromListing } = await import("../../../../../scripts/test/calendar-live-contract.mjs");
  const name = "Contract Fixture owned-uuid";
  const prior = { id: "prior", name, providerType: "local" };
  const owned = { id: "owned", name, providerType: "local" };
  assert.equal(ownedCalendarFromListing([prior], name, ["prior"]), null);
  assert.throws(() => ownedCalendarFromListing([prior], name, ["prior"], true), /OWNED_CALENDAR_CREATION_UNSETTLED/u,
    "a missing receipt plus an empty listing is not proof a submitted creation ended; retain recovery");
  assert.equal(ownedCalendarFromListing([prior, owned], name, ["prior"]), owned);
  assert.equal(ownedCalendarFromListing([{ ...owned, name: "user-calendar" }], name, []), null);
  assert.throws(() => ownedCalendarFromListing([owned, { ...owned, id: "second" }], name, []), /AMBIGUOUS_OWNED_CALENDAR/u);
  assert.throws(() => ownedCalendarFromListing([{ ...owned, providerType: "google" }], name, []), /FOREIGN_CALENDAR/u);
  assert.throws(() => ownedCalendarFromListing(null, name, []), /UNREADABLE_CALENDAR_OWNERSHIP/u);
  assert.throws(() => ownedCalendarFromListing([], name, null), /UNREADABLE_CALENDAR_OWNERSHIP/u);
});

test("calendar cleanupSession closes exact owned windows via DesktopWindowRpc.performAction and verifies removal without swallowing errors", async () => {
  const { cleanupSession } = await import("../../../../../scripts/test/calendar-live-contract.mjs");

  const closedActions = [];
  const deletedCalendars = [];
  const mockRpc = async (method, params) => {
    if (method === "DesktopWindowRpc.performAction") {
      closedActions.push(params);
      return { success: true };
    }
    if (method === "CalendarRpc.deleteCalendar") {
      deletedCalendars.push(params);
      return { success: true };
    }
    if (method === "CalendarRpc.listCalendars") return [];
    throw new Error(`Unexpected RPC: ${method}`);
  };

  let mockWindows = [
    { id: "win-100", nativeIncarnation: "native-100", appId: "org.appmage.Calendar", windowInstanceId: "owned-w1" },
    { id: "win-200", appId: "org.appmage.Terminal", windowInstanceId: "other-w2" }
  ];
  let mockSurfaces = [
    { appId: "org.appmage.Calendar", windowInstanceId: "owned-w1", controllerInstanceId: "c1" }
  ];

  // Run cleanup where removal succeeds immediately
  await cleanupSession({
    owned: ["owned-w1"],
    listWindows: async () => {
      const res = [...mockWindows];
      mockWindows = mockWindows.filter(w => w.windowInstanceId !== "owned-w1");
      return res;
    },
    surfaces: async () => {
      const res = [...mockSurfaces];
      mockSurfaces = mockSurfaces.filter(s => s.windowInstanceId !== "owned-w1");
      return res;
    },
    rpc: mockRpc,
    recoveryFile: null,
    calendarId: "cal-leftover",
    timeout: 1000
  });

  // Verified performAction close on exact native ID
  assert.equal(closedActions.length, 1);
  assert.deepEqual(closedActions[0], { id: "win-100", expectedIncarnation: "native-100", action: "close" });
  assert.deepEqual(deletedCalendars, [{ calendarId: "cal-leftover" }]);

  // Assert timeout fails if window or surface fails to disappear (zero swallowed errors)
  await assert.rejects(
    cleanupSession({
      owned: ["stuck-window"],
      listWindows: async () => [{ id: "win-stuck", nativeIncarnation: "native-stuck", appId: "org.appmage.Calendar", windowInstanceId: "stuck-window" }],
      surfaces: async () => [],
      rpc: mockRpc,
      recoveryFile: null,
      calendarId: null,
      timeout: 150,
      interval: 50
    }),
    /Timed out waiting for owned Calendar teardown/
  );
});

test("calendar live contract source strictly adheres to cleanup and preflight invariants", async () => {
  const contractUrl = new URL("../../../../../scripts/test/calendar-live-contract.mjs", import.meta.url);
  const source = fs.readFileSync(fileURLToPath(contractUrl), "utf8");

  // Prohibit obsolete or nonexistent closeWindow RPC
  assert.ok(!source.includes("closeWindow"), "calendar live contract must not call nonexistent DesktopWindowRpc.closeWindow");
  assert.ok(source.includes("DesktopWindowRpc.performAction"), "calendar live contract must use DesktopWindowRpc.performAction");
  assert.ok(source.includes("DesktopWindowRpc.listWindows"), "calendar live contract must check DesktopWindowRpc.listWindows");

  // Prohibit empty catch blocks around cleanup
  assert.ok(!/catch\s*\(\s*\)\s*\{\s*\}/.test(source), "calendar live contract must not contain empty catch blocks that swallow errors");
});

test("ImportIcs prefers local calendar and refuses implicit remote upload", async () => {
  const f = await build();
  // 1. Without calendarId, import defaults to local writable calendar without error
  const res = await f.commands.execute("calendar.ics.import", {
    icsContent: "BEGIN:VCALENDAR\nSUMMARY:MyLocalEvent\nEND:VCALENDAR"
  });
  assert.equal(res.result.remote, false);
  assert.equal(res.result.calendarId, "cal_local");

  // 2. Explicit remote calendar requires acknowledgeRemoteWrite: true
  await assert.rejects(
    f.commands.execute("calendar.ics.import", {
      calendarId: "cal_remote",
      icsContent: "BEGIN:VCALENDAR\nSUMMARY:RemoteEvent\nEND:VCALENDAR"
    }),
    code("CONTROL_NOT_ACTIONABLE")
  );

  // 3. OsCalendarApp source invariant: startup ICS import targets local calendar or prompts modal
  const osCalendarSource = read("OsCalendarApp.js");
  assert.ok(osCalendarSource.includes("TASK-301"), "OsCalendarApp must reference TASK-301 invariant");
  assert.ok(!osCalendarSource.includes("Opening the file is the user's deliberate act, so it acknowledges a remote default calendar"), "Must remove obsolete comment that justified silent remote uploads");
});

test("CalendarMonthView drag preserves recurrence scope and suppresses silent attendee notifications", async () => {
  // Both grids hand a drag to the one place that asks and saves.
  for (const view of ["CalendarMonthView.js", "CalendarWeekView.js"]) assert.match(read(view), /moveOccurrence\(this\.store, occ, /u, view);
  const source = read("../move-event.js");
  assert.match(source, /RecurringEditScopeDialog\.show\(resize \? "Edit" : "Move"/u, "must prompt for recurrence scope on drag");
  assert.match(source, /notifyAttendees: mails \? "all" : "none"/u, "a drag mails nobody, or it is asked");
});


// Hiding a calendar was kept only in this window (CalendarStateStore.toggleCalendarVisibility): the
// service never heard of it, so the Assistant's "calendar today", the panel and a reload all still
// showed the hidden calendar's events. The choice is now the service's, and read back from it.
test("hiding a calendar is kept by the service and read back from it, not only in this window", async () => {
  const fixture = await build();
  assert.equal((await fixture.commands.execute("calendar.visibility.set", { calendarId: "cal_remote", visible: false })).verification.passed, true);
  assert.deepEqual(fixture.fake.calls.filter(([m]) => m === "CalendarRpc.updateCalendar").map(([, p]) => p), [{ calendarId: "cal_remote", patch: { isVisible: false } }]);
  assert.equal(fixture.fake.calendars.get("cal_remote").isVisible, false, "persisted where every query reads it");
  // A new window (a reload) starts from the service's choice.
  const reloaded = new CalendarStateStore({ rpc: fixture.fake.rpc });
  await reloaded.init();
  assert.equal(reloaded.state.visibleCalendarIds.has("cal_remote"), false);
  assert.equal(reloaded.state.visibleCalendarIds.has("cal_local"), true);
  // A calendar hidden in its account (isHidden) starts hidden too; showing it clears that mark.
  fixture.fake.calendars.get("cal_local").isHidden = true;
  await reloaded.refreshCalendars();
  assert.equal(reloaded.state.visibleCalendarIds.has("cal_local"), false);
  await reloaded.toggleCalendarVisibility("cal_local");
  assert.deepEqual([fixture.fake.calendars.get("cal_local").isVisible, fixture.fake.calendars.get("cal_local").isHidden], [true, false]);
  assert.notEqual(reloaded.getDefaultCalendarId(), "cal_remote", "a hidden calendar is never the default");
});

// Spec: docs/usage.md, "Synchronization honesty". A failed or malformed sync answer was swallowed and calendar.sync.now passed.
test("a sync the service reports as failed, or a missing answer, fails the command and names the account; data is still re-read", async () => {
  for (const answer of [{ success: false, accounts: [{ accountId: "acc-1", ok: false, error: "token expired" }] }, null, new Error("service offline")]) {
    const fixture = await build();
    const rpc = fixture.fake.rpc;
    const reads = [];
    fixture.store.appClient.rpc = async (method, params) => {
      if (method === "CalendarRpc.syncNow") { if (answer instanceof Error) throw answer; return answer; }
      if (method === "CalendarRpc.listCalendars") reads.push(method);
      return rpc(method, params);
    };
    await assert.rejects(fixture.commands.execute("calendar.sync.now"), error => /synchronization failed/u.test(error.message) && (answer?.accounts ? /acc-1: token expired/u.test(error.message) : true));
    assert.equal(fixture.store.state.isSyncing, false);
    assert.ok(reads.length >= 1, "calendars are re-read after a partial failure");
  }
});

// Spec: docs/usage.md, "Delete" and "Saving and errors". Delete removed the event with no confirmation and no notice;
// failed actions were only logged.
test("delete asks first, reports only a confirmed delete, shows the reason on failure, and never offers Undo", async () => {
  const { appDialogs } = await import("@appmage/app-sdk/component");
  const fixture = await build();
  const app = calendarComponent(fixture.store);
  app.commands = fixture.commands;
  const toasts = [];
  app._showToast = (message, onUndo) => toasts.push({ message, undo: Boolean(onUndo) });
  app.t = (key, vars = {}) => key.replace(/\{(\w+)\}/gu, (_, name) => vars[name] ?? "");
  const eventId = await fixture.make("Dentist");
  const originalConfirm = appDialogs.confirm;
  try {
    appDialogs.confirm = async () => false;
    assert.equal(await app._confirmDelete({ id: eventId, title: "Dentist" }), false);
    assert.ok(fixture.fake.events.has(eventId), "cancel deletes nothing");
    assert.equal(toasts.length, 0);
    appDialogs.confirm = async (message, options) => { assert.equal(options.vars.title, "Dentist"); return true; };
    assert.equal(await app._confirmDelete({ id: eventId, title: "Dentist" }), true);
    assert.equal(fixture.fake.events.has(eventId), false);
    assert.deepEqual(toasts.pop(), { message: "Event deleted", undo: false });
    const rpc = fixture.store.appClient.rpc;
    const kept = await fixture.make("Kept");
    fixture.store.appClient.rpc = async (method, params) => { if (method === "CalendarRpc.deleteEvent") throw new Error("disk full"); return rpc(method, params); };
    await app._deleteEvent({ id: kept, title: "Kept" });
    assert.match(toasts.pop().message, /disk full/u);
    assert.ok(fixture.fake.events.has(kept));
  } finally { appDialogs.confirm = originalConfirm; destroyCalendarComponent(app); }
  assert.doesNotMatch(read("EventDetailModal.js"), /store\.run\("calendar\.event\.delete"/u, "the detail card no longer deletes without asking");
});

test("a failed fire-and-forget action is recorded with a fresh timestamp so the window shows it", async () => {
  const fixture = await build();
  fixture.store.setExecutor(async () => { throw Object.assign(new Error("offline"), { code: "X" }); });
  await fixture.store.run("calendar.navigate", { direction: "next" });
  const first = fixture.store.state.errorAt;
  assert.equal(fixture.store.state.error, "offline");
  assert.ok(Number.isFinite(first));
});

test("a calendar command that reaches the account is marked so on its RPC too", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../src/server/rpc/CalendarRpc.js", import.meta.url), "utf8");
  const risks = Object.fromEntries([...source.matchAll(/@rpcMethod\(([\s\S]*?)\)\s*(?:async )?(\w+)\(/gu)].map((item) => [item[2], /risk: "([\w-]+)"/u.exec(item[1])?.[1]]));
  assert.deepEqual([risks.resolveConflict, risks.retryUploads, risks.respondToEvent], ["outward", "outward", "outward"]);
});
