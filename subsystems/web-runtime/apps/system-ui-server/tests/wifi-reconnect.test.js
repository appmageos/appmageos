// Wi-Fi comes back by itself (first-run spec §2 "Wi-Fi link", reported 2026-12-16).
// iwd keeps autoconnect off after Station.Disconnect() and refuses a saved WPA-Personal network
// after one failed handshake; WifiReconnect sends the one Network.Connect() that clears both, and
// NetworkService keeps following iwd's objects when they change.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import WifiReconnect, { RESCUE_DELAYS_MS, RESUME_SETTLE_MS, SCAN_SETTLE_MS } from "../src/server/helpers/wifi-reconnect.js";
import NetworkService from "../src/server/services/NetworkService.js";

const quiet = { info() {}, warn() {}, debug() {}, error() {} };

/** Manual timers: run() fires due ones in order, awaiting what they start. */
function clock() {
  let now = 0;
  let id = 0;
  const timers = new Map();
  return {
    setTimer: (fn, ms) => { const handle = { id: ++id }; timers.set(handle, { at: now + ms, fn }); return handle; },
    clearTimer: (handle) => timers.delete(handle),
    pending: () => [...timers.values()].map((t) => t.at - now).sort((a, b) => a - b),
    async advance(ms) {
      const until = now + ms;
      for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
      for (;;) {
        const next = [...timers.entries()].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].fn();
        for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
      }
      now = until;
    },
  };
}

function fakeIwd({ state = "disconnected", enabled = true, candidates = [{ path: "/net/connman/iwd/0/3/486f6d65_psk", ssid: "Home" }] } = {}) {
  const calls = [];
  const iwd = {
    state, enabled, list: candidates, calls,
    status: async () => ({ available: true, enabled: iwd.enabled, connected: iwd.state === "connected", state: iwd.state }),
    scan: async () => { calls.push("scan"); },
    candidates: async () => iwd.list,
    connect: async (path) => { calls.push(`connect ${path}`); if (iwd.onConnect) iwd.onConnect(); },
  };
  return iwd;
}

test("a lost link that iwd does not restore gets a scan, then one Connect to the best saved network", async () => {
  const t = clock();
  const iwd = fakeIwd();
  const r = new WifiReconnect({ iwd, log: quiet, setTimer: t.setTimer, clearTimer: t.clearTimer });
  r.stateChanged("connected");
  r.stateChanged("disconnected");
  assert.deepEqual(t.pending(), [RESCUE_DELAYS_MS[0]]);
  await t.advance(RESCUE_DELAYS_MS[0] + SCAN_SETTLE_MS);
  assert.deepEqual(iwd.calls, ["scan", "connect /net/connman/iwd/0/3/486f6d65_psk"]);
});

test("a disconnect the person asked for is kept: no rescue after 'disconnecting' -> 'disconnected'", async () => {
  const t = clock();
  const iwd = fakeIwd();
  const r = new WifiReconnect({ iwd, log: quiet, setTimer: t.setTimer, clearTimer: t.clearTimer });
  r.stateChanged("connected");
  r.stateChanged("disconnecting");
  r.stateChanged("disconnected");
  await t.advance(RESCUE_DELAYS_MS.reduce((a, b) => a + b, 0) + 60_000);
  assert.deepEqual(iwd.calls, []);
});

test("waking from sleep ends a kept disconnect: scan at once, Connect if still disconnected", async () => {
  const t = clock();
  const iwd = fakeIwd();
  const r = new WifiReconnect({ iwd, log: quiet, setTimer: t.setTimer, clearTimer: t.clearTimer });
  r.userDisconnected();
  r.stateChanged("disconnected");
  r.resumed();
  await t.advance(0);
  assert.deepEqual(iwd.calls, ["scan"]);
  await t.advance(RESUME_SETTLE_MS + SCAN_SETTLE_MS);
  assert.deepEqual(iwd.calls, ["scan", "scan", "connect /net/connman/iwd/0/3/486f6d65_psk"]);
});

test("the rescue is bounded: three attempts, then nothing until the link comes back or a wake", async () => {
  const t = clock();
  const iwd = fakeIwd();
  // Every Connect fails the way a wrong password does: connecting, then disconnected again.
  const r = new WifiReconnect({ iwd, log: quiet, setTimer: t.setTimer, clearTimer: t.clearTimer });
  iwd.onConnect = () => { r.stateChanged("connecting"); r.stateChanged("disconnected"); };
  r.stateChanged("connected");
  r.stateChanged("disconnected");
  await t.advance(60 * 60_000);
  assert.equal(iwd.calls.filter((c) => c.startsWith("connect")).length, RESCUE_DELAYS_MS.length);
  assert.deepEqual(t.pending(), []);
  // iwd's own later attempts failing do not start another round.
  r.stateChanged("connecting");
  r.stateChanged("disconnected");
  assert.deepEqual(t.pending(), []);
  // A real connection resets it.
  r.stateChanged("connected");
  r.stateChanged("disconnected");
  assert.deepEqual(t.pending(), [RESCUE_DELAYS_MS[0]]);
});

