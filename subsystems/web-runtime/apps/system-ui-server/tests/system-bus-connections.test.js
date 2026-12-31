// The session server must not collect system bus connections. One left open per call used up the account's allowance
// in 17 hours (test laptop, 2026-12-17); the bus then cut off the compositor. Runs against a private dbus-daemon; the calls
// that fail, hang or lose the bus are covered too. Skipped without dbus-daemon, except the source check.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import dbus, { useDbusLibrary } from "../src/server/helpers/dbus.js";

const DAEMON = "/usr/bin/dbus-daemon";
const skip = (await access(DAEMON).then(() => true, () => false)) ? false : "dbus-daemon not installed";
const serverRoot = path.resolve(import.meta.dirname, "../src/server");
const quietLog = { info() {}, warn() {}, error() {}, debug() {} };
const appServer = () => ({ log: quietLog, getContextManager: () => ({ get: () => null }) });
const wait = async (done, what) => { const end = Date.now() + 5000; while (!(await done())) { assert.ok(Date.now() < end, what); await new Promise((r) => setTimeout(r, 10)); } };

async function startBus(socket) {
  const daemon = spawn(DAEMON, ["--session", "--nofork", "--nopidfile", "--print-address=1", `--address=unix:path=${socket}`], { stdio: ["ignore", "pipe", "ignore"] });
  await new Promise((resolve, reject) => { daemon.once("error", reject); daemon.stdout.once("data", resolve); });
  return () => new Promise((resolve) => { daemon.once("exit", resolve); daemon.kill("SIGKILL"); });
}

class Login extends dbus.interface.Interface {
  constructor() { super("org.freedesktop.login1.Manager"); }
  CanPowerOff() { return "yes"; }
  CanReboot() { return "yes"; }
  CanSuspend() { if (this.hang) return new Promise(() => {}); if (this.broken) throw new dbus.DBusError("org.freedesktop.DBus.Error.Failed", "no"); return "yes"; }
}
const method = { inSignature: "", outSignature: "s" };
Login.configureMembers({ methods: { CanPowerOff: method, CanReboot: method, CanSuspend: method } });

class Root1 extends dbus.interface.Interface {
  constructor() { super("org.appmage.Root1"); }
  SystemUpdateFailed(payload) { return payload; }
}
Root1.configureMembers({ signals: { SystemUpdateFailed: { signature: "s" } } });

/** A private bus standing in for the system bus, a logind on it, and the number of connections the bus really has. */
async function withSystemBus(run, { withRoot1 = false } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "appmage-system-bus-"));
  const socket = path.join(dir, "bus");
  const before = Object.fromEntries(["DBUS_SYSTEM_BUS_ADDRESS", "NODE_ENV", "BUN_ENV", "APPMAGE_TEST"].map((k) => [k, process.env[k]]));
  for (const key of Object.keys(before)) delete process.env[key]; // the service answers "yes" by itself in a test environment
  process.env.DBUS_SYSTEM_BUS_ADDRESS = `unix:path=${socket}`;
  let stop = await startBus(socket);
  let watcher; let login; let root1;
  const serve = async () => {
    watcher = dbus.sessionBus({ busAddress: `unix:path=${socket}` });
    watcher.on("error", () => {});
    login = new Login();
    watcher.export("/org/freedesktop/login1", login);
    await watcher.requestName("org.freedesktop.login1", 0);
    if (!withRoot1) return;
    root1 = new Root1();
    watcher.export("/org/appmage/Root1", root1);
    await watcher.requestName("org.appmage.Root1", 0);
  };
  await serve();
  const connections = async () => (await watcher.call(new dbus.Message({ destination: "org.freedesktop.DBus", path: "/org/freedesktop/DBus",
    interface: "org.freedesktop.DBus", member: "ListNames" }))).body[0].filter((name) => name.startsWith(":")).length - 1;
  try {
    await run({ connections, login: () => login, root1: () => root1, restartServices: async () => { watcher.disconnect(); await serve(); }, kill: () => stop(), restart: async () => { await rm(socket, { force: true }); stop = await startBus(socket); await serve(); } });
  } finally {
    useDbusLibrary({}); // another library: the helper lets go of its connection at the next call
    useDbusLibrary(null);
    watcher.disconnect();
    await stop().catch(() => {});
    for (const [key, value] of Object.entries(before)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await rm(dir, { recursive: true, force: true });
  }
}

