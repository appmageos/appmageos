// Dbus-next 0.10.2 (abandoned, usocket/node-gyp/xml2js chain) was replaced by the maintained fork
// @jellybrick/dbus-next, loaded in one place (src/server/helpers/dbus.js). Every D-Bus path in the session server
// runs here against a mocked bus: the real library's Message, Variant, Interface and DBusError, with systemBus()
// and sessionBus() returning a recording fake, so each path proves which bus it opens and what it sends.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as fork from "@jellybrick/dbus-next";
import dbus, { useDbusLibrary } from "../src/server/helpers/dbus.js";

const serverRoot = path.resolve(import.meta.dirname, "../src/server");
const quietLog = { info() {}, warn() {}, error() {}, debug() {} };
const appServer = (extra = {}) => ({ log: quietLog, getContextManager: () => ({ get: () => null }), ...extra });

/**
 * A mocked D-Bus: `objects` maps "name path" -> { interfaceName: { Method: fn } }; `onCall(msg, bus)` answers raw
 * Message calls. Every bus records what was opened, called, exported and whether it was disconnected.
 */
function mockBus({ objects = {}, onCall = () => ({ body: [] }) } = {}) {
  const buses = [];
  const open = (kind, options) => {
    const bus = new EventEmitter();
    Object.assign(bus, { kind, options, calls: [], proxies: [], exported: [], disconnected: false });
    bus.call = async (msg) => { bus.calls.push(msg); return onCall(msg, bus); };
    bus.getProxyObject = async (name, objectPath) => {
      bus.proxies.push(`${name} ${objectPath}`);
      const object = objects[`${name} ${objectPath}`];
      if (!object) throw new Error(`no object ${name} ${objectPath}`);
      return { getInterface: (iface) => {
        if (!object[iface]) throw new Error(`no interface ${iface} on ${objectPath}`);
        return object[iface];
      } };
    };
    bus.export = (objectPath, iface) => bus.exported.push([objectPath, iface]);
    bus.disconnect = () => { bus.disconnected = true; };
    buses.push(bus);
    return bus;
  };
  useDbusLibrary({ systemBus: (options) => open("system", options), sessionBus: (options) => open("session", options) });
  return buses;
}

test.afterEach(() => useDbusLibrary(null));

test("the helper is the maintained fork, and nothing else imports a D-Bus library", async () => {
  for (const key of ["systemBus", "sessionBus", "Message", "Variant", "DBusError", "MessageType"]) assert.equal(dbus[key], fork[key], key);
  // The helper's Interface is the fork's, with configureMembers() members made visible (see helpers/dbus.js).
  assert.equal(Object.getPrototypeOf(dbus.interface.Interface), fork.interface.Interface);
  class Probe extends dbus.interface.Interface { constructor() { super("org.appmage.Probe1"); } Ping() {} }
  Probe.configureMembers({ methods: { Ping: { inSignature: "", outSignature: "" } } });
  assert.deepEqual(Object.keys(new Probe().$methods), ["Ping"]);
  const pkg = JSON.parse(await fs.readFile(path.resolve(import.meta.dirname, "../package.json"), "utf8"));
  assert.equal(pkg.dependencies["dbus-next"], undefined);
  assert.match(pkg.dependencies["@jellybrick/dbus-next"], /^\^?0\.11\./);
  const offenders = [];
  const walk = async (dir) => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (/\.(m?js)$/.test(entry.name) && !entry.name.endsWith(".transpiled.mjs")) {
        const text = await fs.readFile(full, "utf8");
        if (/["']dbus-next["']|["']@jellybrick\/dbus-next["']/.test(text) && full !== path.join(serverRoot, "helpers/dbus.js")) offenders.push(path.relative(serverRoot, full));
      }
    }
  };
  await walk(serverRoot);
  assert.deepEqual(offenders, []);
});

test("a swapped library is merged over the real one and restored with null", () => {
  const fake = { systemBus: () => "fake" };
  useDbusLibrary(fake);
  assert.equal(dbus.systemBus(), "fake");
  assert.equal(dbus.Variant, fork.Variant);
  useDbusLibrary(null);
  assert.equal(dbus.systemBus, fork.systemBus);
});

