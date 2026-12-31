// USB sticks, cards and external disks in the session (project/docs/architecture/specs/removable-media.md).
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import FileManagerRpc from "../src/server/rpc/FileManagerRpc.js";
import DiskService from "../src/server/services/DiskService.js";
import RemovableMediaService from "../src/server/services/RemovableMediaService.js";
import RemovableMediaRpc from "../src/server/rpc/RemovableMediaRpc.js";
import { runAsAgent } from "../src/server/helpers/agent-actor.js";
import { removableDisks } from "../src/server/helpers/removable-disks.js";
import { SessionLock } from "../src/server/desktop/SessionLock.js";
import { SessionPresenceSource } from "../src/server/ai/notify/SessionPresenceSource.js";
import DesktopSessionService from "../src/server/services/DesktopSessionService.js";
import { lockedExitQuestions } from "../src/server/desktop/LockedExit.js";
import { ActivityRegistry } from "../src/server/desktop/SessionEnd.js";
import { mediaReason } from "../src/client/core/RemovableMediaText.js";

const HOME = "/run/media/appmage/1000";
const part = (name, more = {}) => ({ name, type: "part", fstype: "vfat", label: "PHOTOS", uuid: `U-${name}`, size: 8e9, ro: false, mountpoints: [null], ...more });
const stick = (name = "sdb", seq = 57, more = {}) => ({ name, type: "disk", size: 8e9, rm: true, hotplug: true, tran: "usb", model: "Ultra", "disk-seq": seq, mountpoints: [null], children: [part(`${name}1`)], ...more });
const tick = () => new Promise(resolve => setTimeout(resolve, 5));

async function setup(t, { root = {}, ...options } = {}) {
  const folder = await mkdtemp(path.join(os.tmpdir(), "removable-"));
  const world = { devices: [], calls: [], notices: [], dismissed: [], asked: [], events: [], flushed: [], locked: false, installing: false, transfers: new Map(), cleaned: 0, folder };
  const answers = {
    mount: volume => { const found = world.devices.flatMap(disk => disk.children || [disk]).find(item => item.name === volume.split(":")[0]); found.mountpoints = [`${HOME}/${found.label}`]; return { ok: true, path: `${HOME}/${found.label}`, readOnly: false }; },
    eject: disk => { for (const item of world.devices.find(entry => entry.name === disk.split(":")[0]).children) item.mountpoints = [null]; return { ok: true, safeToRemove: true, closed: 1, poweredOff: false }; },
    unmount: disk => ({ ...answers.eject(disk), safeToRemove: undefined }), tidy: () => ({ ok: true, removed: 1 }), ...root
  };
  const services = {
    Root1ClientService: { run: async ([verb, action, volume]) => { assert.equal(verb, "removable-media"); world.calls.push([action, volume]); return answers[action](volume); } },
    OSNotificationService: { addNotification: async notice => { world.notices.push(notice); }, dismissNotification: id => { world.dismissed.push(id); } },
    TaskRunnerService: { transferFolders: world.transfers, cleanInterruptedTransfers: () => { world.cleaned += 1; } },
    DesktopSessionService: { installRunning: async () => world.installing },
    SessionEndService: Object.assign(world.busy = new ActivityRegistry(), { begin: async action => { world.asked.push([action, world.busy.list().map(item => item.label)]); return { proceed: !world.busy.size() }; } })
  };
  world.monitor = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), kill() {} });
  const start = () => new RemovableMediaService({ io: { emit: (name, value) => world.events.push([name, value]) }, getService: async name => { if (!services[name]) throw new Error("no service"); return services[name]; } }, {
    uid: 1000, loginScreen: false, read: async () => removableDisks(structuredClone({ blockdevices: world.devices }), 1000), flush: async place => { world.flushed.push(place); }, spawnMonitor: () => world.monitor, installed: async () => !world.live,
    runtimeFile: path.join(folder, "ejected.json"), createLock: ({ onChange }) => { world.unlock = () => { world.locked = false; onChange(false); }; return { isLocked: async () => world.locked, isUnlocked: async () => !world.locked && !world.lockUnknown, stop() {} }; }, ...options });
  world.start = start;
  world.service = start();
  t.after(async () => { await world.service.destroy(); await rm(folder, { recursive: true, force: true }); });
  await world.service.initialize();
  world.plug = async (...disks) => { world.devices = disks; await world.service.refresh(); };
  return world;
}

