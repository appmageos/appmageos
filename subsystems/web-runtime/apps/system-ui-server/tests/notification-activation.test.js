// Clicking a notification, freedesktop Desktop Notifications spec 1.3: the "default" action is
// invoked (ActionInvoked to a D-Bus sender), else the sending app opens at the right place; then the
// notification is closed (NotificationClosed reason 2) unless it is resident.
import test from "node:test";
import assert from "node:assert/strict";
import OSNotificationService from "../src/server/services/OSNotificationService.js";
import { normalizeDbusNotify } from "../src/server/desktop/FreedesktopNotifications.js";

function harness({ launch = async () => ({ success: true }) } = {}) {
  const signals = [];
  const launches = [];
  const emitted = [];
  const appServer = {
    io: { emit: (event, data) => emitted.push([event, data]), to: () => ({ emit: (event, data) => emitted.push([event, data]) }) },
    getService: async (name) => {
      if (name === "DesktopAppRegistryService") return { launchApp: async (id, options) => { launches.push([id, options]); return launch(id, options); } };
      if (name === "DesktopWindowService") return null;
      if (name === "AudioEngineService") return { playSound: async () => {} };
      if (name === "OSConfigurationService") return null;
      throw new Error(`unexpected service: ${name}`);
    },
  };
  const dbusSignals = {
    actionInvoked: async (id, key, token = "") => { signals.push(["ActionInvoked", id, key, token]); return true; },
    closed: async (id, reason) => { signals.push(["NotificationClosed", id, reason]); return true; },
  };
  const service = new OSNotificationService(appServer, { dbusSignals });
  service.contextManager = { get: () => "public" };
  return { service, signals, launches, emitted };
}

const notifySend = (extra = {}) => ({ dbusId: 7, title: "Build done", text: "All green", appName: "notify-send", icon: "", actions: ["default", "Open", "rerun", "Run again"], hints: {}, ...extra });

test("a D-Bus Notify is kept with its action pairs and hints", () => {
  const n = normalizeDbusNotify(notifySend({ hints: { "desktop-entry": "org.gnome.Nautilus.desktop", resident: true, urgency: 2 } }));
  assert.deepEqual(n.actions, [{ id: "default", label: "Open" }, { id: "rerun", label: "Run again" }]);
  assert.equal(n.desktopEntry, "org.gnome.Nautilus");
  assert.equal(n.resident, true);
  assert.equal(n.urgency, "critical");
  assert.equal(normalizeDbusNotify({ dbusId: 0 }), null, "id 0 is never a notification");
});

test("clicking a D-Bus notification with a default action sends ActionInvoked(id, \"default\") and closes it (reason 2)", async () => {
  const { service, signals, launches } = harness();
  const record = await service.addDbusNotification(notifySend());
  assert.equal(record.id, "dbus-7");
  const result = await service.activate("dbus-7");
  assert.equal(result.invoked, "default");
  assert.deepEqual(signals, [["ActionInvoked", 7, "default", ""], ["NotificationClosed", 7, 2]]);
  assert.deepEqual(launches, [], "the sender handles it; no app is opened for it");
  assert.equal(service.listNotifications().length, 0);
});

test("a resident notification stays after its action", async () => {
  const { service, signals } = harness();
  await service.addDbusNotification(notifySend({ hints: { resident: true } }));
  await service.invokeAction("dbus-7", "rerun");
  assert.deepEqual(signals, [["ActionInvoked", 7, "rerun", ""]]);
  assert.equal(service.listNotifications().length, 1);
});

test("without a default action the sending app is opened (desktop-entry) and the notification closed", async () => {
  const { service, signals, launches } = harness();
  await service.addDbusNotification(notifySend({ actions: [], hints: { "desktop-entry": "org.appmage.Files" } }));
  const result = await service.activate("dbus-7");
  assert.equal(result.opened, "org.appmage.Files");
  assert.deepEqual(launches, [["org.appmage.Files", { startupIntent: "default" }]]);
  assert.deepEqual(signals, [["NotificationClosed", 7, 2]]);
});

test("a first-party mail notification opens that mail in Mail", async () => {
  const { service, launches } = harness();
  await service.addNotification({ id: "mail-1", title: "Anna", text: "Lunch?", appName: "Mail", appId: "org.appmage.Mail", category: "mail", data: { messageId: "m-42", threadId: null } });
  await service.activate("mail-1");
  assert.deepEqual(launches, [["org.appmage.Mail", { messageId: "m-42", startupIntent: "default" }]]);
  assert.equal(service.listNotifications().length, 0);
});

