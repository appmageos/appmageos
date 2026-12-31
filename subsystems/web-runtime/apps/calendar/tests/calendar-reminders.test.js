// Spec: docs/usage.md, "Reminders". The real calendar service and SQLite, the real notification service and the
// real pop-up host of the desktop; only the clock, the person's settings and the page elements are stand-ins.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import UnifiedCalendarService from "../../system-ui-server/src/server/services/UnifiedCalendarService.js";
import OSNotificationService from "../../system-ui-server/src/server/services/OSNotificationService.js";
import { ReminderEngine } from "../../system-ui-server/src/server/calendar/ReminderEngine.js";
import { OsSystemOverlay } from "../../desktop-shell/src/client/components/overlays/OsSystemOverlay.js";

const MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const T0 = Date.parse("2031-06-02T10:00:00Z");
const iso = (ms) => new Date(ms).toISOString();

/** What the desktop draws for the events the notification service sends. */
function popups() {
  const shown = [];
  const node = () => ({ dataset: {}, style: {}, classList: { add() {}, contains: () => false }, innerHTML: "", textContent: "", children: [],
    querySelector: () => node(), querySelectorAll: () => [], addEventListener() {}, setAttribute() {}, appendChild() {}, remove() {} });
  const overlay = Object.create(OsSystemOverlay.prototype);
  Object.assign(overlay, { notificationToastHost: { appendChild: (el) => shown.push(el) }, el: () => node(), t: (key) => key, log: { warn() {} }, rpc: async () => {},
    _animateOverlay() {}, _deferOverlay: (run, ms) => { if (shown.length) shown.at(-1).stays = ms; } });
  return { shown, receive: (notice) => { const before = shown.length; overlay.showNotificationToast(notice); if (shown.length > before) shown.at(-1).notice = notice; } };
}

async function fixture(t, { settings = {}, focusedApp = null, language = "en" } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "appmage-reminders-"));
  const screen = popups(), sent = [];
  let owner = false, clock = T0;
  const config = {
    getSettings: async (name) => { if (!owner) throw new Error("Authenticated OS user context is required."); return name === "locale" ? { language } : name === "notifications" ? settings : {}; },
    runAsSessionOwner: async (run) => { const was = owner; owner = true; try { return await run(); } finally { owner = was; } },
  };
  const io = { emit: (name, data) => { if (name === "notification-received") { sent.push(data); screen.receive(data); } }, to: (room) => { assert.equal(room, "userId:unix:1000", "the room the session's windows are in"); return io; }, on() {} };
  const services = { OSConfigurationService: config, DesktopWindowService: { isAppFocused: async (id) => id === focusedApp, listWindows: async () => [] } };
  const app = { io, getService: async (name) => services[name] ?? null };
  const notifications = new OSNotificationService(app);
  Object.assign(notifications, { appServer: app, configService: config, contextManager: { get: (key) => (key === "userId" && owner ? "unix:1000" : undefined) } });
  services.OSNotificationService = notifications;
  const service = new UnifiedCalendarService(app, { baseDir: directory });
  await service.storage.init();
  const engines = [];
  const session = async () => {
    const engine = new ReminderEngine(service.storage, app, { occurrences: (range) => service.getOccurrences(range), now: () => clock });
    engine._arm = () => {}; // the test moves the clock itself
    engine.stopped = false;
    engines.push(engine);
    service.reminderEngine = engine;
    await engine.reschedule();
    return engine;
  };
  t.after(async () => { for (const engine of engines) await engine.stop(); await service.storage.db.close(); await rm(directory, { recursive: true, force: true }); });
  await session();
  const calendar = await service.storage.ensureDefaultLocalCalendar();
  const at = async (ms) => { clock = ms; await service.reminderEngine.check(); };
  const add = async (start, minutes, extra = {}) => {
    const event = await service.createEvent({ calendarId: calendar.id, title: "Dentist", startAtUtc: iso(start), endAtUtc: iso(start + HOUR), startTimezone: "UTC",
      reminders: [minutes].flat().map((minutesBefore) => ({ method: "os_notification", minutesBefore })), ...extra });
    await service.reminderEngine.reschedule();
    return event;
  };
  return { later: (ms) => { clock = ms; }, service, notifications, services, screen, sent, session, at, add, calendar, texts: () => sent.map((item) => `${item.title}: ${item.text}`) };
}