test("a stick that is plugged in opens by itself, and Files is told", async t => {
  const w = await setup(t);
  await w.plug(stick());
  assert.deepEqual(w.calls, [["mount", "sdb1:57"]]);
  const [disk] = w.service.list();
  assert.equal(disk.state, "open"); assert.equal(disk.volumes[0].path, `${HOME}/PHOTOS`);
  assert.equal(w.events.at(-1)[0], "removable-media-changed"); assert.equal(w.events.at(-1)[1][0].state, "open");
  assert.equal(w.notices.length, 1); await tick(); assert.equal(w.cleaned, 1, "leftovers of a copy cut off on this stick are removed");
  await w.service.refresh(); assert.equal(w.calls.length, 1, "once");
});

test("udev's burst of events leads to one look", async t => {
  const w = await setup(t);
  let reads = 0; const read = w.service.read; w.service.read = () => { reads += 1; return read(); };
  w.devices = [stick()];
  for (let i = 0; i < 6; i += 1) w.monitor.stdout.emit("data", "UDEV add");
  await new Promise(resolve => setTimeout(resolve, 600));
  assert.equal(reads, 1); assert.equal(w.service.list()[0].state, "open");
});

test("nothing opens behind the lock screen or while AppMageOS is being installed", async t => {
  const w = await setup(t);
  w.locked = true; await w.plug(stick()); assert.deepEqual(w.calls, []); assert.equal(w.service.list()[0].state, "closed");
  w.installing = true; w.unlock(); await w.service.queue; assert.deepEqual(w.calls, []);
  w.installing = false; w.unlock(); await w.service.queue; assert.deepEqual(w.calls, [["mount", "sdb1:57"]]);
});

test("a lock state that cannot be read counts as locked, and a click opens nothing behind a lock", async t => {
  const w = await setup(t); w.lockUnknown = true;
  await w.plug(stick()); assert.deepEqual(w.calls, []); assert.equal((await w.service.open("sdb:57")).code, "LOCKED");
  w.lockUnknown = false; w.locked = true; assert.equal((await w.service.open("sdb:57")).code, "LOCKED"); assert.deepEqual(w.calls, []);
  w.unlock(); await w.service.queue; assert.equal(w.service.list()[0].state, "open");
  w.locked = true; assert.equal((await w.service.eject("sdb:57")).ok, true, "closing it is always allowed");
});

test("right after the unlock Root1 may still see the lock: the disk opens as soon as it does not, with one notice", async t => {
  let still = 3; let w;
  const root = { mount: () => still-- > 0 ? { ok: false, code: "LOCKED" } : { ok: true, path: `${HOME}/PHOTOS`, readOnly: false } };
  w = await setup(t, { root, lockRetryMs: [1, 1, 1, 1] });
  w.locked = true; await w.plug(stick()); w.unlock();
  for (let i = 0; i < 1000 && !w.notices.length; i += 1) await tick(); // (the notice comes last)
  assert.equal(w.calls.length, 4); assert.equal(w.service.list()[0].state, "open"); assert.equal(w.notices.length, 1);
  still = 2; assert.equal((await w.service._openNow(w.service.disks[0], w.service.disks[0].volumes[0])).ok, true, "a click waits for it");
});

test("a Root1 that goes on seeing a lock is not asked for ever", async t => {
  const w = await setup(t, { root: { mount: () => ({ ok: false, code: "LOCKED" }) }, lockRetryMs: [1, 1] });
  await w.plug(stick()); for (let i = 0; i < 12; i += 1) await tick();
  assert.equal(w.calls.length, 3); assert.equal((await w.service.open("sdb:57")).code, "LOCKED"); assert.deepEqual(w.notices, []);
});

