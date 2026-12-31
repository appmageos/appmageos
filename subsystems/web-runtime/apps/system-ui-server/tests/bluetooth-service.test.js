// Bluetooth out of the box: devices must be listed usefully, pairing must
// have an agent and trust the device so it can reconnect, and turning
// Bluetooth on must clear an rfkill soft block (some laptop firmware boots with one).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import BluetoothService, { BluetoothPairingAgent } from "../src/server/services/BluetoothService.js";

const v = value => ({ value });
const device = props => ({ "org.bluez.Device1": Object.fromEntries(Object.entries(props).map(([k, x]) => [k, v(x)])) });

test("listDevices keeps named, paired and connected devices and drops nameless advertisers", () => {
  const list = BluetoothService.listDevices({
    "/org/bluez/hci0": { "org.bluez.Adapter1": {} },
    "/org/bluez/hci0/dev_A": device({ Address: "A", Name: "Headset", RSSI: -70 }),
    "/org/bluez/hci0/dev_B": device({ Address: "B", RSSI: -40 }),
    "/org/bluez/hci0/dev_C": device({ Address: "C", Alias: "C-alias", Paired: true }),
    "/org/bluez/hci0/dev_D": device({ Address: "D", Name: "Mouse", Connected: true, Paired: true, Trusted: true }),
    "/org/bluez/hci0/dev_E": device({ Address: "E", Name: "Speaker", RSSI: -50 })
  });
  assert.deepEqual(list.map(d => d.address), ["D", "C", "E", "A"]);
  assert.equal(list.find(d => d.address === "C").name, "C-alias");
  assert.equal(list.find(d => d.address === "D").trusted, true);
});

function agentFor(pending = []) {
  const codes = [];
  const service = { pendingPairings: new Set(pending), publishPairingCode: (d, c) => codes.push([d, c]) };
  return { agent: new BluetoothPairingAgent(service), codes };
}

test("the agent confirms only pairings the user started from AppMageOS", () => {
  const { agent } = agentFor(["/dev_mine"]);
  assert.doesNotThrow(() => agent.RequestConfirmation("/dev_mine", 123456));
  assert.doesNotThrow(() => agent.RequestAuthorization("/dev_mine"));
  assert.doesNotThrow(() => agent.AuthorizeService("/dev_mine", "0000110b-0000-1000-8000-00805f9b34fb"));
  assert.equal(agent.RequestPinCode("/dev_mine"), "0000");
  for (const call of [() => agent.RequestConfirmation("/dev_other", 1), () => agent.RequestAuthorization("/dev_other"),
    () => agent.AuthorizeService("/dev_other", "x"), () => agent.RequestPinCode("/dev_other")]) {
    assert.throws(call, error => error.type === "org.bluez.Error.Rejected");
  }
});

test("keyboard passkeys are published zero-padded for the Settings panel", () => {
  const { agent, codes } = agentFor(["/dev_kbd"]);
  agent.DisplayPasskey("/dev_kbd", 4211, 0);
  assert.deepEqual(codes, [["/dev_kbd", "004211"]]);
});

async function fakeRfkill(t, radios) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "rfkill-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const [i, r] of radios.entries()) {
    const dir = path.join(root, `rfkill${i}`);
    await fs.mkdir(dir);
    for (const [k, x] of Object.entries(r)) await fs.writeFile(path.join(dir, k), `${x}\n`);
  }
  return root;
}

test("readBluetoothRfkill reports only Bluetooth radios and their block state", async t => {
  const root = await fakeRfkill(t, [
    { type: "wlan", name: "phy0", soft: 0, hard: 0 },
    { type: "bluetooth", name: "vendor-bluetooth", soft: 1, hard: 0 },
    { type: "bluetooth", name: "hci0", soft: 0, hard: 1 }
  ]);
  assert.deepEqual(await BluetoothService.readBluetoothRfkill(root), [
    { name: "vendor-bluetooth", soft: true, hard: false },
    { name: "hci0", soft: false, hard: true }
  ]);
  assert.deepEqual(await BluetoothService.readBluetoothRfkill(path.join(root, "missing")), []);
});

