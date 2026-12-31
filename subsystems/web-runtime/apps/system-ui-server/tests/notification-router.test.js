// One router for approvals, questions, results and the Assistant's messages.
import test from "node:test";
import assert from "node:assert/strict";
import { NotificationRouter, Presence, normalizeNotifySettings } from "../src/server/ai/notify/NotificationRouter.js";

function fakeChannel(id, { trusted = true, local = false } = {}) {
  const channel = { id, trusted, local, delivered: [], withdrawn: [] };
  channel.deliver = async (item) => { channel.delivered.push(item.id); };
  channel.withdraw = async (item, outcome) => { channel.withdrawn.push([item.id, outcome]); };
  return channel;
}

function setup({ settings = {}, focus = false } = {}) {
  const timers = [];
  const desktop = fakeChannel("desktop", { local: true });
  const phone = fakeChannel("phone");
  const whatsapp = fakeChannel("whatsapp", { trusted: false });
  const presence = new Presence();
  const state = { focus };
  const router = new NotificationRouter({
    channels: [desktop, phone, whatsapp], presence,
    settings: () => ({ channels: { approval: ["desktop", "phone", "whatsapp"], question: ["desktop", "phone"], result: ["desktop", "phone"], message: ["desktop", "whatsapp"] }, ...settings }),
    focusActive: () => state.focus,
    setTimer: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; },
    clearTimer: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
  });
  const fire = async () => { const t = timers.shift(); await t.fn(); await new Promise((r) => setImmediate(r)); return t.ms; };
  return { router, presence, desktop, phone, whatsapp, timers, fire, state };
}

test("nothing goes out while the person looks at that conversation; leaving starts delivery", async () => {
  const { router, presence, desktop } = setup();
  presence.report("win1", { threadId: "t1", visible: true, focused: true });
  assert.equal((await router.route({ id: "m1", kind: "message", threadId: "t1", text: "done" })).state, "seen");
  assert.equal((await router.route({ id: "a1", kind: "approval", threadId: "t1" })).state, "in-app");
  // Another conversation is not being looked at.
  assert.equal((await router.route({ id: "m2", kind: "message", threadId: "t2" })).routed, true);
  assert.deepEqual(desktop.delivered, ["m2"]);
  presence.report("win1", { threadId: "t1", visible: false });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(desktop.delivered, ["m2", "a1"], "the unanswered approval follows them out");
});

test("at the desk the desktop is first; still open after the delay it escalates by urgency", async () => {
  const { router, desktop, phone, whatsapp, fire, timers } = setup();
  await router.route({ id: "q1", kind: "question", threadId: "t1" });
  assert.deepEqual([desktop.delivered, phone.delivered], [["q1"], []]);
  assert.equal(await fire(), 900_000);
  assert.deepEqual(phone.delivered, ["q1"]);
  assert.equal(timers.length, 0, "no channel left to escalate to");
  await router.route({ id: "u1", kind: "approval", threadId: "t1", urgency: "urgent" });
  assert.equal(timers[0].ms, 120_000);
  assert.equal(whatsapp.delivered.length, 0);
});

test("away (locked): the first channel that reaches them elsewhere, desktop kept for later", async () => {
  const { router, presence, desktop, phone, fire } = setup();
  presence.setLocked(true);
  await router.route({ id: "r1", kind: "result", threadId: "t1" });
  assert.deepEqual([phone.delivered, desktop.delivered], [["r1"], []]);
  await fire();
  // A banner on a locked screen reaches nobody; it waits for the unlock.
  assert.deepEqual(desktop.delivered, []);
  presence.setLocked(false);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(desktop.delivered, ["r1"]);
});

test("a sensitive approval reaches only trusted channels", async () => {
  const { router, whatsapp, fire, timers } = setup();
  await router.route({ id: "s1", kind: "approval", threadId: "t1", sensitive: true });
  await fire();
  assert.equal(timers.length, 0);
  assert.deepEqual(whatsapp.delivered, []);
  await router.route({ id: "s2", kind: "approval", threadId: "t1" });
  await fire(); await fire();
  assert.deepEqual(whatsapp.delivered, ["s2"], "a low-risk one may use it");
});

