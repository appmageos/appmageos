import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { LockedHint, lockedByUnit } from "../src/server/desktop/LockedHint.js";
import { SessionLock } from "../src/server/desktop/SessionLock.js";
import { screenLockMark } from "../src/server/desktop/ScreenLockMark.js";
import { SessionPresenceSource, presenceFrom } from "../src/server/ai/notify/SessionPresenceSource.js";

class Variant { constructor(value) { this.value = value; } }
class Message { constructor(fields) { Object.assign(this, fields); } }
const settle = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
const desktop = { Class: new Variant("user"), Type: new Variant("wayland") };

/** logind with these sessions, [id, uid, properties]; `answer` may hang or refuse. */
function logind(sessions, answer = async () => {}) {
  const set = [];
  const deadline = (ms) => new Promise((_, reject) => { setTimeout(() => reject(new Error("no answer")), ms); });
  const open = async (_service, objectPath, _iface, { timeoutMs }) => {
    await Promise.race([answer(objectPath), deadline(timeoutMs)]);
    return {
      ListSessions: async () => sessions.map(([id, uid]) => [id, uid, "someone", "", `/session/${id}`]),
      GetAll: async () => sessions.find(([id]) => objectPath === `/session/${id}`)[2],
      SetLockedHint: async (locked) => { set.push([objectPath, locked]); },
    };
  };
  return { set, open };
}

test("true once the lock is confirmed, false only when it is no longer held", () => {
  assert.equal(lockedByUnit({ state: "activating" }), null, "not confirmed yet, or coming back after a crash");
  assert.equal(lockedByUnit({ state: "active" }), true);
  assert.equal(lockedByUnit({ state: "deactivating" }), null);
  assert.equal(lockedByUnit({ state: "inactive", mark: "none" }), false, "the right password");
  assert.equal(lockedByUnit({ state: "inactive", mark: "held" }), true, "stopped: the screen stays covered");
  assert.equal(lockedByUnit({ state: "failed", mark: "held" }), true);
  assert.equal(lockedByUnit({ state: "inactive", mark: "damaged" }), true);
});

test("every graphical session of the account is marked, whichever is the main one", async () => {
  const sessions = [["2", 1000, desktop], ["5", 1000, desktop], ["3", 1000, { Class: new Variant("manager"), Type: new Variant("unspecified") }],
    ["4", 1000, { Class: new Variant("user"), Type: new Variant("tty") }], ["9", 1001, desktop]];
  const { set, open } = logind(sessions);
  const hint = new LockedHint({ uid: 1000, open });
  await hint.set(true);
  sessions.reverse(); // logind prefers another one now
  await hint.set(false);
  assert.deepEqual(set, [["/session/2", true], ["/session/5", true], ["/session/5", false], ["/session/2", false]]);
});

test("a session that ends in between does not keep the others waiting", async () => {
  let gone = true;
  const { set, open } = logind([["2", 1000, desktop], ["5", 1000, desktop]], async (at) => { if (gone && at === "/session/2") { gone = false; throw new Error("no such session"); } });
  const hint = new LockedHint({ uid: 1000, open, retryMs: [5] });
  await hint.set(false);
  assert.deepEqual(set[0], ["/session/5", false]);
});

test("on the login screen there is nothing to tell logind", async () => {
  const { set, open } = logind([["1", 959, { Class: new Variant("greeter"), Type: new Variant("wayland") }]]);
  const warnings = [];
  await new LockedHint({ uid: 959, open, log: { warn: (text) => warnings.push(text) } }).set(false);
  assert.deepEqual([set, warnings], [[], []]);
});

test("when logind does not answer it is told later, and never stays at locked after an unlock", async () => {
  let deaf = true;
  const warnings = [];
  const { set, open } = logind([["2", 1000, desktop]], () => (deaf ? new Promise(() => {}) : undefined));
  const hint = new LockedHint({ uid: 1000, open, deadlineMs: 10, retryMs: [15], log: { warn: (text) => warnings.push(text) } });
  const before = Date.now();
  hint.unitChanged({ state: "active" });
  assert.ok(Date.now() - before < 10, "the caller never waits");
  await settle(40);
  hint.unitChanged({ state: "inactive", mark: "none" });
  await settle(40);
  assert.ok(warnings.length > 0);
  deaf = false;
  await hint.running;
  assert.deepEqual(set, [["/session/2", false]], "the outdated value is not sent any more");
});

test("windows follow the lock screen itself, whatever logind still says", () => {
  assert.equal(presenceFrom({ lockUnitActive: false, lockedHint: true }).locked, false);
  assert.equal(presenceFrom({ lockUnitActive: true, lockedHint: false }).locked, true);
  assert.equal(presenceFrom({ lockedHint: true }).locked, true, "the lock screen's state is unknown");
});