test("unblockBluetoothRfkill writes a CHANGE_ALL soft-unblock event for Bluetooth", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rfkill-dev-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const dev = path.join(dir, "rfkill");
  await fs.writeFile(dev, "");
  await BluetoothService.unblockBluetoothRfkill(dev);
  // struct rfkill_event { u32 idx; u8 type=BLUETOOTH(2); u8 op=CHANGE_ALL(3); u8 soft=0; u8 hard=0 }
  assert.deepEqual([...await fs.readFile(dev)], [0, 0, 0, 0, 2, 3, 0, 0]);
});

function fakeBluez({ paired = false, connectFails = false, connectedAfterPair = false } = {}) {
  const calls = [];
  const props = { Paired: paired, Trusted: false, Connected: false };
  const deviceObject = {
    path: "/org/bluez/hci0/dev_AA",
    getInterface(name) {
      if (name === "org.bluez.Device1") return {
        Pair: async () => { calls.push("Pair"); props.Paired = true; if (connectedAfterPair) props.Connected = true; },
        Connect: async () => { calls.push("Connect"); if (connectFails) throw new Error("br-connection-unknown"); props.Connected = true; }
      };
      return {
        Get: async (_i, key) => v(props[key]),
        Set: async (_i, key, variant) => { calls.push(`Set ${key}=${variant.value}`); props[key] = variant.value; }
      };
    }
  };
  const service = Object.create(BluetoothService.prototype);
  Object.assign(service, {
    log: { info() {}, warn() {}, error() {} },
    pendingPairings: new Set(),
    registerPairingAgent: async () => { calls.push("RegisterAgent"); },
    _getDeviceProxyByAddress: async () => deviceObject
  });
  return { service, calls, props };
}

test("pairing registers the agent, pairs, trusts, connects and clears the pending mark", async () => {
  const { service, calls, props } = fakeBluez();
  let pendingDuringPair = false;
  const pair = service._getDeviceProxyByAddress;
  service._getDeviceProxyByAddress = async () => {
    const d = await pair();
    const iface = d.getInterface;
    d.getInterface = name => {
      const real = iface.call(d, name);
      if (name === "org.bluez.Device1") return { ...real, Pair: async () => { pendingDuringPair = service.pendingPairings.has(d.path); return real.Pair(); } };
      return real;
    };
    return d;
  };
  assert.deepEqual(await service.pairBluetoothDevice({ address: "AA" }), { success: true });
  assert.deepEqual(calls, ["RegisterAgent", "Pair", "Set Trusted=true", "Connect"]);
  assert.equal(pendingDuringPair, true);
  assert.equal(props.Trusted, true);
  assert.equal(service.pendingPairings.size, 0);
});

test("a device that connects by itself after pairing is not a failure", async () => {
  const { service } = fakeBluez({ connectFails: true, connectedAfterPair: true });
  assert.deepEqual(await service.pairBluetoothDevice({ address: "AA" }), { success: true });
});

test("Connect on an unpaired device pairs it first instead of failing", async () => {
  const { service, calls } = fakeBluez({ paired: false });
  await service.connectBluetoothDevice({ address: "AA" });
  assert.ok(calls.includes("Pair"));
  assert.ok(calls.includes("Set Trusted=true"));
});

test("Connect on a paired but untrusted device trusts it so it can reconnect later", async () => {
  const { service, calls } = fakeBluez({ paired: true });
  await service.connectBluetoothDevice({ address: "AA" });
  assert.deepEqual(calls, ["Set Trusted=true", "Connect"]);
});

const make = reads => {
  const service = Object.create(BluetoothService.prototype);
  const events = [];
  service.appServer = { io: { emit: (name, payload) => events.push([name, payload]) } };
  service._readBluetoothStatus = async () => reads.shift();
  return { service, events };
};
const on = (devices = []) => ({ available: true, enabled: true, connectedDevices: devices });

