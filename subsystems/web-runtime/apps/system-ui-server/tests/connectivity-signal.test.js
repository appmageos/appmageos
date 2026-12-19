// One connectivity signal (First-Run Experience and Connectivity spec §2).
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import PlatformCapabilityService, { CONNECTIVITY_EVENT, isOffline, normalizeConnectivity, UNKNOWN_CONNECTIVITY } from "../src/server/services/PlatformCapabilityService.js";
import NetworkService from "../src/server/services/NetworkService.js";
import UserAccountService, { isNetworkFailure } from "../src/server/services/UserAccountService.js";
import VoipService from "../src/server/services/VoipService.js";
import { ConnectivityStore, isOffline as clientIsOffline } from "../src/client/core/Connectivity.js";

globalThis.window ||= {};
window.Logger ||= class { info() {} warn() {} error() {} debug() {} };

const RETIRED = ["network", "connectivity", "changed"].join("-");

function appServerWith(services = {}) {
  const local = new EventEmitter();
  const sent = [];
  const eventManager = { local, emit: (topic, data) => { sent.push([topic, data]); local.emit(topic, data); }, fireLocal: (t, d) => local.emit(t, d) };
  return { sent, local, eventManager, io: { emit: (topic, data) => sent.push([topic, data]), on() {}, off() {} },
    getEventManager: () => eventManager, getService: async (name) => services[name] || null };
}

const platformState = (generation, connectivity, observedAt = 1000 + generation) => ({ schemaVersion: 1, generation, operational: {}, observedAt, connectivity });
const conn = (state, generation, extra = {}) => ({ state, reason: `${state}-reason`, captivePortalUrl: null, clockSuspect: false, since: 5, generation, ...extra });

function service(appServer) {
  const platform = new PlatformCapabilityService(appServer);
  platform.lastState = null;
  platform.connectivityState = null;
  return platform;
}

test("unknown and degraded are never offline; only unavailable and blocked are", () => {
  for (const fn of [isOffline, clientIsOffline]) {
    assert.equal(fn({ state: "unknown" }), false);
    assert.equal(fn({ state: "degraded" }), false);
    assert.equal(fn({ state: "available" }), false);
    assert.equal(fn(null), false);
    assert.equal(fn({ state: "unavailable" }), true);
    assert.equal(fn({ state: "blocked" }), true);
  }
});

test("normalizeConnectivity keeps the contract shape and drops a portal URL outside blocked", () => {
  assert.deepEqual(Object.keys(normalizeConnectivity(conn("available", 1))).sort(), ["captivePortalUrl", "clockSuspect", "generation", "reason", "since", "state"]);
  assert.equal(normalizeConnectivity({ state: "offline" }), null);
  assert.equal(normalizeConnectivity(conn("available", 1, { captivePortalUrl: "http://p.test/" })).captivePortalUrl, null);
  assert.equal(normalizeConnectivity(conn("blocked", 1, { captivePortalUrl: "javascript:x" })).captivePortalUrl, null);
  assert.equal(normalizeConnectivity(conn("blocked", 1, { captivePortalUrl: "http://p.test/" })).captivePortalUrl, "http://p.test/");
});

test("Root1 states become one connectivity-changed event on the socket and the in-process bus, once per change", () => {
  const appServer = appServerWith();
  const platform = service(appServer);
  const heard = [];
  const off = platform.onConnectivity((c) => heard.push(c.state));
  platform._acceptState(platformState(1, conn("unknown", 0)));
  platform._acceptState(platformState(2, conn("available", 1)));
  platform._acceptState(platformState(3, conn("available", 1))); // other leaves changed; connectivity did not
  platform._acceptState(platformState(4, conn("blocked", 2, { captivePortalUrl: "http://portal.test/" })));
  const events = appServer.sent.filter(([topic]) => topic === CONNECTIVITY_EVENT).map(([, c]) => c.state);
  assert.deepEqual(events, ["unknown", "available", "blocked"]);
  assert.deepEqual(heard, ["unknown", "available", "blocked"]);
  assert.equal(appServer.sent.filter(([topic]) => topic === "platform-state-changed").length, 4);
  off();
  platform._acceptState(platformState(5, conn("unavailable", 3)));
  assert.deepEqual(heard, ["unknown", "available", "blocked"], "unsubscribed");
  // A restarted Root1 counts from 0 again, with a newer observation.
  platform._acceptState(platformState(0, conn("available", 0), 99_999));
  assert.equal(platform.connectivityState.state, "available");
  // An older line with a lower generation is ignored.
  platform._acceptState(platformState(0, conn("unavailable", 0), 1));
  assert.equal(platform.connectivityState.state, "available");
});

