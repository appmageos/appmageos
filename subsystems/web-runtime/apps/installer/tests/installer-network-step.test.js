// And the bug reported 2026-12-16: the installer's network step follows the one
// connectivity signal live. Connecting from the tray, plugging a cable in or losing the link
// redraws it without restarting the installer; a network sign-in page shows the sign-in action;
// Rescan and "Join hidden network" are there; after joining, the step waits for the internet.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { InstallerNetwork, networkPhase, renderNetworkStep } from "../src/client/components/NetworkSelector.js";
import { OsInstallerApp } from "../src/client/components/OsInstallerApp.js";

const conn = (state, generation, extra = {}) => ({ state, reason: "r", captivePortalUrl: null, clockSuspect: false, since: 1, generation, ...extra });
const tick = () => new Promise(resolve => setImmediate(resolve));

function model({ rpc = {}, ask = async () => null, waitMs = 1000 } = {}) {
  const calls = [];
  let listener = null;
  const socket = new EventEmitter();
  let changes = 0;
  const handlers = {
    "SystemRpc.getWifiStatus": () => ({ available: true, enabled: true, connected: false }),
    "SystemRpc.scanWifiNetworks": () => [{ ssid: "Cafe", signal: 80, secured: true, known: false }, { ssid: "Open", signal: 40, secured: false }],
    "SystemRpc.connectWifi": () => ({ success: true }),
    "SystemRpc.connectHiddenWifi": () => ({ success: true }),
    "PlatformRpc.refreshConnectivity": () => conn("unknown", 0),
    "PlatformRpc.openNetworkSignIn": () => ({ opened: true }),
    ...rpc,
  };
  const network = new InstallerNetwork({
    rpc: async (method, params) => { calls.push([method, params]); return handlers[method](params); },
    subscribeConnectivity: l => { listener = l; return () => { listener = null; }; },
    socket, onChange: () => { changes++; }, ask, waitMs,
  }).start();
  return { network, calls, socket, emit: c => listener?.(c), subscribed: () => Boolean(listener), changes: () => changes };
}

test("phases come from the connectivity signal; unknown is checking, never offline", () => {
  assert.equal(networkPhase(conn("available", 1)), "connected");
  assert.equal(networkPhase(conn("degraded", 1)), "connected");
  assert.equal(networkPhase(conn("blocked", 1)), "sign-in");
  assert.equal(networkPhase(conn("unavailable", 1)), "offline");
  assert.equal(networkPhase(conn("unknown", 0)), "checking");
  assert.equal(networkPhase(null), "checking");
  const { network, emit } = model();
  assert.equal(network.online, true, "not known yet is not offline");
  emit(conn("unavailable", 1));
  assert.equal(network.online, false);
  emit(conn("blocked", 2, { captivePortalUrl: "http://p.test/" }));
  assert.equal(network.online, false);
});

test("every connectivity change and Wi-Fi link change redraws; dispose stops both", async () => {
  const { network, emit, socket, changes, calls, subscribed } = model();
  const before = changes();
  emit(conn("unavailable", 1));
  emit(conn("available", 2));
  assert.equal(changes(), before + 2);
  socket.emit("system-controls-changed", { type: "wifi-link", connected: true });
  await new Promise(resolve => setTimeout(resolve, 450));
  assert.ok(calls.some(([m]) => m === "SystemRpc.getWifiStatus"), "a tray connection refreshes the list");
  network.dispose();
  assert.equal(subscribed(), false);
  assert.equal(socket.listenerCount("system-controls-changed"), 0);
});

