// The session server must not collect system bus connections. One left open per call used up the account's allowance
// in 17 hours (test laptop, 2026-12-17); the bus then cut off the compositor. Runs against a private dbus-daemon; the calls
// that fail, hang or lose the bus are covered too. Skipped without dbus-daemon, except the source check.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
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
    await run({ connections, login: () => login, root1: () => root1, kill: () => stop(), restart: async () => { await rm(socket, { force: true }); stop = await startBus(socket); await serve(); } });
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

test("a call without an answer ends at its time limit and keeps the connection", { skip, timeout: 30_000 }, async () => {
  const { systemInterface } = await import("../src/server/helpers/system-bus.js");
  await withSystemBus(async ({ connections, login }) => {
    const manager = await systemInterface("org.freedesktop.login1", "/org/freedesktop/login1", "org.freedesktop.login1.Manager", { timeoutMs: 150 });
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

test("only services that watch signals for their whole life open a connection of their own", async () => {
  const OWN = {
    "helpers/system-bus.js": "the shared connection",
    "services/NetworkService.js": "opened once in initialize(): exports the iwd agent and watches signals",
    "services/BluetoothService.js": "opened once in initialize(): exports the BlueZ agent and watches signals",
    "services/SessionEndService.js": "watches PrepareForShutdown; closed when that fails",
    "ai/notify/SessionPresenceSource.js": "watches the lock screen and logind; closed in stop()",
  };
  const found = {};
  for (const entry of await readdir(serverRoot, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.m?js$/u.test(entry.name) || entry.name.endsWith(".transpiled.mjs")) continue;
    const file = path.join(entry.parentPath, entry.name);
    const code = (await readFile(file, "utf8")).replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gmu, "");
    const opens = code.match(/\bdbus\.systemBus\b|\{[^}]*\bsystemBus\b[^}]*\}\s*=\s*(?:await\s+)?(?:dbus|import)|org\.freedesktop\.DBus\.Hello/gu);
    if (opens) found[path.relative(serverRoot, file)] = opens.length;
  }
  assert.deepEqual(found, Object.fromEntries(Object.keys(OWN).map((file) => [file, 1])),
    "use systemInterface() from helpers/system-bus.js; a service that must watch signals is added to OWN with its reason");
});