test("many calls, also failing ones, leave one connection open", { skip, timeout: 30_000 }, async () => {
  const { default: OSPrivilegedActionService } = await import("../src/server/services/OSPrivilegedActionService.js");
  const { default: SystemBusSettingsService } = await import("../src/server/services/SystemBusSettingsService.js");
  const { default: OSUpdateService } = await import("../src/server/services/OSUpdateService.js");
  const { createDefaultRoot1Client } = await import("../src/server/ai/LocalModelDownloadService.js");
  await withSystemBus(async ({ connections, login }) => {
    const power = new OSPrivilegedActionService(appServer());
    for (let i = 0; i < 25; i++) assert.equal((await power.capabilities()).canPowerOff, true);
    login().broken = true;
    for (let i = 0; i < 25; i++) await assert.rejects(power.capabilities());
    // Nobody owns these names here, so every call fails.
    const settings = new SystemBusSettingsService(appServer());
    for (let i = 0; i < 10; i++) {
      await assert.rejects(settings.getTimeSettings());
      await assert.rejects(OSUpdateService.prototype._root1.call({}));
      await assert.rejects(async () => (await createDefaultRoot1Client()).get("job"));
    }
    assert.ok(await connections() <= 1, `${await connections()} connections are open after 80 calls`);
  });
});

test("a lost bus fails the waiting call, and the next one connects again", { skip, timeout: 30_000 }, async () => {
  const { systemInterface } = await import("../src/server/helpers/system-bus.js");
  const manager = () => systemInterface("org.freedesktop.login1", "/org/freedesktop/login1", "org.freedesktop.login1.Manager", { timeoutMs: 4000 });
  await withSystemBus(async ({ connections, login, kill, restart }) => {
    const first = await manager();
    assert.equal(await first.CanReboot(), "yes");
    login().hang = true;
    const started = Date.now();
    const waiting = assert.rejects(first.CanSuspend(), (error) => error.type === "org.freedesktop.DBus.Error.Disconnected");
    await first.CanPowerOff(); // the waiting call has reached the bus
    await kill();
    await waiting;
    assert.ok(Date.now() - started < 3500, "told by the lost connection, not by the time limit");
    await assert.rejects(manager(), "no bus: an error, not an endless wait");
    await restart();
    assert.equal(await (await manager()).CanReboot(), "yes");
    assert.equal(await connections(), 1);
  });
});

test("a Root1 signal is watched over the shared connection, also after the bus was lost", { skip, timeout: 30_000 }, async () => {
  const { systemInterface, watchRoot1Signal } = await import("../src/server/helpers/system-bus.js");
  await withSystemBus(async ({ connections, root1, kill, restart }) => {
    const got = []; let watching = 0;
    const stop = watchRoot1Signal("SystemUpdateFailed", (payload) => got.push(payload), { retryMs: 20, maxRetryMs: 100, onWatching: () => { watching += 1; } });
    try {
      await wait(() => watching === 1, "not watching");
      // An answered call on the same connection: the bus has the match rule by now.
      const manager = () => systemInterface("org.freedesktop.login1", "/org/freedesktop/login1", "org.freedesktop.login1.Manager");
      for (let i = 0; i < 20; i++) await (await manager()).CanReboot();
      root1().SystemUpdateFailed("one");
      await wait(() => got.length === 1, "the signal did not arrive");
      assert.equal(await connections(), 1, "calls and the watch share one connection");
      await kill();
      await restart();
      await wait(() => watching === 2, "not watching again after the bus came back");
      await (await manager()).CanReboot();
      root1().SystemUpdateFailed("two");
      await wait(() => got.length === 2, "no signal after the bus came back");
      assert.deepEqual(got, ["one", "two"], "each signal once");
      assert.equal(await connections(), 1);
    } finally { stop(); }
    await (await systemInterface("org.freedesktop.login1", "/org/freedesktop/login1", "org.freedesktop.login1.Manager")).CanReboot();
    root1().SystemUpdateFailed("three");
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(got.length, 2, "nothing after it was stopped");
  }, { withRoot1: true });
});