test("Bluetooth status: a failed read reports the last real state, not off", async () => {
  const { service } = make([on(["Headset"]), { available: true, enabled: false, connectedDevices: [], error: "timeout" }]);
  await service.getBluetoothStatus();
  const status = await service.getBluetoothStatus();
  assert.equal(status.enabled, true);
  assert.deepEqual(status.connectedDevices, ["Headset"]);
});

test("Bluetooth status: power and connection changes are announced; unchanged reads are not", async () => {
  const { service, events } = make([on(), on(), on(["Headset"]), on(["Headset"])]);
  for (let i = 0; i < 4; i += 1) await service.getBluetoothStatus();
  assert.deepEqual(events.map(([name, payload]) => [name, payload.connectedDevices]), [["bluetooth-state-changed", ["Headset"]]]);
});

test("Bluetooth status: only power, connection and removal signals trigger a refresh", () => {
  const signal = (member, body) => ({ type: 4, member, body });
  const is = BluetoothService.isStateSignal;
  assert.equal(is(signal("PropertiesChanged", ["org.bluez.Adapter1", { Powered: v(true) }, []])), true);
  assert.equal(is(signal("PropertiesChanged", ["org.bluez.Device1", { Connected: v(true) }, []])), true);
  assert.equal(is(signal("InterfacesRemoved", ["/org/bluez/hci0/dev_X", ["org.bluez.Device1"]])), true);
  // RSSI updates arrive constantly during a scan; they must not cause refreshes.
  assert.equal(is(signal("PropertiesChanged", ["org.bluez.Device1", { RSSI: v(-60) }, []])), false);
  assert.equal(is(signal("PropertiesChanged", ["org.bluez.Adapter1", { Discovering: v(true) }, []])), false);
  assert.equal(is({ type: 1, member: "PropertiesChanged", body: ["org.bluez.Adapter1", { Powered: v(true) }] }), false);
});

test("no Bluetooth controller: org.bluez is never asked (no D-Bus activation) and the reason is logged once (VM manual, 2026-12-17)", async (t) => {
  const svc = new BluetoothService({}, {});
  const warnings = [];
  const asked = [];
  svc.log = { warn: (m) => warnings.push(m), debug() {}, info() {} };
  svc.bus = { getProxyObject: async (name) => { asked.push(name); throw new Error("Could not activate remote peer"); } };
  svc.sysClassBluetooth = path.join(os.tmpdir(), `no-bt-${process.pid}-${Date.now()}`);
  const realNow = Date.now;
  t.after(() => { Date.now = realNow; });
  for (let minute = 0; minute < 5; minute += 1) {
    Date.now = () => realNow() + (minute + 1) * 120_000;
    await svc.initBluetoothAdapter();
  }
  assert.deepEqual(asked, [], "no controller in sysfs: BlueZ is not D-Bus-activated");
  assert.equal(warnings.length, 1, "the same reason every minute is logged once");
  assert.equal(svc.adapterPath ?? null, null);

  const sys = await fs.mkdtemp(path.join(os.tmpdir(), "bt-sys-"));
  t.after(() => fs.rm(sys, { recursive: true, force: true }));
  await fs.mkdir(path.join(sys, "hci0"));
  svc.sysClassBluetooth = sys;
  Date.now = () => realNow() + 20 * 120_000;
  await svc.initBluetoothAdapter();
  assert.deepEqual(asked, ["org.bluez"], "a controller appeared: BlueZ is asked");
});