test("the lock's first answer: failed or late is not 'unlocked'", async () => {
  const lock = source => new SessionLock({ createSource: ({ presence }) => ({ stop() {}, ...source(presence) }) });
  assert.equal(await lock(() => ({ lockKnown: false, start: async () => {} })).isUnlocked(), false);
  assert.equal(await lock(() => ({ lockKnown: false, start: () => new Promise(() => {}) })).isUnlocked(), false);
  assert.equal(await lock(presence => ({ lockKnown: true, start: async () => { presence.setLocked(true); } })).isUnlocked(), false);
  assert.equal(await lock(() => ({ lockKnown: true, start: async () => {} })).isUnlocked(), true);
  const broken = new SessionPresenceSource({ presence: { setLocked() {}, state: () => "active" }, userBusAddress: "unix:path=/none", loadDbus: async () => ({ sessionBus() { throw new Error("no bus"); }, systemBus() { throw new Error("no bus"); } }) });
  await broken.start(); assert.equal(broken.lockKnown, false);
});

test("the Assistant opens another format only when the person allows it; a person's click and FAT need no question", async t => {
  const asked = []; let said = "deny";
  const w = await setup(t, { ask: async text => { asked.push(text(key => key)); if (said === "none") throw Object.assign(new Error("x"), { code: "QUESTION_NOT_SHOWN" }); return said; } });
  await w.plug(stick("sdb", 57, { children: [part("sdb1", { fstype: "ext4" })] }), stick("sdc", 58)); w.calls.length = 0;
  const rpc = Object.create(RemovableMediaRpc.prototype); rpc.appServer = { getService: async () => w.service };
  assert.equal((await rpc.open({ disk: "sdb:57" }, { actor: "assistant" })).code, "NOT_ALLOWED");
  said = "none"; assert.equal((await runAsAgent(() => rpc.open({ disk: "sdb:57" }))).code, "NOT_ASKED");
  assert.deepEqual(w.calls, []); assert.equal(asked.length, 2); assert.match(asked[0].message, /Assistant/u);
  assert.equal((await rpc.open({ disk: "sdc:58" }, { actor: "assistant" })).ok, true); assert.equal(asked.length, 2);
  said = "allow"; assert.equal((await rpc.open({ disk: "sdb:57" }, { actor: "automation" })).ok, true); assert.equal(asked.length, 3);
  assert.equal((await w.service.eject("sdb:57")).ok, true); assert.equal((await rpc.open({ disk: "sdb:57" }, {})).ok, true); assert.equal(asked.length, 3);
});

test("only FAT and exFAT open by themselves; anything else waits for a click, and the person is told once", async t => {
  for (const fstype of ["ntfs", "ext4", "ext3", "ext2", "btrfs", "xfs", "iso9660", "udf", "f2fs"]) {
    const w = await setup(t); await w.plug(stick("sdb", 57, { children: [part("sdb1", { fstype })] })); await w.service.refresh();
    assert.deepEqual(w.calls, [], fstype); assert.deepEqual(w.notices.map(notice => notice.text), ["Click it in Files to open it."], fstype);
    await w.service.open("sdb:57"); assert.deepEqual(w.calls, [["mount", "sdb1:57"]], fstype);
  }
  for (const fstype of ["vfat", "exfat"]) { const w = await setup(t); await w.plug(stick("sdb", 57, { children: [part("sdb1", { fstype })] })); assert.equal(w.calls.length, 1, fstype); }
});

test("a disk with 200 partitions, one that comes and goes all the time, and events that never stop", async t => {
  const many = await setup(t);
  await many.plug(stick("sdb", 57, { children: Array.from({ length: 200 }, (_, index) => part(`sdb${index + 1}`, { label: `P${index}` })) })); await many.service.refresh(); assert.equal(many.calls.length, 16);
  const loose = await setup(t);
  for (let seq = 1; seq <= 40; seq += 1) await loose.plug(stick("sdb", seq));
  assert.equal(loose.calls.filter(([action]) => action === "mount").length, 10); assert.equal((await loose.service.open("sdb:40")).ok, true, "a click still opens it");
  const storm = await setup(t); let reads = 0; const read = storm.service.read; storm.service.read = () => { reads += 1; return read(); };
  const events = setInterval(() => storm.monitor.stdout.emit("data", "UDEV change"), 100);
  await new Promise(resolve => setTimeout(resolve, 2600)); clearInterval(events); assert.equal(reads, 1);
});

test("tried from the install drive, a disk is shown but opens only when asked: the installer refuses an open disk", async t => {
  const w = await setup(t);
  w.live = true; await w.plug(stick()); assert.deepEqual(w.calls, []); assert.equal(w.service.list()[0].state, "closed");
  assert.equal((await w.service.open("sdb:57")).ok, true);
});