test("a Root1 that restarts is still heard, without another question to it", { skip, timeout: 30_000 }, async () => {
  const { systemInterface, watchRoot1Signal } = await import("../src/server/helpers/system-bus.js");
  await withSystemBus(async ({ root1, restartServices }) => {
    const got = []; let watching = 0;
    const stop = watchRoot1Signal("SystemUpdateFailed", (payload) => got.push(payload), { retryMs: 20, onWatching: () => { watching += 1; } });
    const settle = async () => { for (let i = 0; i < 20; i++) await (await systemInterface("org.freedesktop.login1", "/org/freedesktop/login1", "org.freedesktop.login1.Manager")).CanReboot(); };
    try {
      await wait(() => watching === 1, "not watching");
      await settle();
      await restartServices();
      await settle();
      root1().SystemUpdateFailed("after the restart");
      await wait(() => got.length === 1, "the restarted service is not heard");
      assert.deepEqual(got, ["after the restart"]);
    } finally { stop(); }
  }, { withRoot1: true });
});

test("a call without an answer ends at its time limit and keeps the connection", { skip, timeout: 30_000 }, async () => {
  const { systemInterface } = await import("../src/server/helpers/system-bus.js");
  await withSystemBus(async ({ connections, login }) => {
    const manager = await systemInterface("org.freedesktop.login1", "/org/freedesktop/login1", "org.freedesktop.login1.Manager", { timeoutMs: 2000 });
    login().hang = true;
    await assert.rejects(manager.CanSuspend(), (error) => error.type === "org.freedesktop.DBus.Error.NoReply");
    assert.equal(await manager.CanPowerOff(), "yes");
    assert.equal(await connections(), 1);
  });
});

