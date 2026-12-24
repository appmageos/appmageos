// Presence from the session (lock screen, logind idle/locked hints), desktop delivery
// held while locked and delivered on unlock with one "what waited" summary.
import test from "node:test";
import assert from "node:assert/strict";
import { NotificationRouter, Presence } from "../src/server/ai/notify/NotificationRouter.js";
import { SessionPresenceSource, presenceFrom, lockUnitActive } from "../src/server/ai/notify/SessionPresenceSource.js";

function fakeChannel(id, { local = false } = {}) {
  const channel = { id, trusted: true, local, delivered: [] };
  channel.deliver = async (item) => { channel.delivered.push(item.id); };
  channel.withdraw = async () => {};
  return channel;
}

function setup(settings = {}) {
  const desktop = fakeChannel("desktop", { local: true });
  const phone = fakeChannel("phone");
  const presence = new Presence();
  const returned = [];
  const timers = [];
  const router = new NotificationRouter({
    channels: [desktop, phone], presence,
    settings: () => ({ channels: { approval: ["desktop", "phone"], question: ["desktop"], result: ["desktop"], message: ["desktop"] }, ...settings }),
    onReturn: (waited) => { returned.push(waited.map((w) => w.id)); },
    setTimer: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; },
    clearTimer: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
  });
  return { router, presence, desktop, phone, returned };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("presence: idle and locked are both away; locked wins", () => {
  const presence = new Presence();
  assert.equal(presence.state(), "active");
  presence.setIdle(true);
  assert.equal(presence.state(), "idle");
  assert.equal(presence.away(), true);
  presence.setLocked(true);
  assert.equal(presence.state(), "locked");
  presence.report("w", { threadId: "t1", visible: true, focused: true });
  assert.equal(presence.isViewing("t1"), false, "a locked screen is nobody viewing");
});

test("locked: desktop delivery waits for the unlock, then one summary of what waited", async () => {
  const { router, presence, desktop, phone, returned } = setup();
  presence.setLocked(true);
  await router.route({ id: "q1", kind: "question", threadId: "t1" });
  await router.route({ id: "r1", kind: "result", threadId: "t2" });
  await router.route({ id: "a1", kind: "approval", threadId: "t3" });
  assert.deepEqual(desktop.delivered, [], "nothing shows on a locked screen");
  assert.deepEqual(phone.delivered, ["a1"], "a channel that reaches them elsewhere still goes now");
  presence.setLocked(false);
  await tick(); await tick();
  assert.deepEqual(desktop.delivered.sort(), ["a1", "q1", "r1"]);
  assert.deepEqual(returned.map((ids) => ids.sort()), [["a1", "q1", "r1"]]);
});

test("holdWhileLocked off: the desktop still gets it while locked", async () => {
  const { router, presence, desktop, returned } = setup({ holdWhileLocked: false });
  presence.setLocked(true);
  await router.route({ id: "q1", kind: "question", threadId: "t1" });
  assert.deepEqual(desktop.delivered, ["q1"]);
  presence.setLocked(false);
  await tick();
  assert.deepEqual(returned, []);
});

test("idle (not locked) reorders but does not hold the desktop", async () => {
  const { router, presence, desktop, phone } = setup();
  presence.setIdle(true);
  await router.route({ id: "a1", kind: "approval", threadId: "t1" });
  assert.deepEqual(phone.delivered, ["a1"], "away: the next channel first");
  await router.route({ id: "q1", kind: "question", threadId: "t1" });
  assert.deepEqual(desktop.delivered, ["q1"]);
});

test("the session source maps the lock unit and logind hints onto presence", () => {
  assert.deepEqual(presenceFrom({ lockUnitActive: true }), { locked: true, idle: false });
  assert.deepEqual(presenceFrom({ lockedHint: true, idleHint: true }), { locked: true, idle: true });
  assert.equal(lockUnitActive("activating"), true);
  assert.equal(lockUnitActive("inactive"), false);
  const presence = new Presence();
  const source = new SessionPresenceSource({ presence, loadDbus: async () => { throw new Error("no bus"); } });
  source.apply({ lockUnitActive: true });
  assert.equal(presence.state(), "locked");
  source.apply({ lockUnitActive: false, idleHint: true });
  assert.equal(presence.state(), "idle");
  source.apply({ idleHint: false });
  assert.equal(presence.state(), "active");
});

test("the session source reads the lock unit and logind over D-Bus and follows their signals", async () => {
  const presence = new Presence();
  class Variant { constructor(value) { this.value = value; } }
  class Message { constructor(fields) { Object.assign(this, fields); } }
  const buses = [];
  const bus = (kind) => {
    const listeners = [];
    const b = {
      kind, listeners,
      on: (event, fn) => { if (event === "message") listeners.push(fn); },
      emit: (msg) => listeners.forEach((fn) => fn(msg)),
      disconnect() {},
      call: async (msg) => {
        if (msg.member === "LoadUnit") return { body: ["/unit/lock"] };
        if (msg.member === "Get" && msg.body[1] === "ActiveState") return { body: [new Variant("inactive")] };
        if (msg.member === "GetUser") { assert.deepEqual(msg.body, [1000]); return { body: ["/user/1000"] }; }
        if (msg.member === "Get" && msg.body[1] === "Display") { assert.equal(msg.path, "/user/1000"); return { body: [new Variant(["2", "/session/2"])] }; }
        if (msg.member === "GetAll") return { body: [{ LockedHint: new Variant(false), IdleHint: new Variant(false) }] };
        return { body: [] };
      },
    };
    buses.push(b);
    return b;
  };
  const dbus = { Variant, Message, sessionBus: () => bus("user"), systemBus: () => bus("system") };
  const source = new SessionPresenceSource({ presence, loadDbus: async () => dbus, userBusAddress: "unix:path=/x", uid: 1000, readMark: async () => "none" });
  await source.start();
  assert.equal(presence.state(), "active");
  buses.find((b) => b.kind === "user").emit({ member: "PropertiesChanged", path: "/unit/lock", body: ["org.freedesktop.systemd1.Unit", { ActiveState: new Variant("active") }] });
  assert.equal(presence.state(), "locked", "our lock screen started");
  buses.find((b) => b.kind === "user").emit({ member: "PropertiesChanged", path: "/unit/lock", body: ["org.freedesktop.systemd1.Unit", { ActiveState: new Variant("inactive") }] });
  await new Promise((resolve) => setImmediate(resolve)); // the lock's mark is read
  buses.find((b) => b.kind === "system").emit({ member: "PropertiesChanged", path: "/session/2", body: ["org.freedesktop.login1.Session", { IdleHint: new Variant(true) }] });
  assert.equal(presence.state(), "idle", "logind's idle hint for the person's own session");
  source.stop();
});