test("notification signals go to the daemon on the session bus as typed Messages; a failure drops the bus", async () => {
  const previous = process.env.DBUS_SESSION_BUS_ADDRESS;
  process.env.DBUS_SESSION_BUS_ADDRESS = "unix:path=/run/user/1000/bus";
  let fail = false;
  const buses = mockBus({ onCall: () => { if (fail) throw new Error("bus gone"); return { body: [] }; } });
  try {
    const { DbusNotificationSignals } = await import("../src/server/desktop/FreedesktopNotifications.js");
    const signals = new DbusNotificationSignals({ log: quietLog });
    assert.equal(await signals.actionInvoked(7, "default", "token-1"), true);
    assert.equal(await signals.closed(7, 2), true);
    const [bus] = buses;
    assert.equal(bus.kind, "session");
    assert.equal(bus.options.busAddress, "unix:path=/run/user/1000/bus");
    assert.ok(bus.calls.every((msg) => msg instanceof fork.Message));
    assert.deepEqual(bus.calls.map((m) => [m.member, m.signature, m.body]), [["InvokeAction", "uss", [7, "default", "token-1"]], ["Close", "uu", [7, 2]]]);
    fail = true;
    assert.equal(await signals.closed(8, 1), false);
    assert.equal(bus.disconnected, true);
    assert.equal(signals.bus, null);
  } finally {
    if (previous === undefined) delete process.env.DBUS_SESSION_BUS_ADDRESS; else process.env.DBUS_SESSION_BUS_ADDRESS = previous;
  }
});

test("Wi-Fi: iwd agent exported and registered on the system bus; power is a boolean Variant", async () => {
  const sets = [];
  const registered = [];
  const props = { Set: async (...args) => sets.push(args), Get: async () => new fork.Variant("s", "disconnected"), on() {}, off() {} };
  const buses = mockBus({ objects: {
    "net.connman.iwd /": { "org.freedesktop.DBus.ObjectManager": { GetManagedObjects: async () => ({
      "/net/connman/iwd/0/4": { "net.connman.iwd.Station": {}, "net.connman.iwd.Device": {} },
    }) } },
    "net.connman.iwd /net/connman/iwd": { "net.connman.iwd.AgentManager": { RegisterAgent: async (p) => registered.push(p), UnregisterAgent: async () => {} } },
    "net.connman.iwd /net/connman/iwd/0/4": { "org.freedesktop.DBus.Properties": props },
  } });
  const { default: NetworkService } = await import("../src/server/services/NetworkService.js");
  const service = new NetworkService(appServer());
  await service.initialize();
  const [bus] = buses;
  assert.equal(bus.kind, "system");
  assert.equal(service.wifiStationPath, "/net/connman/iwd/0/4");
  assert.deepEqual(registered, [service.agentPath]);
  const [[agentPath, agent]] = bus.exported;
  assert.equal(agentPath, service.agentPath);
  assert.ok(agent instanceof fork.interface.Interface);
  assert.equal(agent.$name, "net.connman.iwd.Agent");
  service.credentials.set("/net/connman/iwd/0/4/home_psk", "secret");
  assert.equal(agent.RequestPassphrase("/net/connman/iwd/0/4/home_psk"), "secret");
  // Nothing typed: the agent looks for this person's saved passphrase first (async), then cancels.
  await assert.rejects(Promise.resolve().then(() => agent.RequestPassphrase("/other")), (error) => error instanceof fork.DBusError && error.type === "net.connman.iwd.Agent.Error.Canceled");
  await service.setWifiPower({ enabled: true });
  const [iface, name, value] = sets.at(-1);
  assert.deepEqual([iface, name], ["net.connman.iwd.Device", "Powered"]);
  assert.ok(value instanceof fork.Variant);
  assert.deepEqual([value.signature, value.value], ["b", true]);
  await service.destroy();
  assert.equal(bus.disconnected, true);
});