test("the idle connection does not keep a process running", { skip, timeout: 30_000 }, async () => {
  await withSystemBus(async () => {
    const code = `const { systemInterface } = await import(${JSON.stringify(path.join(serverRoot, "helpers/system-bus.js"))});
      const manager = await systemInterface("org.freedesktop.login1", "/org/freedesktop/login1", "org.freedesktop.login1.Manager");
      process.stdout.write(await manager.CanReboot());`;
    const child = spawn(process.execPath, process.versions.bun ? ["-e", code] : ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    const timer = setTimeout(() => child.kill("SIGKILL"), 8000);
    const [status, signal] = await new Promise((resolve) => child.once("exit", (...result) => resolve(result)));
    clearTimeout(timer);
    assert.deepEqual([status, signal, out], [0, null, "yes"]);
  });
});

test("closeBus also closes a connection that is still being opened", { skip, timeout: 30_000 }, async () => {
  const { closeBus } = await import("../src/server/helpers/system-bus.js");
  await withSystemBus(async ({ connections }) => {
    for (let i = 0; i < 5; i++) { const bus = dbus.systemBus(); bus.on("error", () => {}); closeBus(bus); }
    await new Promise((r) => setTimeout(r, 150));
    await wait(async () => (await connections()) === 0, "connections stayed open");
  });
});

test("a held bus is set up again after the bus was lost, without an uncaught error, until it is closed", { skip, timeout: 30_000 }, async () => {
  const { holdBus, systemBus } = await import("../src/server/helpers/system-bus.js");
  await withSystemBus(async ({ connections, kill, restart }) => {
    const seen = [];
    const held = holdBus(systemBus, async (bus) => { await bus.getProxyObject("org.freedesktop.login1", "/org/freedesktop/login1"); seen.push("ready"); },
      { name: "test", retryMs: 20, maxRetryMs: 40, onLost: () => seen.push("lost") });
    assert.equal(await held.ready, true);
    assert.equal(await connections(), 1);
    await kill();
    await wait(() => seen.includes("lost"), "the loss was not noticed");
    await restart();
    await wait(() => seen.at(-1) === "ready" && seen.length > 1, "it did not connect again");
    assert.equal(await connections(), 1, "the lost connections are closed");
    held.close();
    await wait(async () => (await connections()) === 0, "close() left the connection open");
    const before = seen.length;
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(seen.length, before, "closed for good");
  });
});

test("an absent bus is no uncaught error, also when it is opened from a timer, and it is tried again", { skip, timeout: 30_000 }, async () => {
  const code = `const { holdBus, openBus, systemBus, systemInterface, watchSystemSignal } = await import(${JSON.stringify(path.join(serverRoot, "helpers/system-bus.js"))});
    let tries = 0, lost = 0;
    const later = (run) => new Promise((resolve) => setTimeout(() => resolve(run()), 1));
    await later(() => openBus(systemBus, () => { lost += 1; }));
    await later(() => systemInterface("a.b", "/a", "a.b").catch(() => {}));
    const held = await later(() => holdBus(() => { tries += 1; return systemBus(); }, (bus) => bus.getProxyObject("a.b", "/a"), { retryMs: 5, maxRetryMs: 5 }));
    const stop = await later(() => watchSystemSignal("a.b", "/a", "a.b", "S", () => {}, { retryMs: 5, maxRetryMs: 5 }));
    const end = Date.now() + 20000;
    while (tries < 5 && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 5));
    held.close(); stop();
    process.stdout.write(tries >= 5 && lost === 1 ? "fine" : tries + " tries, " + lost + " lost");
    process.exit(0);`;
  const env = { ...process.env, DBUS_SYSTEM_BUS_ADDRESS: `unix:path=${path.join(os.tmpdir(), "no-bus-here", "bus")}` };
  const child = spawn(process.execPath, process.versions.bun ? ["-e", code] : ["--input-type=module", "-e", code], { env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "", errors = "";
  child.stdout.on("data", (chunk) => { out += chunk; });
  child.stderr.on("data", (chunk) => { errors += chunk; });
  const status = await new Promise((resolve) => child.once("close", resolve));
  assert.equal(status, 0, errors.slice(-600));
  assert.match(out, /fine$/u);
});

test("a bus lost while it is being set up ends the wait, and an absent bus is tried again", { skip, timeout: 30_000 }, async () => {
  const { holdBus, systemBus } = await import("../src/server/helpers/system-bus.js");
  await withSystemBus(async ({ kill, restart }) => {
    let reached;
    const inSetup = new Promise((resolve) => { reached = resolve; });
    let attempts = 0;
    const held = holdBus(systemBus, async (bus) => {
      await bus.getProxyObject("org.freedesktop.login1", "/org/freedesktop/login1");
      attempts += 1;
      if (attempts === 1) { reached(); await new Promise(() => {}); }
    }, { name: "test", retryMs: 20, maxRetryMs: 40 });
    await inSetup;
    await kill();
    assert.equal(await held.ready, false);
    await restart();
    await wait(() => attempts === 2, "it did not try again");
    held.close();
  });
});

test("network, Bluetooth, media and presence work again after their bus was lost", async () => {
  const { EventEmitter } = await import("node:events");
  const buses = [];
  const calls = [];
  const variant = (signature, value) => new dbus.Variant(signature, value);
  const agent = (name) => ({ RegisterAgent: async () => { calls.push(name); }, RequestDefaultAgent: async () => {}, UnregisterAgent: async () => {} });
  const managed = { "/net/connman/iwd/0/4": { "net.connman.iwd.Station": {}, "net.connman.iwd.Device": {} }, "/org/bluez/hci0": { "org.bluez.Adapter1": {} } };
  const open = () => {
    const bus = Object.assign(new EventEmitter(), {
      export() {}, disconnect() {},
      getProxyObject: async () => ({ getInterface: (name) => {
        if (/AgentManager/u.test(name)) return agent(name);
        if (name.endsWith("ObjectManager")) return { GetManagedObjects: async () => managed };
        return { on() {}, off() {}, Get: async () => variant("s", "disconnected"), GetAll: async () => ({}) };
      } }),
      call: async (msg) => {
        if (msg.member === "ListNames") return { body: [[]] };
        if (msg.member === "GetUser" || msg.member === "LoadUnit") { calls.push(msg.member); return { body: ["/x"] }; }
        if (msg.member === "Get") return { body: [msg.body[1] === "Display" ? variant("(so)", ["2", "/session"]) : variant("s", "inactive")] };
        return { body: [{}] };
      },
    });
    buses.push(bus);
    return bus;
  };
  const dir = await mkdtemp(path.join(os.tmpdir(), "bluetooth-class-"));
  await mkdir(path.join(dir, "hci0"));
  useDbusLibrary({ systemBus: open, sessionBus: open });
  const server = () => ({ ...appServer(), io: { emit() {} } });
  const [{ default: NetworkService }, { default: BluetoothService }, { default: MediaPlaybackService }, { SessionPresenceSource }] = await Promise.all([
    import("../src/server/services/NetworkService.js"), import("../src/server/services/BluetoothService.js"),
    import("../src/server/services/MediaPlaybackService.js"), import("../src/server/ai/notify/SessionPresenceSource.js")]);
  const network = new NetworkService(server(), { retryMs: 10 });
  const bluetooth = new BluetoothService(server(), { retryMs: 10 });
  bluetooth.sysClassBluetooth = dir;
  bluetooth.getBluetoothStatus = async () => ({ available: true, enabled: true, connectedDevices: [] });
  const media = new MediaPlaybackService(server(), { retryMs: 10 });
  const presence = new SessionPresenceSource({ presence: { setLocked() {}, state: () => "active" }, userBusAddress: "unix:path=/x", uid: 1000, retryMs: 10 });
  const expected = ["GetUser", "LoadUnit", "net.connman.iwd.AgentManager", "org.bluez.AgentManager1"];
  try {
    await Promise.all([network.initialize(), bluetooth.initialize(), media.connect(), presence.start()]);
    assert.equal(buses.length, 5);
    assert.deepEqual([...calls].sort(), expected);
    calls.length = 0;
    for (const bus of [...buses]) assert.doesNotThrow(() => bus.emit("error", new Error("read ECONNRESET")), "a lost bus is no uncaught error");
    assert.equal(network.bus, null);
    await wait(() => buses.length === 10 && calls.length === 4 && media.bus && network.bus && bluetooth.bus, "not every service connected again");
    assert.deepEqual([...calls].sort(), expected, "the agents are registered and the state is read again");
    assert.equal(network.wifiStationPath, "/net/connman/iwd/0/4");
    assert.equal(bluetooth.adapterPath, "/org/bluez/hci0");
  } finally {
    presence.stop();
    await Promise.all([network.destroy(), bluetooth.destroy(), media.destroy()]);
    useDbusLibrary(null);
    await rm(dir, { recursive: true, force: true });
  }
});

test("every bus connection is opened with an error listener, through helpers/system-bus.js", async () => {
  // SessionPresenceSource hands the library it was given to holdBus(), which opens it.
  const OPENS = { "helpers/system-bus.js": 4, "ai/notify/SessionPresenceSource.js": 2 };
  const found = {};
  for (const entry of await readdir(serverRoot, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.m?js$/u.test(entry.name) || entry.name.endsWith(".transpiled.mjs")) continue;
    const file = path.join(entry.parentPath, entry.name);
    const code = (await readFile(file, "utf8")).replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gmu, "");
    const opens = code.match(/\bdbus\s*(?:\?\.|\.)\s*(?:system|session)Bus\b|\bdbus\s*\[|\{[^}]*\b(?:system|session)Bus\b[^}]*\}\s*=\s*(?:await\s+)?(?:dbus|import)|org\.freedesktop\.DBus\.Hello/gu);
    if (opens) found[path.relative(serverRoot, file)] = opens.length;
  }
  assert.deepEqual(found, OPENS, "use systemInterface() or watchSystemSignal(), or holdBus() for a connection of its own (helpers/system-bus.js)");
});