test("the step draws each phase with translated, specific text and the sign-in action", async () => {
  const { network, emit } = model();
  await network.refreshWifi();
  emit(conn("blocked", 1, { captivePortalUrl: "http://p.test/" }));
  let html = renderNetworkStep(network.view());
  assert.match(html, /data-network-phase="sign-in"/u);
  assert.match(html, /data-network-sign-in/u);
  assert.match(html, /Sign in to this network/u);
  assert.match(html, /data-network-rescan/u);
  assert.match(html, /data-network-hidden/u);
  emit(conn("available", 2));
  html = renderNetworkStep(network.view());
  assert.match(html, /You're connected/u);
  assert.doesNotMatch(html, /data-network-sign-in/u);
  emit(conn("unknown", 0));
  assert.match(renderNetworkStep(network.view()), /Checking the internet connection/u);
  network.networks = [];
  assert.match(renderNetworkStep(network.view()), /No Wi-Fi networks found\./u);
  network.wifi = { available: false };
  assert.match(renderNetworkStep(network.view()), /No wireless adapter detected/u);
  // "Connecting to" follows iwd's state (NetworkService), not the click: the password dialog may be open.
  assert.doesNotMatch(renderNetworkStep({ ...network.view(), wifi: { available: true }, connecting: "<b>x</b>", networks: [] }), /Connecting to/u);
  assert.match(renderNetworkStep({ ...network.view(), wifi: { available: true }, linking: "<b>x</b>", networks: [] }), /Connecting to &lt;b&gt;x&lt;\/b&gt;…/u);
});

test("after joining, the step waits for DHCP and the internet check, then reports where it ended", async () => {
  const { network, emit, calls } = model({ ask: async () => "secret-pass" });
  emit(conn("unavailable", 1));
  const joining = network.connect({ ssid: "Cafe", secured: true, known: false });
  await tick();
  assert.deepEqual(calls.find(([m]) => m === "SystemRpc.connectWifi")[1], { ssid: "Cafe", password: "secret-pass" });
  assert.equal(network.connecting, "Cafe");
  assert.equal(network.waiting, true, "joined: checking the internet");
  emit(conn("unknown", 2));
  assert.equal(network.waiting, true, "still checking");
  emit(conn("available", 3));
  assert.deepEqual(await joining, { result: "connected" });
  assert.equal(network.connecting, null);
  assert.equal(network.error, "");
});

test("a network behind a sign-in page ends in sign-in; one without internet says so after the deadline", async () => {
  const a = model();
  a.emit(conn("unavailable", 1));
  const toPortal = a.network.connect({ ssid: "Open", secured: false });
  await tick();
  a.emit(conn("blocked", 2, { captivePortalUrl: "http://p.test/" }));
  assert.deepEqual(await toPortal, { result: "sign-in" });
  const b = model({ waitMs: 20 });
  b.emit(conn("unavailable", 1));
  assert.deepEqual(await b.network.connect({ ssid: "Open", secured: false }), { result: "offline" });
  assert.match(b.network.error, /Open is connected, but it does not reach the internet yet/u);
});

test("a failed join gives a plain sentence, not the raw error; a cancelled password does nothing", async () => {
  const { network, calls } = model({ rpc: { "SystemRpc.connectWifi": () => { throw new Error("net.connman.iwd.Failed: raw"); } }, ask: async () => null });
  assert.deepEqual(await network.connect({ ssid: "Cafe", secured: true, known: false }), { result: "cancelled" });
  assert.equal(calls.some(([m]) => m === "SystemRpc.connectWifi"), false);
  assert.deepEqual(await network.connect({ ssid: "Open", secured: false }), { result: "failed" });
  assert.equal(network.error, "Couldn't connect to Open. Try again, or choose another network.");
});

// A wrong password was not reported. NetworkService answers
// WIFI_WRONG_PASSWORD; the password is asked again (the trusted dialog keeps its field) with the
// reason, and a correct second password joins.
test("a wrong password says so and asks again; the second password joins", async () => {
  const tried = [];
  const prompts = [];
  const { network, emit } = model({
    rpc: { "SystemRpc.connectWifi": ({ password }) => { tried.push(password); if (password !== "right-pass") throw Object.assign(new Error("Wrong password for Cafe."), { code: "WIFI_WRONG_PASSWORD" }); return { success: true }; } },
    ask: async (kind, detail) => { prompts.push([kind, detail.message]); return prompts.length === 1 ? "wrong-pass" : "right-pass"; },
  });
  emit(conn("available", 1));
  assert.deepEqual(await network.connect({ ssid: "Cafe", secured: true, known: false }), { result: "connected" });
  assert.deepEqual(tried, ["wrong-pass", "right-pass"]);
  assert.equal(prompts[0][1], "Enter the password for Cafe.");
  assert.equal(prompts[1][1], "Wrong password for Cafe.", "the second prompt says why");
  assert.equal(network.error, "");
});

test("a wrong password then Cancel ends with the reason, never a spinner; a slow join says it was stopped", async () => {
  let asked = 0;
  const wrong = model({
    rpc: { "SystemRpc.connectWifi": () => { throw Object.assign(new Error("x"), { code: "WIFI_WRONG_PASSWORD" }); } },
    ask: async () => (++asked === 1 ? "wrong-pass" : null),
  });
  assert.deepEqual(await wrong.network.connect({ ssid: "Cafe", secured: true, known: false }), { result: "failed" });
  assert.equal(wrong.network.error, "Wrong password for Cafe.");
  assert.equal(wrong.network.connecting, null);
  const slow = model({ rpc: { "SystemRpc.connectWifi": () => { throw Object.assign(new Error("x"), { code: "WIFI_TIMEOUT" }); } } });
  assert.deepEqual(await slow.network.connect({ ssid: "Open", secured: false }), { result: "failed" });
  assert.match(slow.network.error, /^Connecting to Open took longer than 30 seconds, so it was stopped\./u);
});

test("a saved network whose password changed asks for the new one", async () => {
  const tried = [];
  const { network, emit } = model({
    rpc: { "SystemRpc.connectWifi": ({ password }) => { tried.push(password ?? null); if (!password) throw Object.assign(new Error("x"), { code: "WIFI_WRONG_PASSWORD" }); return { success: true }; } },
    ask: async () => "new-pass-1",
  });
  emit(conn("available", 1));
  assert.deepEqual(await network.connect({ ssid: "Home", secured: true, known: true }), { result: "connected" });
  assert.deepEqual(tried, [null, "new-pass-1"]);
});

test("the row iwd is joining shows Connecting…, also when the tray started it", async () => {
  const { network } = model({ rpc: { "SystemRpc.getWifiStatus": () => ({ available: true, enabled: true, connected: false, connecting: true, connectingSsid: "Cafe" }) } });
  await network.refreshWifi();
  const html = renderNetworkStep(network.view());
  assert.match(html, /class="installer-network-row\s+connecting" data-ssid="Cafe"/u);
  assert.match(html, /os-wifi-connecting/u);
  assert.match(html, /Connecting to Cafe…/u);
});

test("Join hidden network asks for the name and password (empty = open network); Rescan also re-checks the internet", async () => {
  const answers = ["  Hidden Lab ", ""];
  const { network, calls, emit } = model({ ask: async () => answers.shift() });
  emit(conn("available", 1));
  assert.deepEqual(await network.joinHidden(), { result: "connected" });
  assert.deepEqual(calls.find(([m]) => m === "SystemRpc.connectHiddenWifi")[1], { ssid: "Hidden Lab", password: "" });
  await network.rescan();
  assert.ok(calls.some(([m]) => m === "PlatformRpc.refreshConnectivity"));
  assert.ok(calls.some(([m]) => m === "SystemRpc.scanWifiNetworks"));
  assert.deepEqual(await network.openSignIn(), { opened: true });
});

function installer(t) {
  const oldWindow = globalThis.window, oldDocument = globalThis.document;
  const style = Object.getOwnPropertyDescriptor(OsInstallerApp.prototype, "applyStyles");
  globalThis.window = new EventTarget(); globalThis.document = { removeEventListener() {}, createElement() { return {}; } };
  Object.defineProperty(OsInstallerApp.prototype, "applyStyles", { configurable: true, value() {} });
  const app = new OsInstallerApp({ appClient: null });
  t.after(() => {
    try { app.destroy(); } finally {
      if (style) Object.defineProperty(OsInstallerApp.prototype, "applyStyles", style); else delete OsInstallerApp.prototype.applyStyles;
      globalThis.window = oldWindow; globalThis.document = oldDocument;
    }
  });
  let listener = null;
  app.onConnectivity = l => { listener = l; return () => { listener = null; }; };
  app.rpc = async method => (method === "SystemRpc.getWifiStatus" ? { available: true, connected: false } : method === "SystemRpc.scanWifiNetworks" ? [] : null);
  app.status = { available: true };
  const host = { html: "", badge: { innerHTML: "" }, set innerHTML(value) { this.html = value; }, querySelector: s => (s === ".installer-top-actions" ? host.badge : null), querySelectorAll: () => [] };
  app.workspaceHost = host;
  return { app, host, emit: c => listener?.(c), subscribed: () => Boolean(listener) };
}

test("reported bug: the open network step redraws by itself when the connection changes elsewhere", async t => {
  const { app, host, emit } = installer(t);
  await app.goToNetworkStep("options");
  emit(conn("unavailable", 1));
  assert.match(host.html, /data-network-phase="offline"/u);
  assert.equal(app.online, false);
  // Connected from the tray (or a cable): no click in the installer.
  emit(conn("available", 2));
  assert.match(host.html, /data-network-phase="connected"/u);
  assert.equal(app.online, true);
  emit(conn("blocked", 3, { captivePortalUrl: "http://p.test/" }));
  assert.match(host.html, /data-network-phase="sign-in"/u);
  // The link drops again.
  emit(conn("unavailable", 4));
  assert.match(host.html, /data-network-phase="offline"/u);
});

test("on a step with typed input only the Offline badge changes; destroy unsubscribes", async t => {
  const { app, host, emit, subscribed } = installer(t);
  app.networkModel();
  app.view = "interactive-profile";
  host.html = "typed form";
  emit(conn("unavailable", 1));
  assert.equal(host.html, "typed form", "forms keep what was typed");
  assert.match(host.badge.innerHTML, /Offline/u);
  emit(conn("blocked", 2, { captivePortalUrl: "http://p.test/" }));
  assert.match(host.badge.innerHTML, /Sign in to this network/u);
  emit(conn("available", 3));
  assert.equal(host.badge.innerHTML, "");
  app.destroy();
  assert.equal(subscribed(), false);
});

test("the installer no longer asks the retired DNS-only check", async () => {
  const { readFile } = await import("node:fs/promises");
  const src = await readFile(new URL("../src/client/components/OsInstallerApp.js", import.meta.url), "utf8");
  const selector = await readFile(new URL("../src/client/components/NetworkSelector.js", import.meta.url), "utf8");
  assert.doesNotMatch(src + selector, /checkConnectivity/u);
});

test("a Wi-Fi read that failed is said as that, never as no adapter or no networks (INST-2)", async () => {
  let broken = true;
  const answer = value => () => { if (broken) throw new Error("socket closed"); return value; };
  const { network, emit } = model({ rpc: {
    "SystemRpc.getWifiStatus": answer({ available: true, enabled: true, connected: false }),
    "SystemRpc.scanWifiNetworks": answer([{ ssid: "Cafe", signal: 80, secured: true }]),
  } });
  emit(conn("unavailable", 1));
  await network.refreshWifi();
  let html = renderNetworkStep(network.view());
  assert.match(html, /The Wi-Fi networks could not be read\. Try again\./u);
  assert.match(html, /data-network-rescan(?![^>]*disabled)/u, "and it can be tried again");
  assert.doesNotMatch(html, /No wireless adapter|No Wi-Fi networks found/u);
  broken = false;
  await network.rescan();
  assert.doesNotMatch(renderNetworkStep(network.view()), /could not be read/u);
  assert.match(renderNetworkStep(network.view()), /data-ssid="Cafe"/u);
  // Failing later keeps the list a person was looking at.
  broken = true;
  await network.refreshWifi();
  html = renderNetworkStep(network.view());
  assert.match(html, /data-ssid="Cafe"/u);
  assert.match(html, /could not be read/u);
  // With internet over a cable there is nothing to complain about while no list was ever read.
  const wired = model({ rpc: { "SystemRpc.getWifiStatus": answer({}), "SystemRpc.scanWifiNetworks": answer([]) } });
  wired.emit(conn("available", 1));
  await wired.network.refreshWifi();
  assert.doesNotMatch(renderNetworkStep(wired.network.view()), /could not be read/u);
});

test("really no adapter, and really no networks, are still said", async () => {
  const none = model({ rpc: { "SystemRpc.getWifiStatus": () => ({ available: false, enabled: false }), "SystemRpc.scanWifiNetworks": () => { throw new Error("no station"); } } });
  none.emit(conn("unavailable", 1));
  await none.network.refreshWifi();
  assert.match(renderNetworkStep(none.network.view()), /No wireless adapter detected/u);
  const empty = model({ rpc: { "SystemRpc.scanWifiNetworks": () => [] } });
  empty.emit(conn("unavailable", 1));
  await empty.network.refreshWifi();
  assert.match(renderNetworkStep(empty.network.view()), /No Wi-Fi networks found/u);
  const silent = model({ rpc: { "SystemRpc.getWifiStatus": () => ({ available: false, enabled: false, unread: true }), "SystemRpc.scanWifiNetworks": () => [] } });
  silent.emit(conn("unavailable", 1));
  await silent.network.refreshWifi();
  assert.match(renderNetworkStep(silent.network.view()), /could not be read/u, "the Wi-Fi service did not answer");
});