/** A session whose lock screen's unit and mark the test sets. */
async function session({ failures = 0 } = {}) {
  const now = { state: "inactive", mark: "none" };
  const on = {};
  const emit = (message) => on.message(message);
  const seen = [];
  const bus = () => ({
    on: (event, listener) => { on[event] = listener; }, disconnect() {},
    call: async ({ member }) => {
      if (failures-- > 0) throw new Error("the user manager is busy");
      if (member === "LoadUnit") return { body: ["/unit/lock"] };
      return { body: member === "Get" ? [new Variant(now.state)] : [] };
    },
  });
  const lock = new SessionLock({
    onLockUnit: (unit) => seen.push(lockedByUnit(unit)),
    createSource: (options) => new SessionPresenceSource({ ...options, userBusAddress: "unix:path=/x", uid: 1000, readMark: async () => now.mark, retryMs: 5, heldMs: 5,
      loadDbus: async () => ({ Variant, Message, sessionBus: bus, systemBus: () => { throw new Error("no logind"); } }) }),
  });
  await lock.start();
  const change = async (next, mark = now.mark) => {
    Object.assign(now, { state: next, mark });
    emit({ member: "PropertiesChanged", path: "/unit/lock", body: ["org.freedesktop.systemd1.Unit", { ActiveState: new Variant(next) }] });
    await settle(2);
  };
  return { lock, seen, change, now, lose: () => on.error(new Error("read ECONNRESET")) };
}

test("lock, crash, lock again, unlock", async () => {
  const { lock, seen, change } = await session();
  await change("activating");
  await change("active", "held");
  await change("activating"); // crashed, started again
  await change("active");
  await change("inactive", "none");
  assert.deepEqual(seen, [false, null, true, null, true, false]);
  assert.equal(await lock.isLocked(), false);
  lock.stop();
});

test("a stopped lock screen leaves the session locked until the lock is really gone", async () => {
  const { lock, seen, change, now } = await session();
  await change("active", "held");
  await change("inactive"); // systemctl stop: nothing was typed
  assert.equal(await lock.isLocked(), true);
  assert.equal(seen.at(-1), true);
  now.mark = "none"; // its compositor ended; no unit says so
  await settle(30);
  assert.equal(await lock.isLocked(), false, "the next sign-in has its windows");
  assert.equal(seen.at(-1), false);
  lock.stop();
});

test("a damaged mark counts as locked for others and never keeps the person's windows shut", async () => {
  const { lock, seen, change } = await session();
  await change("active", "held");
  await change("inactive", "damaged");
  assert.equal(await lock.isLocked(), false);
  assert.equal(seen.at(-1), true);
  lock.stop();
});

test("a first reading that fails is tried again", async () => {
  const { lock } = await session({ failures: 2 });
  assert.equal(lock.source.lockKnown, false);
  await settle(60);
  assert.equal(lock.source.lockKnown, true);
  lock.stop();
});

test("a bus lost while the screen is locked leaves it locked, and the next connection reads it again", async () => {
  const { lock, change, now, lose } = await session();
  await change("active", "held");
  await change("inactive"); // stopped: only the mark still says locked
  assert.equal(await lock.isLocked(), true);
  lose();
  assert.equal(await lock.isLocked(), true, "a lost connection unlocks nothing");
  await settle(40);
  assert.equal(await lock.isLocked(), true, "read again: the mark still holds it");
  now.mark = "none"; // unlocked while nothing was heard
  lose();
  await settle(60);
  assert.equal(await lock.isLocked(), false);
  await change("active", "held");
  assert.equal(await lock.isLocked(), true, "the new connection is listened to");
  lock.stop();
});

test("the mark counts only for the compositor it names", async () => {
  const runtimeDir = await mkdtemp(path.join(os.tmpdir(), "lock-mark-"));
  const file = path.join(runtimeDir, "appmage/screen-locked");
  const read = () => screenLockMark({ runtimeDir });
  try {
    assert.equal(await read(), "none");
    await mkdir(path.dirname(file));
    const stat = await readFile("/proc/self/stat", "utf8");
    const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    await writeFile(file, `${process.pid} ${start}\n`);
    assert.equal(await read(), "held");
    await writeFile(file, `${process.pid} ${Number(start) + 1}\n`);
    assert.equal(await read(), "none", "another process has the number now");
    await writeFile(file, `4194999 ${start}\n`);
    assert.equal(await read(), "none", "the compositor is gone");
    for (const text of ["", "locked", `${process.pid} ${start}`, `${process.pid} ${start}\nmore`]) {
      await writeFile(file, text);
      assert.equal(await read(), "damaged", JSON.stringify(text));
    }
    await rm(file);
    await writeFile(path.join(runtimeDir, "other"), `${process.pid} ${start}\n`);
    await symlink(path.join(runtimeDir, "other"), file);
    assert.equal(await read(), "damaged", "a link is not followed");
  } finally { await rm(runtimeDir, { recursive: true, force: true }); }
});