test("getConnectivity answers unknown, never offline, when Root1 cannot be read", async () => {
  const platform = service(appServerWith());
  platform.invoke = async () => { throw new Error("rootctl down"); };
  assert.deepEqual(await platform.getConnectivity(), UNKNOWN_CONNECTIVITY);
  platform.invoke = async () => platformState(7, conn("unavailable", 4));
  assert.equal((await platform.getConnectivity()).state, "unavailable");
});

test("waitForConnectivity answers at once without since, on the next change, or at its deadline", async () => {
  const platform = service(appServerWith());
  platform._acceptState(platformState(1, conn("available", 1)));
  assert.equal((await platform.waitForConnectivity({})).generation, 1);
  assert.equal((await platform.waitForConnectivity({ since: 0 })).generation, 1, "an older generation answers at once");
  const waiting = platform.waitForConnectivity({ since: 1, timeoutMs: 5000 });
  setTimeout(() => platform._acceptState(platformState(2, conn("unavailable", 2))), 10);
  assert.equal((await waiting).state, "unavailable");
  const started = Date.now();
  assert.equal((await platform.waitForConnectivity({ since: 2, timeoutMs: 30 })).generation, 2);
  assert.ok(Date.now() - started < 1000);
  const controller = new AbortController();
  const aborted = platform.waitForConnectivity({ since: 2, timeoutMs: 8000, signal: controller.signal });
  controller.abort();
  assert.equal((await aborted).generation, 2);
});

