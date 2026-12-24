// "Sign in to this network" (First-Run Experience spec §2, Captive portals): one
// notification on the change to blocked, the same action as the panel, and the action opens the
// portal page the connectivity signal names (never an address from the caller).
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { NetworkSignInNotice, NETWORK_SIGN_IN_NOTICE_ID, networkSignInNotice } from "../src/server/desktop/NetworkSignInNotice.js";
import PlatformCapabilityService from "../src/server/services/PlatformCapabilityService.js";
import OSNotificationService, { SENDER } from "../src/server/services/OSNotificationService.js";

const conn = (state, generation, extra = {}) => ({ state, reason: `${state}-reason`, captivePortalUrl: null, clockSuspect: false, since: 1, generation, ...extra });
const tick = () => new Promise((resolve) => setImmediate(resolve));

function fakes(initial = conn("unknown", 0)) {
  const bus = new EventEmitter();
  const platform = { getConnectivity: async () => initial, onConnectivity(cb) { bus.on("c", cb); return () => bus.off("c", cb); } };
  const shown = [], dismissed = [];
  const notifications = { notifications: [], async addNotification(n) { shown.push(n); this.notifications.push(n); return n; },
    dismissNotification(id) { dismissed.push(id); this.notifications = this.notifications.filter((n) => n.id !== id); } };
  return { bus, platform, notifications, shown, dismissed };
}

test("one notification per change to blocked, none while it stays blocked, taken away when it is not", async () => {
  const { bus, platform, notifications, shown, dismissed } = fakes();
  const notice = new NetworkSignInNotice({ platform, notifications, translate: async () => (k) => k }).start();
  await tick();
  bus.emit("c", conn("unavailable", 1));
  bus.emit("c", conn("blocked", 2, { captivePortalUrl: "http://portal.test/" }));
  await tick();
  bus.emit("c", conn("blocked", 3, { captivePortalUrl: "http://portal.test/" }));
  bus.emit("c", conn("blocked", 4, { captivePortalUrl: "http://portal.test/" }));
  await tick();
  assert.equal(shown.length, 1, "no repeats while it stays blocked");
  assert.equal(shown[0].id, NETWORK_SIGN_IN_NOTICE_ID);
  assert.deepEqual(shown[0].actions, [{ id: "sign-in", label: "Open sign-in page", rpc: "PlatformRpc.openNetworkSignIn", params: {} }]);
  bus.emit("c", conn("available", 5));
  await tick();
  assert.deepEqual(dismissed, [NETWORK_SIGN_IN_NOTICE_ID]);
  bus.emit("c", conn("blocked", 6, { captivePortalUrl: "http://other.test/" }));
  await tick();
  assert.equal(shown.length, 2, "a new sign-in page later is a new change");
  notice.stop();
  bus.emit("c", conn("available", 7));
  bus.emit("c", conn("blocked", 8));
  await tick();
  assert.equal(shown.length, 2, "stopped");
});

test("a session that starts behind a sign-in page is told once", async () => {
  const { bus, platform, notifications, shown } = fakes(conn("blocked", 3, { captivePortalUrl: "http://portal.test/" }));
  new NetworkSignInNotice({ platform, notifications, translate: async () => (k) => k }).start();
  bus.emit("c", conn("blocked", 3, { captivePortalUrl: "http://portal.test/" }));
  await tick(); await tick();
  assert.equal(shown.length, 1);
});

test("the notice is translated", () => {
  const notice = networkSignInNotice((k) => `«${k}»`);
  assert.equal(notice.title, "«Sign in to this network»");
  assert.equal(notice.actions[0].label, "«Open sign-in page»");
});

test("openNetworkSignIn opens the signal's portal page in the Browser, and nothing when not blocked", async () => {
  const opened = [];
  const platform = new PlatformCapabilityService({ getService: async (name) => (name === "DesktopAppRegistryService" ? { openUrl: async (url) => { opened.push(url); return { success: true }; } } : null) });
  platform.lastState = { schemaVersion: 1, generation: 1, operational: {} };
  platform.connectivityState = conn("available", 1);
  assert.deepEqual(await platform.openNetworkSignIn(), { opened: false, state: "available", reason: "not-blocked" });
  platform.connectivityState = conn("blocked", 2, { captivePortalUrl: null });
  assert.equal((await platform.openNetworkSignIn()).reason, "no-sign-in-page");
  platform.connectivityState = conn("blocked", 3, { captivePortalUrl: "http://portal.test/login" });
  assert.deepEqual(await platform.openNetworkSignIn(), { opened: true, state: "blocked", url: "http://portal.test/login" });
  assert.deepEqual(opened, ["http://portal.test/login"]);
});

test("the notification's action is allowed and runs openNetworkSignIn", async () => {
  assert.deepEqual(OSNotificationService.ACTION_ALLOWLIST.PlatformRpc, ["openNetworkSignIn"]);
  let calls = 0;
  const service = Object.create(OSNotificationService.prototype);
  service.appServer = { getService: async (name) => (name === "PlatformCapabilityService" ? { openNetworkSignIn: async () => { calls++; return { opened: true }; } } : null) };
  assert.deepEqual(await service._callRpc("PlatformRpc.openNetworkSignIn", {}, SENDER.SYSTEM), { opened: true });
  for (const from of [SENDER.APP, SENDER.BUS, undefined]) await assert.rejects(service._callRpc("PlatformRpc.openNetworkSignIn", {}, from), { code: "PERMISSION_DENIED" });
  assert.equal(calls, 1, "only the system's own notification runs it");
  await assert.rejects(service._callRpc("PlatformRpc.refreshConnectivity", {}, SENDER.SYSTEM), /not allowed/u);
});

test("Cancel and Try again on an app window's download reach the desktop", async () => {
  const sent = [];
  const service = Object.create(OSNotificationService.prototype);
  service.appServer = { io: { emit: (...event) => sent.push(event) } };
  await service._callRpc("AppDownloadRpc.cancel", { downloadId: "dl_1" }, SENDER.SYSTEM);
  await service._callRpc("AppDownloadRpc.retry", { downloadId: "dl_1" }, SENDER.SYSTEM);
  assert.deepEqual(sent, [["app-download:control", { op: "cancel", downloadId: "dl_1" }], ["app-download:control", { op: "retry", downloadId: "dl_1" }]]);
  await assert.rejects(service._callRpc("AppDownloadRpc.start", { downloadId: "dl_1" }, SENDER.SYSTEM), /not allowed/u);
  await assert.rejects(service._callRpc("AppDownloadRpc.cancel", {}, SENDER.SYSTEM), /download id/u);
});