test("focus modes and quiet hours: local only and no escalation, unless urgent may break through", async () => {
  const { router, phone, timers, state } = setup({ focus: true });
  await router.route({ id: "n1", kind: "question", threadId: "t1" });
  assert.equal(timers.length, 0);
  assert.deepEqual(phone.delivered, []);
  await router.route({ id: "n2", kind: "question", threadId: "t1", urgency: "urgent" });
  assert.equal(timers.length, 1, "urgent breaks through");
  const strict = setup({ focus: true, settings: { urgentBreaksThrough: false } });
  await strict.router.route({ id: "n3", kind: "question", threadId: "t1", urgency: "urgent" });
  assert.equal(strict.timers.length, 0);
  state.focus = false;
});

test("the first answer wins and the item is withdrawn everywhere it went", async () => {
  const { router, desktop, phone, fire, timers } = setup();
  await router.route({ id: "a1", kind: "approval", threadId: "t1" });
  await fire();
  const [first, second] = await Promise.all([router.close("a1", { status: "approved", channel: "phone" }), router.close("a1", { status: "denied", channel: "desktop" })]);
  assert.deepEqual([first, second], [true, false]);
  assert.deepEqual(desktop.withdrawn, [["a1", { status: "approved", channel: "phone" }]]);
  assert.deepEqual(phone.withdrawn.map(([id]) => id), ["a1"]);
  assert.equal(timers.length, 0);
});

test("opening the conversation withdraws its results and stops approvals escalating", async () => {
  const { router, desktop, timers } = setup();
  await router.route({ id: "r1", kind: "result", threadId: "t1" });
  await router.route({ id: "a1", kind: "approval", threadId: "t1" });
  await router.seen("t1");
  assert.deepEqual(desktop.withdrawn.map(([id]) => id), ["r1"]);
  assert.equal(timers.length, 0);
  assert.deepEqual(router.list().map((e) => e.id), ["a1"]);
});

test("settings are normalised: unknown channels dropped, delays clamped, defaults kept", () => {
  const s = normalizeNotifySettings({ channels: { approval: ["desktop", "Bad Id", "phone", "phone"] }, escalateAfterSec: { normal: 1, urgent: "x" }, skipWhileViewing: false });
  assert.deepEqual(s.channels.approval, ["desktop", "phone"]);
  assert.deepEqual(s.channels.message, ["desktop", "device"]);
  assert.deepEqual(s.escalateAfterSec, { normal: 30, urgent: 120 });
  assert.equal(s.skipWhileViewing, false);
  assert.equal(s.urgentBreaksThrough, true);
});

test("By default every kind goes to the desktop, then the person's phone or browser (device)", () => {
  const s = normalizeNotifySettings();
  for (const kind of ["approval", "question", "result", "message"]) assert.deepEqual(s.channels[kind], ["desktop", "device"], kind);
});

// Work that was started on a phone answers on that phone.
function withPhone({ devices = 1, trusted = false, settings = {} } = {}) {
  const base = setup({ settings: { channels: undefined, ...settings } });
  const device = fakeChannel("device", { trusted });
  device.items = [];
  device.deliver = async (item) => { device.delivered.push(item.id); device.items.push(item); return devices > 0; };
  base.router.addChannel(device);
  return { ...base, device };
}
const settle = () => new Promise((r) => setImmediate(r));
const desk = { threadId: "t1", visible: true, focused: true };
const onPhone = { ...desk, deviceId: "phone-a" };

test("a turn from a phone: the phone comes first at an unlocked desk, also with the conversation open there, and the desktop is next", async () => {
  const { router, presence, desktop, device, fire } = withPhone();
  presence.report("win1", desk);
  for (const kind of ["result", "approval"]) {
    assert.equal((await router.route({ id: kind, kind, threadId: "t1", deviceId: "phone-a" })).state, "delivered", kind);
  }
  assert.deepEqual([device.delivered, desktop.delivered], [["result", "approval"], []]);
  assert.equal(device.items[0].deviceId, "phone-a", "that device, not all");
  assert.equal(await fire(), 900_000);
  assert.deepEqual(desktop.delivered, ["result"]);
  // Coming to the conversation at the computer afterwards is seeing it.
  await router.seen("t1");
  assert.deepEqual(device.withdrawn.map(([id]) => id), ["result"]);
});