test("disks of the computer itself are not offered", () => {
  const seen = (...devices) => removableDisks({ blockdevices: devices }, 1000).map(disk => disk.id);
  assert.deepEqual(seen(stick()), ["sdb:57"]);
  assert.deepEqual(seen(stick("sda", 1, { rm: false, hotplug: false, tran: "sata" }), stick("sda", 1, { rm: false, hotplug: true, tran: "sata" })), []);
  assert.deepEqual(seen(stick("sdb", 2, { children: [part("sdb1", { mountpoints: ["/"] })] })), [], "the live stick");
  assert.deepEqual(seen(stick("sdb", 2, { children: [part("sdb1", { mountpoints: ["[SWAP]"] })] })), []);
  assert.deepEqual(seen(stick("sdb", 2, { children: [part("sdb1", { fstype: "crypto_LUKS", children: [{ name: "x", type: "crypt", mountpoints: [null] }] })] })), []);
  assert.deepEqual(seen(stick("sdb", 2, { size: 0 })), [], "an empty card reader");
  const [boot] = removableDisks({ blockdevices: [stick("sdb", 3, { children: [part("sdb1", { parttype: "c12a7328-f81f-11d2-ba4b-00a0c93ec93b", label: "ESP" }), part("sdb2")] })] }, 1000);
  assert.deepEqual(boot.volumes.map(volume => volume.id), ["sdb2:3"], "a start partition is not the person's");
});

test("safe to remove is said only when Root1 confirmed it, after the person's data was written out", async t => {
  const order = [];
  const w = await setup(t, { flush: async () => { order.push("flush"); }, root: {} });
  await w.plug(stick()); w.notices.length = 0;
  const run = w.service._root.bind(w.service); w.service._root = (...args) => { order.push(args[0]); return run(...args); };
  const answer = await w.service.eject("sdb:57");
  assert.deepEqual([answer.ok, answer.state, answer.safeToRemove], [true, "ejected", true]); assert.deepEqual(order, ["flush", "eject"]);
  assert.match(w.notices[0].title, /You can remove PHOTOS now/u);
  await w.service.queue; assert.equal(w.service.list()[0].state, "ejected");
  assert.equal(w.calls.filter(([action]) => action === "mount").length, 1, "it is not opened again by itself");
});

test("an answer without the confirmation, a write error or a busy disk is never called safe", async t => {
  for (const [name, options, code] of [
    ["unconfirmed", { root: { eject: () => ({ ok: true }) } }, "FAILED"],
    ["write error", { flush: async () => { throw Object.assign(new Error("x"), { code: "WRITE_FAILED" }); } }, "WRITE_FAILED"],
    ["busy", { root: { eject: () => ({ ok: false, code: "BUSY", programs: ["mpv"] }) } }, "BUSY"],
    ["no answer", { root: { eject: () => { throw new Error("timed out"); } } }, "FAILED"]]) {
    const w = await setup(t, options);
    await w.plug(stick()); w.notices.length = 0;
    const answer = await w.service.eject("sdb:57");
    assert.deepEqual([answer.ok, answer.code, answer.safeToRemove], [false, code, undefined], name);
    assert.equal(w.service.list()[0].state, "open", name); assert.deepEqual(w.notices, [], name);
    if (name === "write error") assert.ok(!w.calls.some(([action]) => action === "eject"));
  }
});

test("a disk is not ejected while files are copied to it", async t => {
  const w = await setup(t);
  await w.plug(stick()); w.transfers.set("task", [`${HOME}/PHOTOS/trip`, "/home/u/a"]);
  assert.equal((await w.service.eject("sdb:57")).code, "COPYING"); assert.deepEqual(w.flushed, []);
  w.transfers.set("task", [`${HOME}/PHOTOS 2/trip`]); assert.equal((await w.service.eject("sdb:57")).ok, true, "another disk's copy does not matter");
});

