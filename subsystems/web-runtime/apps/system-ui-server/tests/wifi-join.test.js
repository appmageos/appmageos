// Joining Wi-Fi tells the truth (First-Run Experience spec §2 "Wi-Fi link"):
// - "Open Wi-Fi settings" (the availability resolver's action, the Assistant's readiness action)
//   opens Settings on its Wi-Fi page, also when Settings is already open;
// - while iwd joins, the state says "connecting" and to which network, from iwd's Station state and
//   the join NetworkService started, never a timer;
// - a wrong passphrase ends in WIFI_WRONG_PASSWORD ("Wrong password for <name>."), one mapping from
//   iwd's errors (helpers/wifi-problems.js), and a join that hangs is stopped after the deadline.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import dbus from "../src/server/helpers/dbus.js";
import NetworkService from "../src/server/services/NetworkService.js";
import DesktopAppRegistryService from "../src/server/services/DesktopAppRegistryService.js";
import { available } from "../src/server/helpers/availability.js";
import { classifyWifiFailure, validPassphrase, wifiJoinError } from "../src/server/helpers/wifi-problems.js";
import { joinWifi, readWifi, wifiLinkState, wifiLinkWords, wifiProblemWords, WIFI_SETTINGS_LAUNCH, WIFI_FAILURE_SHOWN_MS } from "../src/client/core/WifiJoin.js";

const iwdError = (name) => new dbus.DBusError(`net.connman.iwd.${name}`, "Operation failed");
const settle = async () => { for (let i = 0; i < 30; i++) await new Promise((resolve) => setImmediate(resolve)); };

// ── 1. The Wi-Fi settings deep link ──

test("the availability resolver's \"Open Wi-Fi settings\" names Settings' Wi-Fi page as its tab", async () => {
  const offline = await available("network.internet", { media: "installed", policyPath: "/nonexistent/machine-policy.json", connectivity: { state: "unavailable", captivePortalUrl: null } });
  assert.equal(offline.action.label, "Open Wi-Fi settings");
  assert.equal(offline.action.rpc, "DesktopAppRegistryRpc.launchApp");
  assert.deepEqual({ ...offline.action.params }, { id: "org.appmage.Settings", tab: "wifi" });
  assert.equal(offline.action.params.url, undefined, "Settings ignores a url; it opens pages by tab");
  assert.deepEqual({ ...WIFI_SETTINGS_LAUNCH }, { id: "org.appmage.Settings", tab: "wifi" });
});

function settingsRegistry() {
  const emitted = [];
  const service = Object.create(DesktopAppRegistryService.prototype);
  service.getApps = async () => [{ id: "org.appmage.Settings", name: "Settings", launchMode: "component", launchPolicy: "singleton", route: "/settings" }];
  service.appServer = { getService: async () => null, io: { emit: (name, payload) => emitted.push([name, payload]) } };
  service.resolveAppRoute = (route) => new URL(route, "http://localhost").href;
  service.residentWindows = () => ({ hiddenWindow: () => null });
  Object.defineProperty(service, "log", { value: { info() {}, warn() {}, debug() {} } });
  return { service, emitted };
}

test("a launch naming the Wi-Fi page opens a new Settings window on it and moves an open one to it", async () => {
  const { service, emitted } = settingsRegistry();
  const result = await service.launchApp(WIFI_SETTINGS_LAUNCH.id, { tab: WIFI_SETTINGS_LAUNCH.tab });
  assert.equal(new URL(result.url).searchParams.get("tab"), "wifi");
  const openTab = emitted.find(([name]) => name === "app:open-tab");
  assert.equal(openTab?.[1].tab, "wifi", "an open Settings window switches pages (app:open-tab)");
});

test("a settings://<page> address still reaches the page (callers that passed it as url)", async () => {
  const { service, emitted } = settingsRegistry();
  const result = await service.launchApp("org.appmage.Settings", { url: "settings://wifi" });
  assert.equal(new URL(result.url).searchParams.get("tab"), "wifi");
  assert.equal(emitted.find(([name]) => name === "app:open-tab")?.[1].tab, "wifi");
});