test("a phone that can't be woken costs no waiting: the desktop gets it at once", async () => {
  const { router, desktop, device } = withPhone({ devices: 0 });
  await router.route({ id: "r1", kind: "result", threadId: "t1", deviceId: "phone-a" });
  assert.deepEqual([device.delivered, desktop.delivered], [["r1"], ["r1"]]);
});

test("an approval that may not go to a phone stays at the computer, whoever started the turn", async () => {
  const { router, presence, desktop, device } = withPhone();
  presence.report("win1", desk);
  assert.equal((await router.route({ id: "s1", kind: "approval", threadId: "t1", deviceId: "phone-a", sensitive: true })).state, "in-app");
  presence.report("win1", { visible: false });
  await settle();
  assert.deepEqual([device.delivered, desktop.delivered], [[], ["s1"]]);
});

test("a phone that shows the conversation has seen it, whatever the computer's screen does", async () => {
  for (const away of [() => {}, (p) => p.setLocked(true), (p) => p.setIdle(true)]) {
    const { router, presence, desktop, device } = withPhone();
    away(presence);
    presence.report("device:c1", onPhone);
    assert.equal((await router.route({ id: "r1", kind: "result", threadId: "t1" })).state, "seen");
    assert.equal((await router.route({ id: "a1", kind: "approval", threadId: "t1", deviceId: "phone-a" })).state, "in-app");
    assert.deepEqual([device.delivered, desktop.delivered], [[], []]);
    presence.remove("device:c1"); // put away unanswered
    await settle();
    assert.deepEqual(device.delivered, ["a1"]);
  }
});

test("another phone that shows the conversation doesn't stand in for the one that asked", async () => {
  const { router, presence, device } = withPhone();
  presence.report("device:c2", { ...onPhone, deviceId: "tablet" });
  assert.equal((await router.route({ id: "a1", kind: "approval", threadId: "t1", deviceId: "phone-a" })).state, "delivered");
  assert.deepEqual(device.delivered, ["a1"]);
});

test("what only the computer may answer is shown there too while the phone shows the conversation", async () => {
  const { router, presence, desktop, device } = withPhone();
  presence.report("device:c1", onPhone);
  await router.route({ id: "w1", kind: "approval", threadId: "t1", deviceId: "phone-a", request: { id: "w1", windowOnly: true } });
  assert.deepEqual([device.delivered, desktop.delivered], [[], ["w1"]]);
});

for (const [how, leave] of [["locks", (p) => p.setLocked(true)], ["goes idle", (p) => p.setIdle(true)]]) {
  test(`what waits on the desktop goes on at once when the person ${how}, and only once`, async () => {
    const { router, presence, desktop, device, timers } = withPhone();
    await router.route({ id: "q1", kind: "question", threadId: "t1" });
    await router.route({ id: "s1", kind: "approval", threadId: "t1", sensitive: true });
    assert.deepEqual([desktop.delivered, device.delivered], [["q1", "s1"], []]);
    leave(presence);
    await settle();
    assert.deepEqual(device.delivered, ["q1"], "never the one that may not leave the computer");
    assert.equal(timers.length, 0, "its old timer is gone");
    presence.setLocked(false); presence.setIdle(false); leave(presence);
    await settle();
    assert.deepEqual([desktop.delivered, device.delivered], [["q1", "s1"], ["q1"]]);
  });
}

test("a focus mode still keeps things off the phone when the person leaves", async () => {
  const { router, presence, device, state } = withPhone();
  state.focus = true;
  await router.route({ id: "q1", kind: "question", threadId: "t1" });
  presence.setLocked(true);
  await settle();
  assert.deepEqual(device.delivered, []);
});