test("dismissing, clearing and a full centre tell the sender; CloseNotification does not echo back", async () => {
  const { service, signals, emitted } = harness();
  await service.addDbusNotification(notifySend());
  service.dismissNotification("dbus-7");
  assert.deepEqual(signals.at(-1), ["NotificationClosed", 7, 2]);
  await service.addDbusNotification(notifySend({ dbusId: 8 }));
  service.clearAll();
  assert.deepEqual(signals.at(-1), ["NotificationClosed", 8, 2]);
  await service.addDbusNotification(notifySend({ dbusId: 9 }));
  const before = signals.length;
  assert.deepEqual(service.closeDbusNotification(9), { success: true, found: true });
  assert.equal(signals.length, before, "the daemon answers CloseNotification with reason 3 itself");
  assert.deepEqual(emitted.at(-1), ["notification-dismissed", { id: "dbus-9" }]);
});

test("replaces_id replaces the record instead of adding a second one", async () => {
  const { service } = harness();
  await service.addDbusNotification(notifySend());
  await service.addDbusNotification(notifySend({ title: "Build done again" }));
  assert.deepEqual(service.listNotifications().map((n) => [n.id, n.title]), [["dbus-7", "Build done again"]]);
});

test("an explicit D-Bus timeout expires the record and notifies the sender once", async () => {
  const { service, signals, emitted } = harness();
  await service.addDbusNotification(notifySend({ expireTimeout: 10 }));
  await new Promise(resolve => setTimeout(resolve, 45));
  assert.deepEqual(signals, [["NotificationClosed", 7, 1]]);
  assert.equal(service.listNotifications().length, 0);
  assert.deepEqual(emitted.at(-1), ["notification-dismissed", { id: "dbus-7" }]);
  assert.equal(service.closeDbusNotification(7).found, false);
});

test("replacement, dismissal, explicit close and teardown retire D-Bus timeouts", async () => {
  const { service, signals } = harness();
  for (const dbusId of [7, 8, 9, 10]) await service.addDbusNotification(notifySend({ dbusId, expireTimeout: 20 }));
  await service.addDbusNotification(notifySend({ expireTimeout: 0, title: "Replacement" }));
  service.dismissNotification("dbus-8");
  service.closeDbusNotification(9);
  await service.destroy();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(signals, [["NotificationClosed", 8, 2]]);
  assert.equal(service.listNotifications().find(n => n.id === "dbus-7").title, "Replacement");
});

test("a delayed D-Bus delivery cannot overtake a replacement or resurrect a closed record", async () => {
  const { service, signals } = harness();
  let resume;
  service._notificationSettings = () => new Promise(resolve => { resume = resolve; });
  const pending = service.addDbusNotification(notifySend({ expireTimeout: 10 }));
  service._notificationSettings = async () => ({});
  await service.addDbusNotification(notifySend({ title: "New", expireTimeout: 0 }));
  resume({});
  await pending;
  await new Promise(resolve => setTimeout(resolve, 35));
  assert.deepEqual(service.listNotifications().map(n => n.title), ["New"]);
  service._notificationSettings = () => new Promise(resolve => { resume = resolve; });
  const late = service.addDbusNotification(notifySend({ dbusId: 10, expireTimeout: 10 }));
  service.closeDbusNotification(10);
  resume({});
  await late;
  assert.deepEqual(service.listNotifications().map(n => n.title), ["New"]);
  assert.deepEqual(signals, []);
  await service.destroy();
});

test("a full centre drops the oldest, a critical one last, and takes the pop-up of what it drops away", async () => {
  const { service, emitted } = harness();
  await service.addNotification({ id: "alarm", title: "Battery critically low", urgency: "critical" });
  for (let i = 0; i < 60; i += 1) await service.addNotification({ id: `n${i}`, title: "Note" });
  assert.equal(service.listNotifications().length, 50);
  assert.ok(service.listNotifications().some((n) => n.id === "alarm"));
  assert.deepEqual(emitted.filter(([name]) => name === "notification-dismissed").map(([, { id }]) => id), Array.from({ length: 11 }, (_, i) => `n${i}`));
  for (let i = 0; i < 60; i += 1) await service.addNotification({ id: `c${i}`, title: "Alarm", urgency: "critical" });
  assert.deepEqual([service.listNotifications().length, service.listNotifications().at(-1).id], [50, "c10"]);
});

test("the time a program asks for reaches the desktop; without one the desktop decides", async () => {
  const { service } = harness();
  const time = async (dbusId, expireTimeout) => {
    await service.addDbusNotification(notifySend({ dbusId, expireTimeout }));
    return service.notifications.find((item) => item.id === `dbus-${dbusId}`).popupMs;
  };
  assert.deepEqual([await time(21, 60_000), await time(22, 0), await time(23, -1)], [60_000, 0, undefined]);
  await service.addNotification({ id: "own", title: "x", popupMs: 0 });
  assert.equal(service.notifications.find((item) => item.id === "own").popupMs, undefined, "only a program on the bus asks this way");
  await service.destroy();
});