// ── 2. iwd's answers → our codes ──

test("iwd's errors map to one plain code each", () => {
  const typed = { secured: true, passphraseGiven: true, stillVisible: true };
  assert.equal(classifyWifiFailure(iwdError("Failed"), typed), "WIFI_WRONG_PASSWORD", "a failed handshake after a passphrase");
  assert.equal(classifyWifiFailure(iwdError("Failed"), { ...typed, stillVisible: false }), "WIFI_NOT_FOUND", "gone from the list: out of range");
  assert.equal(classifyWifiFailure(iwdError("Failed"), { secured: false }), "WIFI_FAILED", "an open network that refused us");
  assert.equal(classifyWifiFailure(iwdError("InvalidFormat"), typed), "WIFI_PASSWORD_FORMAT");
  assert.equal(classifyWifiFailure(iwdError("Aborted"), { agentCanceled: true }), "WIFI_PASSWORD_NEEDED", "the agent had nothing to give");
  assert.equal(classifyWifiFailure(iwdError("Aborted"), {}), "WIFI_CANCELED");
  assert.equal(classifyWifiFailure(iwdError("InProgress"), {}), "WIFI_BUSY");
  assert.equal(classifyWifiFailure(iwdError("NotSupported"), {}), "WIFI_NOT_SUPPORTED");
  assert.equal(classifyWifiFailure(iwdError("NotConfigured"), {}), "WIFI_NOT_SUPPORTED");
  assert.equal(classifyWifiFailure(iwdError("NotFound"), {}), "WIFI_NOT_FOUND");
  assert.equal(classifyWifiFailure(new Error("socket closed"), typed), "WIFI_FAILED");
  assert.equal(classifyWifiFailure(new Error("deadline"), { timedOut: true }), "WIFI_TIMEOUT");
  const error = wifiJoinError("WIFI_WRONG_PASSWORD", "Cafe", iwdError("Failed"));
  assert.equal(error.message, "Wrong password for Cafe.");
  assert.equal(error.code, "WIFI_WRONG_PASSWORD");
  assert.doesNotMatch(error.message, /connman|Operation failed/u, "iwd's own text never reaches the screen");
});

test("a passphrase iwd would refuse is caught before asking iwd (8 to 63 printable ASCII)", () => {
  assert.equal(validPassphrase("1234567"), false);
  assert.equal(validPassphrase("12345678"), true);
  assert.equal(validPassphrase("x".repeat(63)), true);
  assert.equal(validPassphrase("x".repeat(64)), false);
  assert.equal(validPassphrase("pässwörter1"), false);
});

// ── 3. NetworkService against a fake iwd ──

const STATION = "/net/connman/iwd/0/4";
const CAFE = `${STATION}/43616665_psk`;
const HOME = `${STATION}/486f6d65_psk`;

function fakeIwd({ connect = async () => {}, state = "disconnected", networks = null } = {}) {
  const calls = [];
  const station = new EventEmitter();
  const props = {
    [STATION]: { State: state, Scanning: false, Powered: true, ConnectedNetwork: "/" },
    [CAFE]: { Name: "Cafe", Type: "psk", Connected: false, KnownNetwork: "/" },
    [HOME]: { Name: "Home", Type: "psk", Connected: false, KnownNetwork: `/net/connman/iwd/486f6d65_psk` },
  };
  const ordered = networks || [[CAFE, -5000], [HOME, -6000]];
  const bus = new EventEmitter();
  bus.call = async () => ({});
  bus.export = () => {};
  bus.getProxyObject = async (_name, path) => ({
    getInterface: (name) => {
      if (name === "org.freedesktop.DBus.ObjectManager") return { GetManagedObjects: async () => ({ [STATION]: { "net.connman.iwd.Station": {}, "net.connman.iwd.Device": {} } }) };
      if (name === "net.connman.iwd.AgentManager") return { RegisterAgent: async () => {} };
      if (name === "net.connman.iwd.Station") return {
        GetOrderedNetworks: async () => ordered,
        Scan: async () => {},
        Disconnect: async () => { calls.push(`Disconnect ${path}`); },
        ConnectHiddenNetwork: async (ssid) => { calls.push(`ConnectHidden ${ssid}`); return connect(path, ssid); },
      };
      if (name === "net.connman.iwd.Network") return { Connect: async () => { calls.push(`Connect ${path}`); return connect(path); } };
      if (name === "org.freedesktop.DBus.Properties") {
        const emitter = path === STATION ? station : new EventEmitter();
        return Object.assign(emitter, { Get: async (_i, key) => ({ value: props[path]?.[key] }) });
      }
      throw new Error(`no ${name}`);
    },
  });
  return { bus, calls, props, station };
}