test("nothing is done while connected, while Wi-Fi is off, or when iwd reconnected by itself", async () => {
  for (const setup of [(iwd) => { iwd.state = "connected"; }, (iwd) => { iwd.enabled = false; }]) {
    const t = clock();
    const iwd = fakeIwd();
    const r = new WifiReconnect({ iwd, log: quiet, setTimer: t.setTimer, clearTimer: t.clearTimer });
    r.stateChanged("connected");
    r.stateChanged("disconnected");
    setup(iwd);
    await t.advance(RESCUE_DELAYS_MS[0] + SCAN_SETTLE_MS);
    assert.deepEqual(iwd.calls, []);
  }
  const t = clock();
  const iwd = fakeIwd();
  const r = new WifiReconnect({ iwd, log: quiet, setTimer: t.setTimer, clearTimer: t.clearTimer });
  r.stateChanged("connected");
  r.stateChanged("disconnected");
  r.stateChanged("connecting");
  r.stateChanged("connected");
  assert.deepEqual(t.pending(), []);
});

test("out of range: no saved network visible means no Connect", async () => {
  const t = clock();
  const iwd = fakeIwd({ candidates: [] });
  const r = new WifiReconnect({ iwd, log: quiet, setTimer: t.setTimer, clearTimer: t.clearTimer });
  r.stateChanged("connected");
  r.stateChanged("disconnected");
  await t.advance(60 * 60_000);
  assert.equal(iwd.calls.some((c) => c.startsWith("connect")), false);
});

// ── NetworkService wiring ──

function fakeBus(objects) {
  const bus = new EventEmitter();
  bus.calls = [];
  bus.exported = [];
  bus.call = async (message) => { bus.calls.push(message); return {}; };
  bus.export = (path, iface) => bus.exported.push([path, iface]);
  bus.getProxyObject = async (_name, path) => ({
    getInterface: (name) => {
      if (name === "org.freedesktop.DBus.ObjectManager") return { GetManagedObjects: async () => objects.managed };
      if (name === "net.connman.iwd.AgentManager") return { RegisterAgent: async (p) => { bus.calls.push(`RegisterAgent ${p}`); } };
      if (name === "net.connman.iwd.Station") return { Disconnect: async () => bus.calls.push(`Disconnect ${path}`), Scan: async () => bus.calls.push(`Scan ${path}`), GetOrderedNetworks: async () => [] };
      if (name === "net.connman.iwd.Network") return { Connect: async () => bus.calls.push(`Connect ${path}`) };
      if (name === "org.freedesktop.DBus.Properties") {
        const props = objects.props?.[path] || {};
        const emitter = objects.emitters[path] ||= new EventEmitter();
        return Object.assign(emitter, { Get: async (_i, key) => { if (!(key in props)) throw new Error(`unknown object ${path}`); return { value: props[key] }; } });
      }
      throw new Error(`no ${name}`);
    },
  });
  return bus;
}

const managedAt = (index) => ({ [`/net/connman/iwd/0/${index}`]: { "net.connman.iwd.Station": {}, "net.connman.iwd.Device": {} } });

test("NetworkService follows a new Station path after iwd restarts and registers its agent again", async () => {
  const objects = { managed: managedAt(3), emitters: {}, props: {
    "/net/connman/iwd/0/3": { State: "connected", Scanning: false, Powered: true, ConnectedNetwork: "/" },
    "/net/connman/iwd/0/7": { State: "disconnected", Scanning: false, Powered: true },
  } };
  const sent = [];
  const network = new NetworkService({ eventManager: { emit: (topic, data) => sent.push([topic, data]) }, getService: async () => null });
  network.bus = fakeBus(objects);
  await network.initIwdConnection();
  await network.registerCredentialAgent();
  await network.subscribeConnectivityEvents();
  await network.watchSystemSignals();
  assert.equal(network.wifiStationPath, "/net/connman/iwd/0/3");
  // iwd restarts; the adapter comes back under a new interface index.
  delete objects.props["/net/connman/iwd/0/3"];
  objects.managed = managedAt(7);
  network.bus.emit("message", { interface: "org.freedesktop.DBus", member: "NameOwnerChanged", body: ["net.connman.iwd", ":1.4", ":1.9"] });
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(network.wifiStationPath, "/net/connman/iwd/0/7");
  assert.equal(network.bus.calls.filter((c) => c === `RegisterAgent ${network.agentPath}`).length, 2);
  assert.equal(network.bus.exported.length, 1, "the agent object is exported once");
  // The panel hears the new state, and later changes on the new path still arrive.
  assert.deepEqual(sent.at(-1), ["system-controls-changed", { type: "wifi-link", value: "disconnected", connected: false, ssid: null, connecting: false, connectingSsid: null, problem: null }]);
  objects.props["/net/connman/iwd/0/7"].State = "connected";
  objects.emitters["/net/connman/iwd/0/7"].emit("PropertiesChanged", "net.connman.iwd.Station", { State: { value: "connected" } });
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent.at(-1)[1].value, "connected");
  network.reconnect.stop();
});

