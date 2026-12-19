import test from "node:test";
import assert from "node:assert/strict";
import OSNotificationService from "../src/server/services/OSNotificationService.js";
import { OsNotificationCenter } from "../../desktop-shell/src/client/components/overlays/OsNotificationCenter.js";

function notificationOwner(config = {}) {
  const prior = globalThis.localStorage;
  globalThis.localStorage = { getItem: () => null };
  try { return new OsNotificationCenter(config); }
  finally { globalThis.localStorage = prior; }
}

test("human action handler preserves failures and refreshes canonical persistent records", async () => {
  const owner = Object.create(OsNotificationCenter.prototype);
  const original = [{ id: "owned", persistent: true }];
  owner.notifications = original; owner.root = { querySelector: () => null };
  let renders = 0; owner.updateNotificationCards = () => { renders++; };
  owner.rpc = async () => { throw new Error("offline"); };
  await assert.rejects(owner.runNotificationOperation("NotificationRpc.invokeAction", { id: "owned", actionId: "a" }), /offline/);
  assert.equal(owner.notifications, original); assert.equal(renders, 0);
  owner.rpc = async () => ({ ok: false });
  await assert.rejects(owner.runNotificationOperation("NotificationRpc.invokeAction", { id: "owned", actionId: "a" }), { code: "ACTION_FAILED" });
  const canonical = [...original, { id: "late" }];
  owner.rpc = async method => method === "NotificationRpc.list" ? canonical : { ok: true };
  await owner.runNotificationOperation("NotificationRpc.invokeAction", { id: "owned", actionId: "a" });
  assert.equal(owner.notifications, canonical); assert.equal(renders, 1);
});

test("notification action readback refuses replacement popup without publishing new UI", async () => {
  const owner = Object.create(OsNotificationCenter.prototype);
  let target = { requestId: "owned", generation: 1 };
  owner.config = { readTransientTarget: () => target };
  owner.root = {}; owner.notifications = [{ id: "owned" }];
  owner.updateNotificationCards = () => { throw new Error("must not render replacement"); };
  owner.rpc = async () => { target = { requestId: "replacement", generation: 2 }; return { ok: true }; };
  await assert.rejects(owner.runNotificationOperation("NotificationRpc.invokeAction", { id: "owned", actionId: "a" }), { code: "STALE_TARGET" });
});