async function service(iwd, { deadline = 30_000 } = {}) {
  const sent = [];
  const network = new NetworkService({ eventManager: { emit: (topic, data) => sent.push([topic, data]) }, getService: async () => null }, { joinDeadlineMs: deadline });
  network.bus = iwd.bus;
  await network.initIwdConnection();
  await network.registerCredentialAgent();
  await network.subscribeConnectivityEvents();
  return { network, sent };
}

test("a wrong passphrase ends with WIFI_WRONG_PASSWORD, and the state says so instead of spinning", async () => {
  const iwd = fakeIwd({ connect: async () => { throw iwdError("Failed"); } });
  const { network, sent } = await service(iwd);
  await assert.rejects(network.connectWifi({ ssid: "Cafe", password: "not-the-password" }),
    (error) => error.code === "WIFI_WRONG_PASSWORD" && error.message === "Wrong password for Cafe.");
  const status = await network.getWifiStatus();
  assert.equal(status.connecting, false, "not connecting any more");
  assert.deepEqual([status.failure?.ssid, status.failure?.problem], ["Cafe", "wrong-password"]);
  await settle();
  const links = sent.filter(([topic, event]) => topic === "system-controls-changed" && event.type === "wifi-link").map(([, event]) => event);
  assert.ok(links.some((event) => event.connecting && event.connectingSsid === "Cafe"), "the join was announced as connecting");
  assert.equal(links.at(-1).problem, "wrong-password", "and its end as a wrong password");
  assert.equal(network.credentials.size, 0, "the typed passphrase is not kept by the agent");
  network.reconnect.stop();
});

test("Wi-Fi switched off is off, not missing and not unread, so its switch can turn it on again", async () => {
  const iwd = fakeIwd(), { network } = await service(iwd), whole = iwd.bus.getProxyObject;
  // As iwd does it: an adapter that is switched off keeps its Device and loses its Station.
  let powered = false; iwd.props[STATION].Powered = false;
  iwd.bus.getProxyObject = async (name, path) => { const object = await whole(name, path); return { getInterface: (wanted) => {
    if (!powered && wanted === "net.connman.iwd.Station") throw new Error("interface not found in proxy object: net.connman.iwd.Station");
    if (!powered && wanted === "org.freedesktop.DBus.ObjectManager") return { GetManagedObjects: async () => ({ [STATION]: { "net.connman.iwd.Device": {} } }) };
    const found = object.getInterface(wanted);
    return !powered && wanted === "org.freedesktop.DBus.Properties" ? { Get: async (of, key) => { if (of.endsWith(".Station")) throw new Error(`Object has no interface ${of}`); return found.Get(of, key); } } : found;
  } }; };
  for (let times = 0; times < 2; times++) {
    const status = await network.getWifiStatus();
    assert.deepEqual([status.available, status.enabled, status.connected, status.error, status.unread], [true, false, false, undefined, undefined]);
    assert.deepEqual(await network.scanWifiNetworks(), []);
  }
  const read = await readWifi({ rpc: async (method) => (method.endsWith("getWifiStatus") ? network.getWifiStatus() : network.scanWifiNetworks()) });
  assert.deepEqual([read.status?.available, read.unread], [true, false], "the page's switch stays usable");
  powered = true; iwd.props[STATION].Powered = true;
  assert.equal((await network.getWifiStatus()).enabled, true);
  assert.equal((await network.scanWifiNetworks()).length, 2);
  network.reconnect.stop();
});