test("a slow stick: the caller hears 'writing', the state says do not remove, the notice brings the end", async t => {
  let finish; const w = await setup(t, { answerMs: 20, flush: () => new Promise(resolve => { finish = resolve; }) });
  await w.plug(stick()); w.notices.length = 0;
  const answer = await w.service.eject("sdb:57");
  assert.deepEqual([answer.state, answer.safeToRemove], ["writing", false]); assert.equal(w.service.list()[0].state, "writing"); assert.deepEqual(w.notices, []);
  assert.equal((await w.service.eject("sdb:57")).code, "WORKING");
  finish(); for (let i = 0; i < 50 && !w.notices.length; i += 1) await tick();
  assert.match(w.notices[0].title, /You can remove/u); assert.equal(w.service.list()[0].state, "ejected");
});

test("a stick that is pulled out: let go of, and the person is warned once", async t => {
  const w = await setup(t);
  await w.plug(stick()); w.notices.length = 0; await w.plug();
  assert.deepEqual(w.calls.at(-1), ["tidy", "-"]); assert.match(w.notices[0].title, /was removed before it was ejected/u); assert.deepEqual(w.service.list(), []);
  await w.plug(stick("sdb", 58)); assert.deepEqual(w.calls.at(-1), ["mount", "sdb1:58"], "plugged in again it opens again");
  await w.service.eject("sdb:58"); w.notices.length = 0; await w.plug(); assert.deepEqual(w.notices, [], "after an eject nobody is warned");
});

test("pulled out during the eject is a failure with a warning; a disk that switched itself off is not", async t => {
  const pulled = await setup(t, { root: { eject: () => { pulled.devices = []; return pulled.service.refresh().then(() => ({ ok: false, code: "GONE" })); } } });
  await pulled.plug(stick()); pulled.notices.length = 0;
  assert.equal((await pulled.service.eject("sdb:57")).ok, false); assert.match(pulled.notices[0].title, /was removed before it was ejected/u);
  const off = await setup(t, { root: { eject: () => { off.devices = []; return off.service.refresh().then(() => ({ ok: true, safeToRemove: true, poweredOff: true })); } } });
  await off.plug(stick()); off.notices.length = 0; await off.service.eject("sdb:57");
  assert.deepEqual(off.notices.map(notice => notice.title), ["You can remove PHOTOS now"]);
});

test("an ejected stick stays closed when the session server starts again", async t => {
  const w = await setup(t);
  await w.plug(stick()); await w.service.eject("sdb:57"); await w.service.queue;
  assert.deepEqual(JSON.parse(await readFile(path.join(w.folder, "ejected.json"), "utf8")), ["sdb:57"]);
  await w.service.destroy(); w.calls.length = 0; w.service = w.start(); await w.service.initialize(); await w.service.queue;
  assert.deepEqual(w.calls, []); assert.equal(w.service.list()[0].state, "ejected");
  assert.equal((await w.service.open("PHOTOS")).ok, true, "the person can open it again"); assert.equal(w.service.list()[0].state, "open");
});

test("signing out: the last data is written first; a disk that needs longer is named in the question, until it is done", async t => {
  let done; let slow = false; const flushed = [];
  const w = await setup(t, { flush: place => { flushed.push(place); return slow ? new Promise(resolve => { done = resolve; }) : Promise.resolve(); } });
  await w.plug(stick());
  const desktop = new DesktopSessionService(w.service.appServer), performed = []; desktop.performAction = async action => { performed.push(action); return { accepted: true }; };
  const writeOut = w.service.writeOut.bind(w.service); w.service.writeOut = () => writeOut({ waitMs: 20 });
  const services = w.service.appServer.getService; w.service.appServer.getService = async name => name === "RemovableMediaService" ? w.service : name === "DesktopWindowService" ? { isSessionLocked: async () => false } : services(name);
  await desktop.requestAction("logout"); assert.deepEqual(flushed, [`${HOME}/PHOTOS`]); assert.deepEqual(performed, ["logout"]);
  slow = true; const answer = await desktop.requestAction("poweroff");
  assert.equal(answer.accepted, false); assert.deepEqual(performed, ["logout"]); assert.equal(w.asked.at(-1)[1].length, 1); assert.match(w.asked.at(-1)[1][0], /PHOTOS/u);
  await desktop.requestAction("poweroff"); assert.equal(flushed.length, 2, "asked twice, written once");
  done(); await tick(); assert.equal(w.busy.size(), 0);
  slow = false; await desktop.requestAction("lock"); assert.equal(flushed.length, 2, "only when the session ends");
});