test("a stale Station path is looked up again instead of reporting Wi-Fi as off", async () => {
  const objects = { managed: managedAt(7), emitters: {}, props: { "/net/connman/iwd/0/7": { State: "disconnected", Scanning: false, Powered: true } } };
  const network = new NetworkService({ getService: async () => null });
  network.bus = fakeBus(objects);
  network.wifiStationPath = "/net/connman/iwd/0/3";
  network.wifiDevicePath = "/net/connman/iwd/0/3";
  const status = await network.getWifiStatus();
  assert.equal(status.enabled, true);
  assert.equal(network.wifiStationPath, "/net/connman/iwd/0/7");
  network.reconnect.stop();
});

test("wake from sleep reaches WifiReconnect; a user disconnect is recorded before iwd's Disconnect", async () => {
  const objects = { managed: managedAt(3), emitters: {}, props: {} };
  const network = new NetworkService({ getService: async () => null });
  network.bus = fakeBus(objects);
  await network.initIwdConnection();
  const seen = [];
  network.reconnect = { resumed: () => seen.push("resumed"), userDisconnected: () => seen.push("held"), userActed() {}, stateChanged() {}, stop() {} };
  await network.watchSystemSignals();
  assert.ok(network.bus.calls.some((m) => String(m.body?.[0]).includes("member='PrepareForSleep'")));
  network.bus.emit("message", { interface: "org.freedesktop.login1.Manager", member: "PrepareForSleep", body: [true] });
  network.bus.emit("message", { interface: "org.freedesktop.login1.Manager", member: "PrepareForSleep", body: [false] });
  await network.disconnectWifi();
  assert.deepEqual(seen, ["resumed", "held"]);
  assert.ok(network.bus.calls.includes("Disconnect /net/connman/iwd/0/3"));
});

test("the agent answers iwd's repeat passphrase request from the person's saved Wi-Fi password", async () => {
  const path = "/net/connman/iwd/0/3/486f6d65_psk";
  const objects = { managed: managedAt(3), emitters: {}, props: { [path]: { Name: "Home", Type: "psk" } } };
  const sync = { wifiSecrets: async () => ({ load: async () => ({ Home: { type: "psk", secret: "correct horse" } }) }) };
  const network = new NetworkService({ getService: async (name) => (name === "AccountSyncService" ? sync : null) });
  network.bus = fakeBus(objects);
  await network.registerCredentialAgent();
  const [, agent] = network.bus.exported[0];
  assert.equal(await agent.RequestPassphrase(path), "correct horse");
  objects.props[path].Name = "Elsewhere";
  await assert.rejects(() => agent.RequestPassphrase(path), /No passphrase/);
  network.reconnect.stop();
});

test("candidates are visible saved networks that allow automatic connection, in iwd's order", async () => {
  const network = new NetworkService({ getService: async () => null });
  network.getOrderedNetworks = async () => [
    { ssid: "Cafe", type: "open", known: false, connected: false, path: "/a" },
    { ssid: "Office", type: "psk", known: true, connected: false, path: "/b" },
    { ssid: "Home", type: "psk", known: true, connected: false, path: "/c" },
  ];
  network.getKnownNetworks = async () => [{ ssid: "Office", type: "psk", autoConnect: false }, { ssid: "Home", type: "psk", autoConnect: true }];
  assert.deepEqual(await network._reconnectCandidates(), [{ path: "/c", ssid: "Home" }]);
  network.reconnect.stop();
});

test("image config: networkd owns DHCP, scans back off to a minute, a failed access point is skipped briefly", async () => {
  const root = new URL("../../../../../", import.meta.url);
  const main = await readFile(new URL("mkosi.extra/etc/iwd/main.conf", root), "utf8");
  assert.match(main, /^EnableNetworkConfiguration=false$/m);
  assert.match(main, /^MaximumPeriodicScanInterval=60$/m);
  assert.match(main, /^MaximumTimeout=300$/m);
  const wireless = await readFile(new URL("mkosi.extra/etc/systemd/network/25-wireless.network", root), "utf8");
  assert.match(wireless, /^IgnoreCarrierLoss=3s$/m);
  const settings = await readFile(new URL("subsystems/web-runtime/apps/settings/src/client/components/panels/WifiPanel.js", root), "utf8");
  // Hidden networks join through the shared flow (WifiJoin.js), which calls connectHiddenWifi.
  assert.match(settings, /hidden: true/);
  const join = await readFile(new URL("subsystems/web-runtime/apps/system-ui-server/src/client/core/WifiJoin.js", root), "utf8");
  assert.match(join, /SystemRpc\.connectHiddenWifi/);
});