test("a too-short password is refused before iwd is asked", async () => {
  const iwd = fakeIwd();
  const { network } = await service(iwd);
  await assert.rejects(network.connectWifi({ ssid: "Cafe", password: "short" }), (error) => error.code === "WIFI_PASSWORD_FORMAT");
  assert.equal(iwd.calls.length, 0);
  network.reconnect.stop();
});

test("while iwd joins, getWifiStatus says connecting and to which network", async () => {
  let release;
  const iwd = fakeIwd({ connect: () => new Promise((resolve) => { release = resolve; }) });
  const { network } = await service(iwd);
  const joining = network.connectWifi({ ssid: "Cafe", password: "right-password" });
  await settle();
  // iwd asks the agent first (State still "disconnected"): already connecting from the person's click.
  let status = await network.getWifiStatus();
  assert.deepEqual([status.connecting, status.connectingSsid], [true, "Cafe"]);
  // iwd's own state while it joins: ConnectedNetwork is the network in progress.
  iwd.props[STATION].State = "connecting";
  iwd.props[STATION].ConnectedNetwork = CAFE;
  status = await network.getWifiStatus();
  assert.deepEqual([status.connecting, status.connectingSsid, status.connected], [true, "Cafe", false]);
  iwd.props[STATION].State = "connected";
  release();
  await joining;
  status = await network.getWifiStatus();
  assert.deepEqual([status.connecting, status.connected, status.ssid, status.failure], [false, true, "Cafe", null]);
  network.reconnect.stop();
});

test("iwd connecting on its own (autoconnect) also shows as connecting", async () => {
  const iwd = fakeIwd({ state: "connecting" });
  iwd.props[STATION].ConnectedNetwork = HOME;
  const { network } = await service(iwd);
  const status = await network.getWifiStatus();
  assert.deepEqual([status.connecting, status.connectingSsid], [true, "Home"]);
  network.reconnect.stop();
});

test("a join that hangs is stopped at the deadline with WIFI_TIMEOUT, and saved networks may still come back", async () => {
  const iwd = fakeIwd({ connect: () => new Promise(() => {}) });
  const { network } = await service(iwd, { deadline: 30 });
  // The deadline timer does not hold the process open (unref); this test does.
  const keepAlive = setTimeout(() => {}, 5000);
  after(() => clearTimeout(keepAlive));
  await assert.rejects(network.connectWifi({ ssid: "Cafe", password: "right-password" }), (error) => error.code === "WIFI_TIMEOUT");
  assert.ok(iwd.calls.includes(`Disconnect ${STATION}`), "the attempt was stopped");
  // iwd reports the stop as disconnecting → disconnected: not the person's disconnect.
  network.reconnect.stateChanged("disconnecting");
  network.reconnect.stateChanged("disconnected");
  assert.equal(network.reconnect.held, false);
  assert.ok(network.reconnect.timer, "the bounded rescue is armed");
  assert.equal((await network.getWifiStatus()).failure.problem, "timeout");
  network.reconnect.stop();
});

test("the agent with nothing to give (Aborted) asks the person; a saved password that fails is wrong", async () => {
  const iwd = fakeIwd({
    connect: async (path) => {
      // iwd asks the agent for the saved network after an earlier failed handshake.
      try { await network.registerCredentialAgent(); await network._agent.RequestPassphrase(path); } catch { throw iwdError("Aborted"); }
      throw iwdError("Failed");
    },
  });
  const { network } = await service(iwd);
  await assert.rejects(network.connectWifi({ ssid: "Home" }), (error) => error.code === "WIFI_PASSWORD_NEEDED");
  // iwd uses its stored passphrase without asking, and the handshake fails: the router's changed.
  const stored = fakeIwd({ connect: async () => { throw iwdError("Failed"); } });
  const second = await service(stored);
  await assert.rejects(second.network.connectWifi({ ssid: "Home" }), (error) => error.code === "WIFI_WRONG_PASSWORD");
  network.reconnect.stop();
  second.network.reconnect.stop();
});