test("signing out at the lock screen: the last data is written first, and a disk that needs longer refuses", async t => {
  let done; let slow = false; const flushed = [];
  const w = await setup(t, { flush: place => { flushed.push(place); return slow ? new Promise(resolve => { done = resolve; }) : Promise.resolve(); } });
  await w.plug(stick());
  const writeOut = w.service.writeOut.bind(w.service); w.service.writeOut = () => writeOut({ waitMs: 20 });
  const service = async name => ({ RemovableMediaService: w.service, SessionEndService: w.busy })[name];
  const ask = async () => { const { activity, disk } = lockedExitQuestions("logout", { service }); return Promise.all([activity(), disk()]); };
  assert.deepEqual(await ask(), [false, false], "being written to is no reason once it is done"); assert.deepEqual(flushed, [`${HOME}/PHOTOS`]);
  slow = true; assert.deepEqual(await ask(), [true, false]); done(); await tick();
  slow = false; assert.deepEqual(await ask(), [false, false]);
});

test("a disk that lost its last data is named when the session ends, and an eject that still writes is too", async t => {
  const w = await setup(t, { flush: async () => { throw Object.assign(new Error("x"), { code: "WRITE_FAILED" }); } });
  await w.plug(stick()); await w.service.writeOut(); assert.match(w.busy.list()[0].label, /could not be written/u); w.busy.release(w.busy.list()[0].id);
  let done; w.service.flush = () => new Promise(resolve => { done = resolve; });
  const eject = w.service.eject("sdb:57"); for (let i = 0; i < 50 && !done; i += 1) await tick();
  assert.equal(w.busy.size(), 1); done(); assert.equal((await eject).ok, true); assert.equal(w.busy.size(), 0);
});

test("a disk that cannot be opened says why, once", async t => {
  const w = await setup(t, { root: { mount: () => ({ ok: false, code: "DAMAGED" }) } });
  await w.plug(stick()); await w.service.refresh();
  assert.equal(w.notices.length, 1); assert.match(w.notices[0].text, /Check it for errors/u); assert.equal(w.service.list()[0].volumes[0].problem.code, "DAMAGED");
  const locked = await setup(t); await locked.plug(stick("sdb", 57, { children: [part("sdb1", { fstype: "crypto_LUKS" })] }));
  assert.deepEqual(locked.calls, []); assert.match(locked.notices[0].text, /encrypted/u); assert.equal(locked.service.list()[0].volumes[0].problem.code, "ENCRYPTED");
  const blank = await setup(t); await blank.plug(stick("sdb", 57, { children: [] }));
  assert.deepEqual(blank.calls, []); assert.equal(blank.service.list()[0].volumes[0].problem.code, "NO_FILE_SYSTEM");
});

test("freshly formatted, the same stick opens; closed on purpose, it does not", async t => {
  const w = await setup(t);
  await w.plug(stick()); await w.plug(stick("sdb", 57)); assert.equal(w.calls.length, 1, "unmounted elsewhere: left alone");
  await w.plug(stick("sdb", 57, { children: [part("sdb1", { uuid: "NEW" })] })); assert.equal(w.calls.length, 2);
});

test("Settings can still format a stick that opened by itself: it is closed first", async t => {
  const w = await setup(t); await w.plug(stick());
  const sent = []; let generation = 4;
  const disks = new DiskService({ getService: async name => name === "RemovableMediaService" ? w.service : Promise.reject(new Error("none")) });
  const device = { deviceId: "serial:1", kernelName: "sdb", majorMinor: "8:16" };
  disks.inventory = async refresh => ({ generation: refresh ? ++generation : generation, devices: [device] });
  disks.root = async args => { sent.push(JSON.parse(args[1])); return {}; };
  await disks.format({ deviceId: "serial:1", inventoryGeneration: 3 }); assert.equal(w.service.list()[0].state, "open", "a stale confirmation closes nothing"); assert.equal(sent[0].inventoryGeneration, 3);
  await disks.format({ deviceId: "serial:1", inventoryGeneration: 4 });
  assert.deepEqual(w.calls.at(-1), ["unmount", "sdb:57"]); assert.equal(sent[1].inventoryGeneration, 5); assert.equal(w.service.list()[0].state, "closed");
  assert.equal(w.calls.filter(([action]) => action === "mount").length, 1, "it does not open again under the format");
  await w.service.open("sdb:57"); w.transfers.set("task", [`${HOME}/PHOTOS`]);
  await assert.rejects(disks.format({ deviceId: "serial:1", inventoryGeneration: 5 }), /still being copied/u); assert.equal(sent.length, 2);
});

