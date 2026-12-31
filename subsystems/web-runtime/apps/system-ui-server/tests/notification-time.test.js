// A notification keeps the moment it came. It used to keep the word "Now", and still said so an hour later.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import OSNotificationService from "../src/server/services/OSNotificationService.js";

test("a notification carries the time it came, and the centre shows it as a passed time", async () => {
  const it = Object.create(OSNotificationService.prototype);
  Object.assign(it, { notifications: [], _nextId: 1, dbusLifetimes: new Map(), contextManager: { get: () => "public" }, log: { info() {}, warn() {}, error() {}, debug() {} }, _notificationSettings: async () => ({}), _focusContext: async () => ({}),
    appServer: { io: { emit() {}, to: () => ({ emit() {} }) }, getService: async () => null } });
  const before = Date.now();
  await it.addNotification({ title: "Laundry" });
  const at = Date.parse(it.notifications[0].time);
  assert.ok(at >= before && at <= Date.now(), it.notifications[0].time);
  const { relativeTime } = await import("../../desktop-shell/src/client/RelativeTime.js");
  assert.equal(relativeTime(it.notifications[0].time, "en", at + 35 * 60_000, "Just now"), "35 minutes ago");
  const centre = await readFile(new URL("../../desktop-shell/src/client/components/overlays/OsNotificationCenter.js", import.meta.url), "utf8");
  assert.match(centre, /relativeTime\(n\.time/u);
});