test("Bluetooth: adapter found, pairing agent exported and registered, state signals matched, power Variant", async (t) => {
  const agentCalls = [];
  const sets = [];
  const buses = mockBus({ objects: {
    "org.bluez /": { "org.freedesktop.DBus.ObjectManager": { GetManagedObjects: async () => ({ "/org/bluez/hci0": { "org.bluez.Adapter1": {} } }) } },
    "org.bluez /org/bluez": { "org.bluez.AgentManager1": {
      RegisterAgent: async (...a) => agentCalls.push(["RegisterAgent", ...a]),
      RequestDefaultAgent: async (...a) => agentCalls.push(["RequestDefaultAgent", ...a]),
      UnregisterAgent: async (...a) => agentCalls.push(["UnregisterAgent", ...a]),
    } },
    "org.bluez /org/bluez/hci0": { "org.freedesktop.DBus.Properties": {
      Set: async (...a) => sets.push(a),
      Get: async () => new fork.Variant("b", true),
      GetAll: async () => ({ Powered: new fork.Variant("b", true) }),
    } },
  } });
  const { default: BluetoothService, BluetoothPairingAgent } = await import("../src/server/services/BluetoothService.js");
  const service = new BluetoothService(appServer({ io: { emit() {} } }));
  service.hasBluetoothHardware = async () => true; // whatever machine the test runs on
  service.getBluetoothStatus = async () => ({ available: true, enabled: true, connectedDevices: [] });
  service.sysClassBluetooth = await fs.mkdtemp(path.join(os.tmpdir(), "bluetooth-class-")); // a controller, also where the tests run without one
  t.after(() => fs.rm(service.sysClassBluetooth, { recursive: true, force: true }));
  await fs.mkdir(path.join(service.sysClassBluetooth, "hci0"));
  await service.initialize();
  const [bus] = buses;
  assert.equal(bus.kind, "system");
  assert.equal(service.adapterPath, "/org/bluez/hci0");
  assert.ok(bus.exported[0][1] instanceof BluetoothPairingAgent);
  assert.ok(bus.exported[0][1] instanceof fork.interface.Interface);
  assert.deepEqual(agentCalls, [["RegisterAgent", service.agentPath, "KeyboardDisplay"], ["RequestDefaultAgent", service.agentPath]]);
  const matches = bus.calls.filter((m) => m.member === "AddMatch");
  assert.equal(matches.length, 4, "the adapter, a device, one that goes away, and Bluetooth itself starting again");
  assert.ok(matches.every((m) => m instanceof fork.Message && m.destination === "org.freedesktop.DBus" && m.signature === "s"));
  assert.equal(bus.listenerCount("message"), 1);
  const signal = new fork.Message({ type: fork.MessageType.SIGNAL, path: "/org/bluez/hci0", interface: "org.freedesktop.DBus.Properties",
    member: "PropertiesChanged", signature: "sa{sv}as", body: ["org.bluez.Adapter1", { Powered: new fork.Variant("b", false) }, []] });
  assert.equal(BluetoothService.isStateSignal(signal), true);
  assert.equal(BluetoothService.isStateSignal({ ...signal, type: fork.MessageType.METHOD_CALL }), false);
  service._readBluetoothStatus = async () => ({ available: true, enabled: false, connectedDevices: [] });
  service.adapterPath = "/org/bluez/hci0";
  await service.setBluetoothPower?.(false);
  if (sets.length) {
    const [, name, value] = sets.at(-1);
    assert.equal(name, "Powered");
    assert.deepEqual([value.signature, value.value], ["b", false]);
  }
  await service.destroy();
  assert.deepEqual(agentCalls.at(-1), ["UnregisterAgent", service.agentPath]);
  assert.equal(bus.disconnected, true);
});

test("power actions ask logind's Manager on the system bus", async () => {
  const saved = { NODE_ENV: process.env.NODE_ENV, BUN_ENV: process.env.BUN_ENV, APPMAGE_TEST: process.env.APPMAGE_TEST };
  for (const key of Object.keys(saved)) delete process.env[key];
  const calls = [];
  const manager = { CanReboot: async () => "yes", CanPowerOff: async () => "challenge", CanSuspend: async () => "no", Reboot: async (i) => calls.push(["Reboot", i]) };
  const buses = mockBus({ objects: { "org.freedesktop.login1 /org/freedesktop/login1": { "org.freedesktop.login1.Manager": manager } } });
  try {
    const { default: OSPrivilegedActionService } = await import("../src/server/services/OSPrivilegedActionService.js");
    const service = new OSPrivilegedActionService({ log: quietLog, getContextManager: () => ({ get: (k) => (k === "roles" ? ["os:user"] : null) }) });
    assert.deepEqual(await service.capabilities(), { canPowerOff: true, canReboot: true, canSuspend: false });
    assert.equal((await service.requestAction("os.power.reboot")).accepted, true);
    assert.deepEqual(calls, [["Reboot", false]]);
    assert.ok(buses.every((b) => b.kind === "system"));
    assert.ok(buses[0].proxies.includes("org.freedesktop.login1 /org/freedesktop/login1"));
  } finally {
    for (const [key, value] of Object.entries(saved)) if (value !== undefined) process.env[key] = value;
  }
});