test("mounted notification render binds Clear All through the production shared helper", async () => {
  const previousStorage = globalThis.localStorage;
  globalThis.localStorage = { setItem() {} };
  const owner = notificationOwner();
  const target = { requestId: "owned", generation: 1 };
  const listeners = new Map();
  const button = { isConnected: true, disabled: false, dataset: {},
    getAttribute: () => null, setAttribute() {},
    addEventListener: (name, callback) => listeners.set(name, callback), removeEventListener() {} };
  const root = { isConnected: true, addEventListener() {}, querySelector: selector => selector === "#clear-all-notif" ? button : null };
  let actual = [{ id: "owned" }], called = 0;
  owner.config = { readTransientTarget: () => target };
  owner.appClient = { socket: { on() {} } };
  owner.applyStyles = () => {}; owner.t = key => key; owner.el = () => root;
  owner.updateNotificationCards = () => {};
  owner.rpc = async (method, params) => {
    if (method === "NotificationRpc.getDndState") return { enabled: false };
    if (method === "NotificationRpc.clearAll") { assert.deepEqual(params.expectedIds, ["owned"]); actual = []; called++; return { success: true, removedIds: ["owned"] }; }
    return actual;
  };
  owner.active = true; owner.initializeCapabilities();
  try {
    await owner.render();
    assert.equal(button.dataset.command, "desktop.notifications.clear");
    listeners.get("click")({ preventDefault() {} });
    for (let attempt = 0; attempt < 10 && !called; attempt++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(called, 1);
    for (let attempt = 0; attempt < 10 && owner.notifications.length; attempt++) await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(owner.notifications, []);
  } finally { owner.releaseCommandBindings(); owner.applicationContract.destroy(); globalThis.localStorage = previousStorage; }
});

test("Clear All requires acknowledgement and snapshot absence while preserving later arrivals", async () => {
  const owner = Object.create(OsNotificationCenter.prototype);
  const original = [{ id: "old", title: "private" }];
  owner.notifications = original;
  let renders = 0; owner.updateNotificationCards = () => { renders++; };
  owner.rpc = async () => { throw new Error("offline"); };
  await assert.rejects(owner.clearNotifications(), /offline/);
  owner.rpc = async () => ({ success: false });
  await assert.rejects(owner.clearNotifications(), { code: "CONTROL_FAILED" });
  for (const removedIds of [[], ["different"], ["old", "old"]]) {
    owner.rpc = async () => ({ success: true, removedIds });
    await assert.rejects(owner.clearNotifications(), { code: "READBACK_FAILED" });
  }
  for (const ids of [[""], ["old", "old"], [null], ["bad\0id"]]) {
    await assert.rejects(owner.clearNotifications(ids), { code: "INVALID_COMMAND_INPUT" });
  }
  owner.rpc = async method => method === "NotificationRpc.clearAll" ? { success: true, removedIds: ["old"] } : original;
  await assert.rejects(owner.clearNotifications(), { code: "READBACK_FAILED" });
  assert.equal(owner.notifications, original); assert.equal(renders, 0);
  const later = [{ id: "later", title: "new arrival" }];
  owner.rpc = async method => method === "NotificationRpc.clearAll" ? { success: true, removedIds: ["old"] } : later;
  assert.deepEqual(await owner.clearNotifications(), { removedIds: ["old"] });
  assert.equal(owner.notifications, later); assert.equal(renders, 1);
});

test("Clear All semantic operation locks the popup and verifies the backend snapshot", async () => {
  const target = { requestId: "owned", generation: 1 };
  const owner = Object.assign(notificationOwner({ readTransientTarget: () => target }), { active: true, root: { isConnected: true }, notifications: [],
    clearNotifications: async () => ({ removedIds: ["old"] }), rpc: async () => [{ id: "later" }] });
  const contract = owner.initializeCapabilities();
  const result = await contract.execute("desktop.notifications.clear", { target, notificationIds: ["old"] });
  assert.equal(result.verification.passed, true);
  await assert.rejects(contract.execute("desktop.notifications.clear", { target: { ...target, generation: 2 }, notificationIds: ["old"] }), { code: "STALE_TARGET" });
  owner.rpc = async () => [{ id: "old" }];
  const verifier = contract.commands.get("desktop.notifications.clear").verify;
  assert.equal((await verifier({ target }, { removedIds: ["old"] })).passed, false);
  contract.destroy();
});

test("backend Clear All returns its exact removed snapshot and refuses unverifiable IDs", () => {
  const service = Object.create(OSNotificationService.prototype);
  for (const records of [[{}], [{ id: "duplicate" }, { id: "duplicate" }], [{ id: "bad\0id" }]]) {
    service.notifications = records;
    assert.throws(() => service.clearAll(), { code: "AMBIGUOUS_TARGET" });
    assert.equal(service.notifications, records);
  }
  service.notifications = [{ id: "owned" }, { id: 7 }];
  assert.throws(() => service.clearAll(["owned"]), { code: "STALE_TARGET" });
  assert.equal(service.notifications.length, 2);
  assert.deepEqual(service.clearAll(["7", "owned"]), { success: true, removedIds: ["owned", "7"] });
  assert.deepEqual(service.notifications, []);
});

test("Notifications fields use the shared executor, exact popup target and independent verifier", async () => {
  let target = { requestId: "owned", generation: 1 }, actual = false;
  const owner = Object.assign(notificationOwner({ readTransientTarget: () => target }), { active: true, root: { isConnected: true }, notifications: [{ title: "private", text: "private" }], dndEnabled: false,
    setDndEnabled: async value => { owner.dndEnabled = value; actual = value; },
    rpc: async () => ({ enabled: actual }) });
  const contract = owner.initializeCapabilities();
  const input = { target: { ...target }, enabled: true };
  const result = await contract.execute("desktop.notifications.dnd.set", input);
  assert.equal(result.verification.passed, true);
  assert.equal(JSON.stringify(owner.notificationState()).includes("private"), false);
  await assert.rejects(contract.execute("desktop.notifications.dnd.set", { ...input, enabled: "true" }), { code: "INVALID_COMMAND_INPUT" });
  await assert.rejects(contract.execute("desktop.notifications.dnd.set", { ...input, target: { ...input.target, generation: 2 } }), { code: "STALE_TARGET" });
  actual = false;
  assert.equal((await contract.commands.get("desktop.notifications.dnd.set").verify(input)).passed, false);
  owner.setDndEnabled = async () => { target = { requestId: "replacement", generation: 2 }; };
  await assert.rejects(contract.execute("desktop.notifications.dnd.set", input), { code: "STALE_TARGET" });
  contract.destroy();
});

test("DND persistence failure, invalid input and false readback cannot publish success", async () => {
  const service = Object.create(OSNotificationService.prototype);
  service.dndEnabled = false;
  const events = [];
  service.appServer = { io: { emit: (...args) => events.push(args) } };
  await assert.rejects(service.setDndEnabled(true), { code: "DND_UNAVAILABLE" });
  service.configService = { updateSettingsStrict: async () => { throw Object.assign(new Error("disk failed"), { code: "EIO" }); } };
  await assert.rejects(service.setDndEnabled(true), { code: "EIO" });
  await assert.rejects(service.setDndEnabled("true"), { code: "INVALID_COMMAND_INPUT" });
  service.configService.updateSettingsStrict = async () => ({ dndEnabled: false });
  await assert.rejects(service.setDndEnabled(true), { code: "READBACK_FAILED" });
  assert.equal(service.dndEnabled, false); assert.deepEqual(events, []);
  service.configService.updateSettingsStrict = async (name, update) => {
    assert.equal(name, "notifications");
    const saved = update({ unrelated: { keep: true }, focusOnly: { labels: ["Previous"] } });
    // Do Not Disturb is now the "dnd" focus mode, persisted beside the older flag.
    assert.deepEqual(saved, { unrelated: { keep: true }, focusMode: "dnd", focusUntil: null, dndEnabled: true, focusOnly: null });
    service.configService.getSettings = async () => saved;
    return saved;
  };
  assert.deepEqual(await service.setDndEnabled(true), { success: true, enabled: true });
  assert.deepEqual(events.filter(([name]) => name === "dnd-state-changed"), [["dnd-state-changed", { enabled: true }]]);
});

test("human DND executor leaves UI unchanged on rejection or false acknowledgment", async () => {
  const owner = Object.create(OsNotificationCenter.prototype);
  owner.dndEnabled = false;
  owner.root = { querySelector: () => { throw new Error("UI must not update before confirmation"); } };
  owner.rpc = async () => { throw new Error("backend failure"); };
  await assert.rejects(owner.setDndEnabled(true), /backend failure/);
  owner.rpc = async () => ({ success: false, enabled: true });
  await assert.rejects(owner.setDndEnabled(true), { code: "CONTROL_FAILED" });
  assert.equal(owner.dndEnabled, false);
});

test("notification markup escapes identity attributes without changing stored IDs", () => {
  const owner = Object.create(OsNotificationCenter.prototype);
  owner.t = value => value;
  let releases = 0;
  owner.releaseCommandBindings = () => { releases++; };
  const cards = { innerHTML: "", querySelectorAll: () => [] };
  owner.root = { querySelector: selector => selector === ".notif-cards-container" ? cards : { style: {} } };
  owner.notifications = [{ id: 'owned" data-extra="benign', title: "literal <title>", text: "literal <text>",
    actions: [{ id: 'action" data-extra="benign', label: "label" }], replyTarget: {} }];
  const original = structuredClone(owner.notifications);
  for (let index = 0; index < 100; index++) owner.updateNotificationCards();
  assert.equal(releases, 100);
  assert.ok(cards.innerHTML.includes('data-id="owned&quot; data-extra=&quot;benign"'));
  assert.ok(cards.innerHTML.includes('data-notification-action="action&quot; data-extra=&quot;benign"'));
  assert.equal(cards.innerHTML.includes('data-extra="benign"'), false);
  assert.deepEqual(owner.notifications, original);
});

test("shared dismissal rejects ambiguous/call targets and failed or unchanged backend state", async () => {
  const owner = Object.create(OsNotificationCenter.prototype);
  const records = [{ id: "owned", text: "fixture" }, { id: "other", text: "preserve" }];
  owner.notifications = structuredClone(records);
  await assert.rejects(owner.dismissNotification("missing"), { code: "TARGET_NOT_FOUND" });
  for (const id of ["", null, "bad\0id", "x".repeat(257)]) await assert.rejects(owner.dismissNotification(id), { code: "INVALID_COMMAND_INPUT" });
  let renders = 0; owner.updateNotificationCards = () => { renders++; };
  owner.rpc = async () => ({ success: false });
  await assert.rejects(owner.dismissNotification("owned"), { code: "CONTROL_FAILED" });
  assert.deepEqual(owner.notifications, records); assert.equal(renders, 0);
  owner.rpc = async method => method === "NotificationRpc.dismiss" ? { success: true } : records;
  await assert.rejects(owner.dismissNotification("owned"), { code: "READBACK_FAILED" });
  owner.notifications.push({ id: "owned" });
  await assert.rejects(owner.dismissNotification("owned"), { code: "AMBIGUOUS_TARGET" });
  owner.notifications.pop(); owner.notifications[0].category = "incoming-call";
  await assert.rejects(owner.dismissNotification("owned"), { code: "CONTROL_NOT_ACTIONABLE" });
  delete owner.notifications[0].category;
  owner.rpc = async method => method === "NotificationRpc.dismiss" ? { success: true } : [records[1]];
  assert.deepEqual(await owner.dismissNotification("owned"), { notificationId: "owned" });
  assert.deepEqual(owner.notifications, [records[1]]); assert.equal(renders, 1);
});

test("owning notification service rejects duplicate IDs before any deletion or event", () => {
  const service = Object.create(OSNotificationService.prototype);
  service.notifications = [{ id: 1, text: "one" }, { id: "1", text: "two" }];
  const original = structuredClone(service.notifications);
  const events = [];
  service.appServer = { io: { emit: (...args) => events.push(args) } };
  assert.throws(() => service.dismissNotification("1"), { code: "AMBIGUOUS_TARGET" });
  assert.deepEqual(service.notifications, original); assert.deepEqual(events, []);
  for (const id of [null, {}, NaN, "", "bad\0id", "x".repeat(257)]) assert.throws(() => service.dismissNotification(id), { code: "INVALID_COMMAND_INPUT" });
});