test("a hidden network whose name is visible is joined as a listed one", async () => {
  const iwd = fakeIwd();
  const { network } = await service(iwd);
  await network.connectHiddenWifi({ ssid: "Cafe", password: "right-password" });
  assert.deepEqual(iwd.calls, [`Connect ${CAFE}`]);
  await network.connectHiddenWifi({ ssid: "Lab", password: "right-password" });
  assert.ok(iwd.calls.includes(`ConnectHidden Lab`));
  network.reconnect.stop();
});

// ── 4. The shared client flow ──

test("joinWifi asks again in the same dialog with the reason, and a right password joins", async () => {
  const tried = [];
  const dialogs = [];
  const rpc = async (method, { password }) => { tried.push(password); if (password !== "right-password") throw Object.assign(new Error("x"), { code: "WIFI_WRONG_PASSWORD" }); return { success: true }; };
  // The trusted dialog: the validator runs on each submit and the dialog stays open on a refusal.
  const prompt = async (message, options) => {
    dialogs.push(message);
    const first = await options.validate("wrong-password");
    assert.deepEqual(first, { granted: false, reason: "Wrong password for Cafe." });
    const second = await options.validate("right-password");
    return second.granted ? second.elevationToken : null;
  };
  assert.deepEqual(await joinWifi({ rpc, prompt, network: { ssid: "Cafe", secured: true, known: false } }), { result: "joined" });
  assert.deepEqual(tried, ["wrong-password", "right-password"]);
  assert.equal(dialogs.length, 1, "one dialog, kept open");
});

test("joinWifi on a saved network asks only when its password no longer works; a timeout is not a password question", async () => {
  let prompted = 0;
  const prompt = async () => { prompted++; return null; };
  const wrong = await joinWifi({ rpc: async () => { throw Object.assign(new Error("x"), { code: "WIFI_WRONG_PASSWORD" }); }, prompt, network: { ssid: "Home", secured: true, known: true } });
  assert.equal(prompted, 1);
  assert.deepEqual(wrong, { result: "failed", code: "WIFI_WRONG_PASSWORD", words: "Wrong password for Home." });
  const slow = await joinWifi({ rpc: async () => { throw Object.assign(new Error("x"), { code: "WIFI_TIMEOUT" }); }, prompt, network: { ssid: "Home", secured: true, known: true } });
  assert.equal(prompted, 1, "no password dialog for a timeout");
  assert.equal(slow.code, "WIFI_TIMEOUT");
  assert.equal(wifiProblemWords({ code: "SOMETHING_ELSE" }, "Home"), "Couldn't connect to Home. Try again, or choose another network.");
});

test("the link view: connecting, failed for a while, then plain disconnected", () => {
  const now = 1_000_000;
  const connecting = wifiLinkState({ available: true, enabled: true, connecting: true, connectingSsid: "Cafe" }, { now });
  assert.deepEqual(connecting, { phase: "connecting", ssid: "Cafe", problem: null });
  assert.equal(wifiLinkWords(connecting), "Connecting to Cafe…");
  const failure = { ssid: "Cafe", problem: "wrong-password", at: now - 1000 };
  const failed = wifiLinkState({ available: true, enabled: true, failure }, { now });
  assert.equal(wifiLinkWords(failed), "Wrong password for Cafe.");
  assert.equal(wifiLinkState({ available: true, enabled: true, failure }, { now: now + WIFI_FAILURE_SHOWN_MS }).phase, "disconnected");
  assert.equal(wifiLinkState({ available: true, enabled: false }).phase, "off");
  assert.equal(wifiLinkState({ available: false }).phase, "unavailable");
  assert.equal(wifiLinkState({ available: true, enabled: true, connected: true, ssid: "Cafe" }).phase, "connected");
});