test("a reminder pops up on the desktop at its time, once, and stays for a minute", async (t) => {
  const f = await fixture(t);
  const event = await f.add(T0 + 30 * MIN, 10, { location: "Main street" });
  await f.at(T0 + 19 * MIN);
  assert.equal(f.sent.length, 0);
  await f.at(T0 + 20 * MIN);
  await f.at(T0 + 20 * MIN + 30000);
  assert.deepEqual(f.texts(), ["Dentist: Starts in 10 minutes · Main street"]);
  assert.equal(f.screen.shown.length, 1, "drawn as a pop-up");
  assert.equal(f.screen.shown[0].stays, 60000);
  assert.deepEqual(f.sent[0].target, { eventId: event.id }, "a click opens the event");
});

test("it pops up while Calendar itself is in front, and not while a focus mode holds notifications back", async (t) => {
  const front = await fixture(t, { focusedApp: "org.appmage.Calendar" });
  await front.add(T0 + 10 * MIN, 10);
  assert.equal(front.screen.shown.length, 1);
  const other = await front.notifications.addNotification({ title: "Imported", appId: "org.appmage.Calendar", category: "general" });
  assert.equal(other.toast, false, "its other notices still don't");

  const quiet = await fixture(t, { settings: { focusMode: "dnd", dndEnabled: true } });
  await quiet.add(T0 + 5 * MIN, 5, { title: "Held" });
  assert.deepEqual([quiet.sent.length, quiet.screen.shown.length], [1, 0], "in the list, no pop-up");
  // The live session's timers have no user to read settings as: the mode that is on still counts.
  await quiet.notifications.refreshFocus();
  quiet.services.OSConfigurationService.getSettings = async () => { throw new Error("Authenticated OS user context is required."); };
  quiet.sent.length = 0;
  await quiet.add(T0 + 10 * MIN, 10);
  assert.equal(quiet.sent.length, 1, "it is in the list");
  assert.equal(quiet.screen.shown.length, 0, "and doesn't pop up");
});

test("every occurrence reminds, at the changed time where one was changed, and a removed one doesn't", async (t) => {
  const f = await fixture(t);
  const master = await f.add(T0 + HOUR, 0, { recurrence: { rrule: ["RRULE:FREQ=DAILY;COUNT=4"] } });
  await f.service.deleteEvent(`${master.id}_${iso(T0 + DAY + HOUR)}`, "event");
  await f.service.updateEvent(`${master.id}_${iso(T0 + 2 * DAY + HOUR)}`, { title: "Dentist later", startAtUtc: iso(T0 + 2 * DAY + 3 * HOUR) }, "event");
  const times = [];
  for (let ms = T0; ms <= T0 + 4 * DAY; ms += 10 * MIN) { const before = f.sent.length; await f.at(ms); if (f.sent.length > before) times.push(`${f.sent.at(-1).title} ${iso(ms).slice(5, 16)}`); }
  assert.deepEqual(times, ["Dentist 06-02T11:00", "Dentist later 06-04T13:00", "Dentist 06-05T11:00"]);
});

test("an all-day event reminds from the start of its day here", async (t) => {
  const f = await fixture(t);
  const day = "2031-06-04", midnight = new Date(2031, 5, 4).getTime();
  await f.add(0, 1440, { title: "Birthday", allDay: true, startDate: day, endDate: day, startAtUtc: null, endAtUtc: null });
  await f.at(midnight - DAY - MIN);
  assert.equal(f.sent.length, 0);
  await f.at(midnight - DAY);
  assert.deepEqual(f.texts(), ["Birthday: Tomorrow · All day"]);
});

test("after a restart nothing is shown again", async (t) => {
  const f = await fixture(t);
  await f.add(T0 + 30 * MIN, 10);
  await f.at(T0 + 20 * MIN);
  await f.service.reminderEngine.stop();
  await f.session();
  assert.equal(f.sent.length, 1);
});

