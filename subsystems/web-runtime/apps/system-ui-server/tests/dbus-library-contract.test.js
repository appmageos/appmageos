// The D-Bus fork (@jellybrick/dbus-next) against a real, private dbus-daemon started for this test: the
// wire behaviour the session server relies on, end to end, with no system or user bus touched. The pairing agent is
// the real BluetoothPairingAgent class, exported by one connection and called by another, as BlueZ would call it.
// Skipped when dbus-daemon is not installed.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access } from "node:fs/promises";
import dbus from "../src/server/helpers/dbus.js";
import { BluetoothPairingAgent } from "../src/server/services/BluetoothService.js";

const DAEMON = "/usr/bin/dbus-daemon";
const hasDaemon = await access(DAEMON).then(() => true, () => false);
const NAME = "org.appmage.DbusContract1";

/** Starts a private session-type bus; resolves its address and a stop function. */
function privateBus() {
  return new Promise((resolve, reject) => {
    const daemon = spawn(DAEMON, ["--session", "--nofork", "--nopidfile", "--print-address=1"], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    daemon.once("error", reject);
    daemon.stdout.on("data", (chunk) => {
      out += chunk;
      if (out.includes("\n")) resolve({ address: out.trim(), stop: () => daemon.kill("SIGTERM") });
    });
  });
}

class Contract extends dbus.interface.Interface {
  constructor() { super("org.appmage.DbusContract1"); }
  Echo(value) { return value; }
  Wide(n) { return n + 1n; }
}
Contract.configureMembers({ methods: { Echo: { inSignature: "v", outSignature: "v" }, Wide: { inSignature: "x", outSignature: "x" } } });

test("the fork talks to a real bus: export, introspected proxy, Variant, 64-bit, DBusError, signals", { skip: !hasDaemon && "dbus-daemon not installed" }, async () => {
  const { address, stop } = await privateBus();
  const service = dbus.sessionBus({ busAddress: address });
  const client = dbus.sessionBus({ busAddress: address });
  try {
    const owner = { pendingPairings: new Set(["/org/bluez/hci0/dev_MINE"]), publishPairingCode() {} };
    service.export("/agent", new BluetoothPairingAgent(owner));
    service.export("/contract", new Contract());
    assert.equal(await service.requestName(NAME, 0), dbus.RequestNameReply.PRIMARY_OWNER);

    // Proxy objects come from introspection XML (fast-xml-parser in the fork, xml2js before).
    const agent = (await client.getProxyObject(NAME, "/agent")).getInterface("org.bluez.Agent1");
    assert.equal(await agent.RequestPinCode("/org/bluez/hci0/dev_MINE"), "0000");
    await assert.rejects(agent.RequestConfirmation("/org/bluez/hci0/dev_OTHER", 1),
      (error) => error instanceof dbus.DBusError && error.type === "org.bluez.Error.Rejected");

    const contract = (await client.getProxyObject(NAME, "/contract")).getInterface("org.appmage.DbusContract1");
    const echoed = await contract.Echo(new dbus.Variant("b", true));
    assert.ok(echoed instanceof dbus.Variant);
    assert.deepEqual([echoed.signature, echoed.value], ["b", true]);
    assert.equal(await contract.Wide(9007199254740993n), 9007199254740994n, "int64 values stay BigInt");

    // Raw Messages, AddMatch and the bus-level "message" event, as BlueZ/logind/MPRIS watchers use them.
    const reply = await client.call(new dbus.Message({ destination: "org.freedesktop.DBus", path: "/org/freedesktop/DBus",
      interface: "org.freedesktop.DBus", member: "GetNameOwner", signature: "s", body: [NAME] }));
    assert.match(reply.body[0], /^:1\.\d+$/);
    await client.call(new dbus.Message({ destination: "org.freedesktop.DBus", path: "/org/freedesktop/DBus", interface: "org.freedesktop.DBus",
      member: "AddMatch", signature: "s", body: ["type='signal',interface='org.freedesktop.DBus.Properties',member='PropertiesChanged'"] }));
    const received = new Promise((resolve) => client.on("message", (msg) => { if (msg.member === "PropertiesChanged") resolve(msg); }));
    service.send(new dbus.Message({ type: dbus.MessageType.SIGNAL, path: "/contract", interface: "org.freedesktop.DBus.Properties",
      member: "PropertiesChanged", signature: "sa{sv}as", body: ["org.bluez.Adapter1", { Powered: new dbus.Variant("b", false) }, []] }));
    const signal = await received;
    assert.equal(signal.type, dbus.MessageType.SIGNAL);
    assert.equal(signal.body[0], "org.bluez.Adapter1");
    assert.ok(signal.body[1].Powered instanceof dbus.Variant);
    assert.equal(signal.body[1].Powered.value, false);
  } finally {
    service.disconnect();
    client.disconnect();
    stop();
  }
});
