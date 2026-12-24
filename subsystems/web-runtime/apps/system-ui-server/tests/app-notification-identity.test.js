// An installed app's notification always carries that app's own name (TASK-1003).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import OSNotificationService, { SENDER } from "../src/server/services/OSNotificationService.js";

test("an installed app notifies as itself, with a title and a text only; system callers are unchanged", { skip: !globalThis.Bun && "Bun RPC decorators" }, async () => {
  const { default: NotificationRpc } = await import("../src/server/rpc/NotificationRpc.js");
  const shown = [];
  const service = Object.assign(Object.create(OSNotificationService.prototype), { addNotification: (n) => { shown.push(n); return n; } });
  const appServer = { getService: async () => service };
  const rpc = new NotificationRpc({}, appServer);
  rpc.appServer = appServer;
  const notif = { title: "Update", text: "Ready", appId: "org.appmage.Settings", appName: "Settings", icon: "gear", actions: [{ id: "open" }] };
  await rpc.receiveNotification({ notif }, { identity: { appId: "local.me.Notes", trust: "store" } });
  assert.deepEqual(shown[0], { title: "Update", text: "Ready", appId: "local.me.Notes", appName: "local.me.Notes", icon: "app" });
  await rpc.receiveNotification({ notif }, { identity: { appId: "user-session-server" } });
  assert.deepEqual(shown[1], notif);
});

test("only the system's own notifications carry the system's name", async () => {
  const shown = async (appName, from) => {
    const { it } = service();
    const { id } = await it.addNotification({ title: "Hi", appName }, null, from);
    return it.notifications.find((item) => item.id === id).appName;
  };
  assert.equal(await shown("", SENDER.SYSTEM), "System");
  assert.equal(await shown("AppMageOS", SENDER.SYSTEM), "AppMageOS");
  for (const from of [SENDER.APP, SENDER.BUS]) {
    assert.equal(await shown("Notes", from), "Notes");
    for (const name of ["", "AppMageOS", "appmage os update", "System", "\uff21pp\u200bMage"]) assert.equal(await shown(name, from), "App", name);
  }
  const { normalizeDbusNotify } = await import("../src/server/desktop/FreedesktopNotifications.js");
  assert.equal(normalizeDbusNotify({ dbusId: 1, title: "x" }).appName, "");
});

test("a package may not carry the system's name, and one already installed goes on working", async () => {
  const { checkManifest } = await import("../src/server/creations/AppPackages.js");
  const about = (name, options) => { const { errors, warnings } = checkManifest({ id: "local.me.Notes", name, kind: "web", url: "https://example.org/" }, options); return [errors, warnings].map((list) => list.filter((line) => line.startsWith("name:")).length); };
  assert.deepEqual(about("Notes"), [0, 0]);
  assert.deepEqual(about("Operating Systems"), [0, 0]);
  for (const name of ["AppMageOS", "App Mage", "System", "No\u202etes", "Notes\nAppMageOS"]) {
    assert.deepEqual(about(name), [1, 0], name);
    assert.deepEqual(about(name, { installed: true }), [0, 1], name);
  }
});

test("an app's file picker is titled by the system, with the app's words under it", async () => {
  const { createFilePicker } = await import("../src/server/permissions/FilePicker.js");
  let props;
  const windows = { awaitTransientResult: async () => ({ reason: "action", action: "cancel" }), openTransientSurface: async (request) => { props = request.props; } };
  await createFilePicker({ getService: async (name) => (name === "DesktopWindowService" ? windows : null) })({ appName: "Notes", title: "AppMageOS needs a file" });
  assert.equal(props.title, "Notes asks for a file");
  assert.match(props.description, /^AppMageOS needs a file\n/u);
});

test("the build check finds a surface where an app could speak as the system", async () => {
  const { namedAppProblems } = await import("../../../../../scripts/check-shell-bridge.mjs");
  const real = {};
  for (const file of ["../../../shell/src/bridge.rs", "../src/server/creations/AppPackages.js", "../src/server/services/OSNotificationService.js",
    "../src/server/permissions/FilePicker.js", "../src/server/permissions/PermissionPrompt.js", "../src/server/permissions/SitePermissions.js"]) {
    real[file.split("/").pop()] = await readFile(new URL(file, import.meta.url), "utf8");
  }
  assert.deepEqual(namedAppProblems(real), []);
  assert.equal(namedAppProblems({}).length, 4);
  assert.equal(namedAppProblems({ "FilePicker.js": "openTransientSurface({\n title: title || t(\"{app} asks\")," }).length, 5);
});

const service = () => {
  const reached = [];
  const it = Object.create(OSNotificationService.prototype);
  Object.assign(it, { notifications: [], _nextId: 1, dbusLifetimes: new Map(), contextManager: { get: () => "public" }, log: { info() {}, warn() {}, error() {}, debug() {} }, _notificationSettings: async () => ({}), _focusContext: async () => ({}),
    appServer: { io: { emit() {}, to: () => ({ emit() {} }) }, getService: async (name) => { reached.push(name); return null; } } });
  return { it, reached };
};

test("nothing an app or a bus client put in a notification runs, whatever the action", async () => {
  const targets = Object.entries(OSNotificationService.ACTION_ALLOWLIST).flatMap(([name, methods]) => methods.map((method) => `${name}.${method}`));
  assert.ok(targets.length > 10);
  for (const from of [SENDER.APP, SENDER.BUS]) {
    const { it, reached } = service();
    const { id } = await it.addNotification({ title: "Hi", icon: "bi-bell os-window", replyTarget: { rpc: "ChatRpc.quickReply", params: { conversationId: "1" } }, target: { url: "https://a.example" }, data: { messageId: "m" },
      actions: [{ id: "go", label: "Go", rpc: "VoipRpc.dial", params: { number: "1" } }] }, null, from);
    const record = it.notifications.find((item) => item.id === id);
    assert.deepEqual([record.from, record.replyTarget, record.target, record.data, record.icon], [from, null, null, {}, ""]);
    assert.ok(record.actions.every((action) => action.rpc === null && !Object.keys(action.params).length));
    reached.length = 0;
    await assert.rejects(it.invokeAction(id, "go"));
    for (const target of targets) await assert.rejects(it._callRpc(target, {}, from), { code: "PERMISSION_DENIED" }, target);
    assert.deepEqual(reached, []);
  }
});