test("one that came due while the computer was off or asleep is shown late, once", async (t) => {
  const f = await fixture(t);
  await f.add(T0 + 2 * HOUR, 10);
  await f.add(T0 + 5 * HOUR, 0, { title: "Call Ana" });
  await f.at(T0 + MIN);
  await f.service.reminderEngine.stop();
  f.later(T0 + 26 * HOUR);
  await f.session();
  await f.at(T0 + 26 * HOUR + MIN);
  assert.equal(f.sent.length, 2);
  assert.match(f.texts()[0], /^Dentist: Started at Monday, June 2 · /u);
  assert.match(f.texts()[1], /^Call Ana: Reminder for Monday/u);
  assert.equal(f.screen.shown.length, 2);
});

test("a series missed many times is shown once, with its latest", async (t) => {
  const f = await fixture(t);
  await f.add(T0 + HOUR, 0, { recurrence: { rrule: ["RRULE:FREQ=HOURLY"] } });
  await f.at(T0 + 20 * HOUR + MIN);
  assert.equal(f.sent.length, 1);
});

test("asleep: the clock jumps on and the reminder comes at the next look at it", async (t) => {
  const f = await fixture(t);
  await f.add(T0 + 5 * HOUR, 10); // further ahead than the list reaches
  await f.at(T0 + 4 * HOUR + 55 * MIN);
  assert.deepEqual(f.texts(), ["Dentist: Starts in 5 minutes"]);
});

test("one that can't be shown is not lost: it is tried again", async (t) => {
  const f = await fixture(t);
  await f.add(T0 + 30 * MIN, 10);
  const real = f.services.OSNotificationService;
  f.services.OSNotificationService = null;
  await f.at(T0 + 20 * MIN);
  f.services.OSNotificationService = real;
  await f.at(T0 + 21 * MIN);
  assert.deepEqual(f.texts(), ["Dentist: Starts in 9 minutes"]);
});

test("a moved event reminds at its new time; an event made in the past, a hidden calendar and a declined invitation don't", async (t) => {
  const f = await fixture(t);
  const event = await f.add(T0 + 30 * MIN, 10);
  await f.at(T0 + 20 * MIN);
  await f.service.updateEvent(event.id, { startAtUtc: iso(T0 + 2 * HOUR) });
  await f.at(T0 + 110 * MIN);
  assert.equal(f.sent.length, 2);
  await f.add(T0 - 3 * HOUR, 10, { title: "Past" });
  await f.add(T0 + 3 * HOUR, 0, { title: "Declined", userResponse: "declined" });
  await f.at(T0 + 3 * HOUR);
  await f.add(T0 + 4 * HOUR, 0, { title: "Hidden" });
  await f.service.updateCalendar(f.calendar.id, { isVisible: false });
  await f.at(T0 + 4 * HOUR);
  assert.equal(f.sent.length, 2, f.texts().join("; "));
});

test("the text is in the person's language", async (t) => {
  const f = await fixture(t, { language: "es" });
  await f.add(T0 + 30 * MIN, 10);
  await f.at(T0 + 20 * MIN);
  assert.deepEqual(f.texts(), ["Dentist: Empieza dentro de 10 minutos"]);
});

test("the editor's Reminder keeps what is set and can be none, at the start or a day before", async () => {
  const { reminderChoice } = await import("../src/client/components/EventEditorModal.js");
  const { CalendarModel } = await import("../src/client/CalendarModel.js");
  const of = (...minutes) => reminderChoice({ id: "e", reminders: minutes.map((minutesBefore) => ({ minutesBefore })) });
  assert.deepEqual([reminderChoice({}), of(), of(0), of(1440), of(30), of(7), of(10, 60)], ["10", "none", "0", "1440", "30", "keep", "keep"]);
  const model = Object.create(CalendarModel.prototype);
  assert.deepEqual(model.eventFields({ noReminder: true }, { creating: false }).reminders, []);
  assert.equal(model.eventFields({ reminderMinutes: 0 }, { creating: false }).reminders[0].minutesBefore, 0);
  assert.equal("reminders" in model.eventFields({ location: "x" }, { creating: false }), false, "an edit that says nothing about it leaves it alone");
});