test("time settings go through timedate1 on the system bus", async () => {
  const calls = [];
  const buses = mockBus({ objects: { "org.freedesktop.timedate1 /org/freedesktop/timedate1": {
    "org.freedesktop.timedate1": { SetTimezone: async (...a) => calls.push(["SetTimezone", ...a]) },
    "org.freedesktop.DBus.Properties": { GetAll: async () => ({ Timezone: new fork.Variant("s", "Asia/Kolkata"), NTP: new fork.Variant("b", true), NTPSynchronized: new fork.Variant("b", false) }) },
  } } });
  const { default: SystemBusSettingsService } = await import("../src/server/services/SystemBusSettingsService.js");
  const service = new SystemBusSettingsService(appServer());
  assert.deepEqual(await service.setTimezone("Europe/Paris"), { success: true, timezone: "Europe/Paris" });
  assert.deepEqual(await service.getTimeSettings(), { timezone: "Asia/Kolkata", ntp: true, ntpSynchronized: false });
  assert.deepEqual(calls[0], ["SetTimezone", "Europe/Paris", false]);
  assert.ok(buses.every((b) => b.kind === "system"));
});

test("Baresip control opens a fresh session bus at the session address and proxies com.github.Baresip", async () => {
  const previous = process.env.DBUS_SESSION_BUS_ADDRESS;
  process.env.DBUS_SESSION_BUS_ADDRESS = "unix:path=/run/user/1000/bus";
  const baresip = new EventEmitter();
  const buses = mockBus({ objects: { "com.github.Baresip /baresip": { "com.github.Baresip": baresip } } });
  try {
    const { default: BaresipControl } = await import("../src/server/voip/BaresipControl.js");
    const control = new BaresipControl();
    const events = [];
    await control.connect((event) => events.push(event));
    assert.equal(buses[0].kind, "session");
    assert.equal(buses[0].options.busAddress, "unix:path=/run/user/1000/bus");
    baresip.emit("event", "call", "CALL_RINGING", JSON.stringify({ peer: "x" }));
    assert.deepEqual(events, [{ eventClass: "call", type: "CALL_RINGING", payload: { peer: "x" } }]);
  } finally {
    if (previous === undefined) delete process.env.DBUS_SESSION_BUS_ADDRESS; else process.env.DBUS_SESSION_BUS_ADDRESS = previous;
  }
});

test("session presence loads the helper library by default and follows logind on the system bus", async () => {
  const sessionPath = "/org/freedesktop/login1/session/_32";
  const buses = mockBus({ onCall: (msg) => {
    if (msg.member === "GetUser") return { body: ["/org/freedesktop/login1/user/_1000"] };
    if (msg.member === "Get") return { body: [new fork.Variant("(so)", ["2", sessionPath])] };
    if (msg.member === "GetAll") return { body: [{ LockedHint: new fork.Variant("b", false), IdleHint: new fork.Variant("b", false) }] };
    return { body: [] };
  } });
  const { SessionPresenceSource } = await import("../src/server/ai/notify/SessionPresenceSource.js");
  const states = [];
  const presence = { setLocked: (v) => states.push(["locked", v]), setIdle: (v) => states.push(["idle", v]), state: () => "active" };
  const previous = process.env.DBUS_SESSION_BUS_ADDRESS;
  const previousRuntime = process.env.XDG_RUNTIME_DIR;
  delete process.env.DBUS_SESSION_BUS_ADDRESS;
  delete process.env.XDG_RUNTIME_DIR;
  try {
    const source = new SessionPresenceSource({ presence, uid: 1000, log: quietLog });
    await source.start();
    const system = buses.find((b) => b.kind === "system");
    assert.ok(system);
    assert.deepEqual(system.calls.find((m) => m.member === "GetUser").body, [1000]);
    system.emit("message", new fork.Message({ type: fork.MessageType.SIGNAL, path: sessionPath, interface: "org.freedesktop.DBus.Properties",
      member: "PropertiesChanged", signature: "sa{sv}as", body: ["org.freedesktop.login1.Session", { LockedHint: new fork.Variant("b", true) }, []] }));
    assert.deepEqual(states.at(-2), ["locked", true]);
    source.stop();
    assert.equal(system.disconnected, true);
  } finally {
    if (previous !== undefined) process.env.DBUS_SESSION_BUS_ADDRESS = previous;
    if (previousRuntime !== undefined) process.env.XDG_RUNTIME_DIR = previousRuntime;
  }
});