test("the Wi-Fi link no longer emits the retired online event; it is a system-controls link fact", async () => {
  const appServer = appServerWith();
  const network = new NetworkService(appServer);
  const props = new EventEmitter();
  network.wifiStationPath = "/net/connman/iwd/0/3";
  network.bus = { getProxyObject: async () => ({ getInterface: () => props }) };
  network.getWifiStatus = async () => ({ connected: true, state: "connected", ssid: "Cafe" });
  await network.subscribeConnectivityEvents();
  props.emit("PropertiesChanged", "net.connman.iwd.Station", { State: "connected" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(appServer.sent.map(([topic]) => topic), ["system-controls-changed"]);
  assert.deepEqual(appServer.sent[0][1], { type: "wifi-link", value: "connected", connected: true, ssid: "Cafe", connecting: false, connectingSsid: null, problem: null });
  assert.equal(appServer.sent.some(([, data]) => "online" in (data || {})), false);
});

test("VoIP follows the connectivity signal and re-registers only when online flips", async () => {
  const appServer = appServerWith();
  const voip = new VoipService(appServer, { control: { connect: async () => {}, disconnect() {}, invoke: async () => "" }, database: { init: async () => {}, close: async () => {} } });
  const calls = [];
  voip.setNetworkState = (online, details) => { calls.push([online, details.connectivity]); voip.networkOnline = online; };
  appServer.local.on(CONNECTIVITY_EVENT, voip._onNetworkChanged);
  appServer.local.emit(CONNECTIVITY_EVENT, conn("unknown", 0));
  appServer.local.emit(CONNECTIVITY_EVENT, conn("blocked", 1));
  appServer.local.emit(CONNECTIVITY_EVENT, conn("unavailable", 2));
  appServer.local.emit(CONNECTIVITY_EVENT, conn("degraded", 3));
  appServer.local.emit(CONNECTIVITY_EVENT, conn("available", 4));
  assert.deepEqual(calls, [[false, "blocked"], [true, "degraded"]]);
  const source = await readFile(new URL("../src/server/services/VoipService.js", import.meta.url), "utf8");
  assert.equal(source.includes(RETIRED), false);
});

test("Online Accounts hear the connectivity signal (the old subscription never did)", async () => {
  const appServer = appServerWith();
  const accounts = new UserAccountService(appServer);
  accounts._accounts.set("a", { id: "a", health: "connected", paused: false });
  accounts._accounts.set("b", { id: "b", health: "action_required", paused: false });
  accounts._saveAccounts = async () => {};
  accounts.reconcileTokenExpiries = async () => {};
  accounts._subscribePlatformCapabilities();
  appServer.local.emit(CONNECTIVITY_EVENT, conn("unknown", 0));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(accounts._accounts.get("a").health, "connected", "unknown is not offline");
  appServer.local.emit(CONNECTIVITY_EVENT, conn("unavailable", 1));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(accounts._networkState, "unavailable");
  assert.equal(accounts._accounts.get("a").health, "offline");
  assert.equal(accounts._accounts.get("b").health, "action_required", "a real sign-in problem is kept");
  appServer.local.emit(CONNECTIVITY_EVENT, conn("available", 2));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(accounts._accounts.get("a").health, "connected");
  accounts._unsubscribePlatformCapabilities();
  assert.equal(appServer.local.listenerCount(CONNECTIVITY_EVENT), 0);
});

test("a token refresh that could not reach the provider does not mark the account for sign-in", async () => {
  const offline = Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
  assert.equal(isNetworkFailure(offline), true);
  assert.equal(isNetworkFailure(Object.assign(new Error("x"), { code: "ETIMEDOUT" })), true);
  assert.equal(isNetworkFailure(new Error("Token has been expired or revoked.")), false);
});

test("the client store: one subscription per socket, events win over a late first fetch, listeners unsubscribe", async () => {
  const socket = new EventEmitter();
  let release;
  const fetched = new Promise((resolve) => { release = resolve; });
  let fetches = 0;
  const store = ConnectivityStore.for(socket, async () => { fetches += 1; await fetched; return conn("unavailable", 1); });
  assert.equal(ConnectivityStore.for(socket, null), store);
  assert.equal(socket.listenerCount(CONNECTIVITY_EVENT), 1);
  const seen = [];
  const off = store.subscribe((c) => seen.push(c.state));
  socket.emit(CONNECTIVITY_EVENT, conn("available", 2));
  release();
  assert.equal((await store.current()).state, "available");
  assert.deepEqual(seen, ["available"]);
  socket.emit(CONNECTIVITY_EVENT, conn("available", 2));
  socket.emit(CONNECTIVITY_EVENT, conn("blocked", 3, { captivePortalUrl: "http://p.test/" }));
  assert.deepEqual(seen, ["available", "blocked"]);
  off();
  socket.emit(CONNECTIVITY_EVENT, conn("available", 4));
  assert.deepEqual(seen, ["available", "blocked"]);
  assert.equal(fetches, 1);
});

test("the client store answers unknown when the first fetch fails", async () => {
  const store = ConnectivityStore.for(new EventEmitter(), async () => { throw new Error("no rpc"); });
  assert.equal((await store.current()).state, "unknown");
});

test("DesktopComponentBase: this.connectivity() and this.onConnectivity(), unsubscribed on destroy", async () => {
  const { DesktopComponentBase } = await import("../src/client/components/DesktopComponentBase.js");
  const socket = new EventEmitter();
  const appClient = { socket, rpcClient: { call: async (method) => (method === "PlatformRpc.getConnectivity" ? conn("degraded", 1) : null) }, events: {} };
  const component = new DesktopComponentBase(appClient);
  assert.equal((await component.connectivity()).state, "degraded");
  const seen = [];
  component.onConnectivity((c) => seen.push(c.state));
  socket.emit(CONNECTIVITY_EVENT, conn("unavailable", 2));
  assert.deepEqual(seen, ["degraded", "unavailable"]);
  assert.equal(component.isOffline({ state: "unknown" }), false);
  component.destroy();
  socket.emit(CONNECTIVITY_EVENT, conn("available", 3));
  assert.deepEqual(seen, ["degraded", "unavailable"]);
});

test("the retired ad hoc checks are gone from their old homes", async () => {
  const read = (p) => readFile(new URL(p, import.meta.url), "utf8");
  const [systemRpc, sdk, shell, pwa] = await Promise.all([read("../src/server/rpc/SystemRpc.js"), read("../../../packages/app-sdk/src/client/app.js"), read("../../../packages/app-sdk/src/client/app-shell.js"), read("../src/client/core/PWAPlatform.js")]);
  const check = systemRpc.slice(systemRpc.indexOf("async checkConnectivity()"), systemRpc.indexOf("async checkConnectivity()") + 400);
  assert.match(check, /PlatformCapabilityService/);
  assert.doesNotMatch(check, /dns/);
  for (const text of [sdk, shell, pwa]) assert.equal(/navigator\.onLine|addEventListener\(\s*["'](online|offline)["']/.test(text), false);
  assert.match(sdk, /PlatformRpc\.waitForConnectivity/);
});