test("a missing adapter holds back the service that looked, and only until its bus is a new one", async (t) => {
  const sys = await fs.mkdtemp(path.join(os.tmpdir(), "bt-wait-"));
  t.after(() => fs.rm(sys, { recursive: true, force: true }));
  await fs.mkdir(path.join(sys, "hci0"));
  const make = () => {
    const svc = new BluetoothService({}, {});
    let asked = 0;
    svc.log = { warn() {}, debug() {}, info() {} };
    svc.sysClassBluetooth = sys;
    svc.bus = { getProxyObject: async () => { asked += 1; throw new Error("not reachable"); } };
    return { svc, asked: () => asked };
  };
  const first = make(), second = make();
  await first.svc.initBluetoothAdapter();
  await first.svc.initBluetoothAdapter();
  assert.equal(first.asked(), 1, "the same bus is not asked again within the minute");
  await second.svc.initBluetoothAdapter();
  assert.equal(second.asked(), 1, "another service looks for itself");

  const { bus } = first.svc;
  first.svc._busLost();
  first.svc.bus = bus;
  await first.svc.initBluetoothAdapter();
  assert.equal(first.asked(), 2, "after a lost bus the adapter is looked for at once");
});

test("a Bluetooth service that restarts gets the pairing agent again", async () => {
  const svc = new BluetoothService({}, {});
  svc.log = { warn() {}, debug() {}, info() {} };
  const asked = []; const rules = []; let handler;
  svc.bus = {
    export() {}, on: (_name, fn) => { handler = fn; },
    call: async (message) => { rules.push(message.body[0]); },
    getProxyObject: async () => ({ getInterface: () => ({ RegisterAgent: async (agent) => { asked.push(agent); }, RequestDefaultAgent: async () => {} }) }),
  };
  await svc.registerPairingAgent();
  await svc.subscribeStateSignals();
  assert.ok(rules.some((rule) => rule.includes("NameOwnerChanged") && rule.includes("arg0='org.bluez'")));
  const moved = (owner) => handler({ type: 4, interface: "org.freedesktop.DBus", member: "NameOwnerChanged", body: ["org.bluez", ":1.4", owner] });
  moved("");
  assert.equal(svc.agentRegistered, false);
  assert.equal(asked.length, 1, "nobody is asked while Bluetooth is away");
  moved(":1.9");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(asked.length, 2);
  assert.equal(svc.agentRegistered, true);
});

function searching(t, { start = async () => {}, stop = async () => {}, objects = async () => ({}) } = {}) {
  const calls = [];
  const svc = new BluetoothService({}, {});
  svc.log = { info() {}, warn() {}, error() {}, debug() {} };
  svc.adapterPath = "/org/bluez/hci0";
  svc.bus = { getProxyObject: async () => ({ getInterface: () => ({
    StartDiscovery: async () => { calls.push("start"); return start(); }, StopDiscovery: async () => { calls.push("stop"); return stop(); }, GetManagedObjects: objects }) }) };
  t.after(() => clearTimeout(svc._discoveryTimer));
  return { svc, calls };
}

test("a search nobody ends is ended by itself", async (t) => {
  const { svc, calls } = searching(t);
  svc.discoveryLimitMs = 10;
  await svc.startBluetoothDiscovery();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(calls, ["start", "stop"]);
});

test("searching again while a search runs, and ending one that isn't running, are not failures", async (t) => {
  const { svc } = searching(t, {
    start: async () => { throw Object.assign(new Error("Operation already in progress"), { type: "org.bluez.Error.InProgress" }); },
    stop: async () => { throw Object.assign(new Error("No discovery started"), { type: "org.bluez.Error.Failed" }); } });
  assert.deepEqual(await svc.startBluetoothDiscovery(), { success: true });
  assert.deepEqual(await svc.stopBluetoothDiscovery(), { success: true });
});

test("devices that can't be read are an error, never an empty list; no adapter is an empty list", async (t) => {
  const { svc } = searching(t, { objects: async () => { throw new Error("timeout"); } });
  await assert.rejects(svc.getBluetoothDevices(), { code: "BLUETOOTH_UNREAD" });
  svc.adapterPath = null;
  svc.initBluetoothAdapter = async () => {};
  assert.deepEqual(await svc.getBluetoothDevices(), []);
});