test("someone who is not at this screen is not asked again and again, but again later", async t => {
  const w = await setup(t, { root: { mount: () => { throw Object.assign(new Error("Removable disk operation failed: no"), { type: "org.appmage.Root1.Error.NotAuthorized" }); } } });
  await w.plug(stick()); assert.deepEqual(w.notices, []); assert.equal(w.service.list()[0].volumes[0].problem.code, "NOT_HERE");
  w.unlock(); await w.service.queue; assert.equal(w.calls.length, 2);
});

test("a disk another account left open is asked for once; Root1 decides, and nobody is disturbed", async t => {
  const w = await setup(t, { root: { mount: () => ({ ok: false, code: "OTHER_ACCOUNT" }) } });
  await w.plug(stick("sdb", 57, { children: [part("sdb1", { mountpoints: ["/run/media/appmage/1001/PHOTOS"] })] })); await w.service.refresh();
  assert.equal(w.calls.length, 1); assert.deepEqual(w.notices, []); assert.equal(w.service.list()[0].volumes[0].path, null);
});

test("the file picker shows the stick that is there now, not the one in the stored inventory", async t => {
  const w = await setup(t); await w.plug(stick());
  const stored = { devices: [{ removable: true, mountpoints: [`${HOME}/OLD`], label: "OLD" }] };
  const services = { RemovableMediaService: w.service, DiskService: { inventory: async () => stored }, StorageAccountService: { listDrives: async () => [] } };
  const rpc = Object.assign(Object.create(FileManagerRpc.prototype), { appServer: { getService: async name => services[name] }, getServices: async () => ({ user: { uid: 1000 }, fileManager: { getUserDirectories: () => Object.fromEntries(["home", "desktop", "documents", "downloads", "pictures", "videos", "music"].map(name => [name, `/home/u/${name}`])) } }) });
  assert.deepEqual((await rpc.getPickerPlaces()).mountedDrives.map(item => [item.label, item.path, item.kind]), [["PHOTOS", `${HOME}/PHOTOS`, "removable"]]);
});

test("a name that two disks have opens neither", async t => {
  const w = await setup(t);
  await w.plug(stick(), stick("sdc", 58)); assert.equal((await w.service.eject("photos")).code, "GONE"); assert.equal((await w.service.eject(`${HOME}/PHOTOS`)).ok, true);
});

test("the live session's account has a system number, and its disks are there all the same", async t => {
  const w = await setup(t, { uid: 947 }); w.live = true; await w.plug(stick());
  assert.equal(w.service.list().length, 1); assert.deepEqual(w.calls, []);
  assert.equal((await w.service.open("sdb:57")).ok, true); assert.deepEqual(w.calls, [["mount", "sdb1:57"]]);
});

test("the sign-in screen's server watches nothing", async t => {
  const w = await setup(t, { uid: 953, loginScreen: true, spawnMonitor: () => { throw new Error("must not start"); } });
  assert.deepEqual(w.service.list(), []);
});

test("every refusal has its own sentence, and none shows a code", () => {
  const t = (key, vars = {}) => key.replace(/\{(\w+)\}/gu, (_, name) => vars[name]);
  const codes = ["BUSY", "COPYING", "WORKING", "OTHER_ACCOUNT", "ENCRYPTED", "UNSUPPORTED", "NO_FILE_SYSTEM", "DAMAGED", "WRITE_FAILED", "GONE", "NOT_REMOVABLE", "NOT_HERE", "LOCKED", "NOT_ALLOWED", "NOT_ASKED", "FAILED"];
  const said = codes.map(code => mediaReason(t, { code })); assert.equal(new Set(said).size, codes.length);
  for (const [index, line] of said.entries()) assert.doesNotMatch(line, new RegExp(codes[index], "u"));
  assert.match(mediaReason(t, { code: "BUSY", programs: ["mpv", "code"] }), /mpv, code/u);
});