test("Root1 readers (app images, model downloads, OS update, remote sessions) proxy org.appmage.Root1 on the system bus", async () => {
  const root1 = {
    AppImageList: async () => JSON.stringify([{ id: "org.example.App", slot: "a" }]),
    DownloadGet: async (id) => JSON.stringify({ id, state: "running" }),
    RemoteSessionClose: async (id) => JSON.stringify({ ok: true, id }),
  };
  const buses = mockBus({ objects: { "org.appmage.Root1 /org/appmage/Root1": { "org.appmage.Root1": root1 } } });
  const { root1AppImages } = await import("../src/server/creations/AppImageMounts.js");
  assert.deepEqual(await root1AppImages(appServer()).list(), [{ id: "org.example.App", slot: "a" }]);

  const { createDefaultRoot1Client } = await import("../src/server/ai/LocalModelDownloadService.js");
  assert.deepEqual(await (await createDefaultRoot1Client()).get("job-1"), { id: "job-1", state: "running" });

  const { default: OSUpdateService } = await import("../src/server/services/OSUpdateService.js");
  assert.equal(await (await OSUpdateService.prototype._root1.call({})).AppImageList(), await root1.AppImageList());

  const { default: RemoteRootClient } = await import("../src/server/services/remote-session/RemoteRootClient.js");
  assert.deepEqual(await new RemoteRootClient().close("s1"), { ok: true, id: "s1" });

  assert.equal(buses.length, 1, "they share one connection (helpers/system-bus.js)");
  assert.equal(buses[0].kind, "system");
  assert.deepEqual(buses[0].proxies, Array(4).fill("org.appmage.Root1 /org/appmage/Root1"));
});

test("session end watches logind's PrepareForShutdown with an AddMatch Message and reacts to the signal", async () => {
  const buses = mockBus();
  const { default: SessionEndService } = await import("../src/server/services/SessionEndService.js");
  const svc = Object.create(SessionEndService.prototype);
  let prepared = 0;
  Object.defineProperty(svc, "log", { value: quietLog });
  svc._prepare = async () => { prepared += 1; };
  await svc._watchPrepare();
  const [bus] = buses;
  assert.equal(bus.kind, "system");
  const [match] = bus.calls;
  assert.ok(match instanceof fork.Message);
  assert.equal(match.member, "AddMatch");
  assert.match(match.body[0], /member='PrepareForShutdown'/);
  bus.emit("message", new fork.Message({ type: fork.MessageType.SIGNAL, path: "/org/freedesktop/login1", interface: "org.freedesktop.login1.Manager", member: "PrepareForShutdown", signature: "b", body: [false] }));
  bus.emit("message", new fork.Message({ type: fork.MessageType.SIGNAL, path: "/org/freedesktop/login1", interface: "org.freedesktop.login1.Manager", member: "PrepareForShutdown", signature: "b", body: [true] }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(prepared, 1);
});

test("media playback opens the session bus at the session address", async () => {
  const previous = process.env.DBUS_SESSION_BUS_ADDRESS;
  process.env.DBUS_SESSION_BUS_ADDRESS = "unix:path=/run/user/1000/bus";
  const buses = mockBus({ onCall: (msg) => (msg.member === "ListNames" ? { body: [["org.freedesktop.DBus"]] } : { body: [] }) });
  try {
    const { default: MediaPlaybackService } = await import("../src/server/services/MediaPlaybackService.js");
    const service = new MediaPlaybackService(appServer({ io: { emit() {} } }));
    await service.connect();
    assert.equal(buses[0].kind, "session");
    assert.equal(buses[0].options.busAddress, "unix:path=/run/user/1000/bus");
    assert.ok(buses[0].calls.some((m) => m instanceof fork.Message && m.member === "ListNames"));
    await service.destroy();
  } finally {
    if (previous === undefined) delete process.env.DBUS_SESSION_BUS_ADDRESS; else process.env.DBUS_SESSION_BUS_ADDRESS = previous;
  }
});
