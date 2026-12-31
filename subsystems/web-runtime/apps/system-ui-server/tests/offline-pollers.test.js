// Every background poller pauses offline and wakes on reconnect (First-Run Experience
// and Connectivity spec §2, rules 2-6): account sync, mail, WhatsApp, MageLink, dynamic wallpaper.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { OnlineGate, backoffMs, isNetworkError, withDeadline } from "../src/server/helpers/online-gate.js";
import { CONNECTIVITY_EVENT } from "../src/server/services/PlatformCapabilityService.js";
import AccountSyncService from "../src/server/services/AccountSyncService.js";
import UnifiedMailService from "../src/server/services/UnifiedMailService.js";
import AgentConnectionService from "../src/server/services/AgentConnectionService.js";
import WhatsAppBridgeManager from "../src/server/services/WhatsAppBridgeManager.js";
import WallpaperService from "../src/server/services/WallpaperService.js";
import { WhatsAppBridgeEngine } from "../../whatsapp-bridge/src/bridge-server.js";
import { withHomes, pair } from "./helpers/sync-harness.js";

const conn = (state, generation = 1) => ({ state, reason: state, captivePortalUrl: null, clockSuspect: false, since: 1, generation });
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** An app server with the in-process bus and a PlatformCapabilityService answering `initial`. */
function busServer(initial = conn("unknown", 0), services = {}) {
  const local = new EventEmitter();
  return {
    local,
    say: (state, generation) => local.emit(CONNECTIVITY_EVENT, conn(state, generation)),
    getEventManager: () => ({ local }),
    getService: async (name) => (name === "PlatformCapabilityService" ? { getConnectivity: async () => initial } : services[name] ?? null),
    io: { emit() {} },
  };
}

/** A gate already holding `state`, for services whose gate is set directly. */
function gateAt(state) {
  const gate = new OnlineGate(null);
  gate.accept(conn(state));
  return gate;
}

// ── the shared gate ──

test("the gate: unknown and degraded never pause; offline pauses; back online wakes once", async () => {
  const server = busServer(conn("unknown", 0));
  const woke = [], slept = [];
  const gate = new OnlineGate(server, { onOnline: (c) => woke.push(c.state), onOffline: (c) => slept.push(c.state) }).start();
  await tick(); await tick();
  assert.equal(gate.offline, false, "unknown is never offline");
  server.say("unavailable", 1);
  assert.equal(gate.offline, true);
  server.say("blocked", 2);
  assert.deepEqual(slept, ["unavailable"], "offline -> offline is not a new pause");
  server.say("available", 3);
  assert.equal(gate.offline, false);
  assert.deepEqual(woke, ["available"]);
  server.say("degraded", 4);
  server.say("available", 5);
  assert.deepEqual(woke, ["available"], "degraded <-> available is not a reconnect");
  gate.stop();
  server.say("unavailable", 6);
  assert.equal(gate.offline, false, "stopped gates hear nothing");
});

test("the gate wakes on a boot's first answer (unknown -> available) but not on its very first reading", async () => {
  const woke = [];
  const first = new OnlineGate(busServer(conn("available", 1)), { onOnline: () => woke.push("first") }).start();
  await tick(); await tick();
  assert.equal(first.stateName, "available");
  assert.deepEqual(woke, [], "a first reading of available is not a change");
  const server = busServer(conn("unknown", 0));
  new OnlineGate(server, { onOnline: () => woke.push("boot") }).start();
  await tick(); await tick();
  server.say("available", 1);
  assert.deepEqual(woke, ["boot"]);
});

test("the gate without a connectivity service (machine agent before wiring, tests) never pauses", async () => {
  const gate = new OnlineGate({ getService: () => { throw new Error("unavailable"); } }).start();
  await tick();
  assert.equal(gate.offline, false);
});

test("backoff doubles to a five-minute ceiling; network errors are told from answers; deadlines reject", async () => {
  assert.deepEqual([0, 1, 2, 3].map((n) => backoffMs(n)), [3000, 6000, 12000, 24000]);
  assert.equal(backoffMs(50), 300_000);
  assert.equal(isNetworkError(new TypeError("fetch failed")), true);
  assert.equal(isNetworkError(Object.assign(new Error("x"), { cause: { code: "ENOTFOUND" } })), true);
  assert.equal(isNetworkError(Object.assign(new Error("The operation timed out"), { name: "TimeoutError" })), true);
  assert.equal(isNetworkError(Object.assign(new Error("refused"), { code: "SYNC_QUOTA" })), false);
  await assert.rejects(withDeadline(new Promise(() => {}), 10), { name: "TimeoutError" });
});

// ── account sync ──

test("sync: ticks are skipped offline, never overlap, and one runs at once when the network is back", async () => {
  const server = busServer(conn("unknown", 0));
  const svc = new AccountSyncService(server, {});
  let runs = 0, release = null;
  svc.backgroundTick = async () => { runs += 1; await new Promise((resolve) => { release = resolve; }); };
  svc.fastTick = async () => { runs += 1; };
  svc.loadState = async () => ({});
  svc.refreshClipboardWatch = async () => {};
  await svc.initialize();
  await tick(); await tick();
  try {
    // In-flight guard: a slow background tick holds off the next ticks.
    const slow = svc.runTick("background");
    assert.equal(await svc.runTick("fast"), false);
    assert.equal(await svc.runTick("background"), false);
    release(); await slow;
    assert.equal(runs, 1);
    // Offline: no tick at all.
    server.say("unavailable", 1);
    assert.equal(await svc.runTick("fast"), false);
    assert.equal(await svc.runTick("background"), false);
    assert.equal(runs, 1);
    // Back online: one full sync at once, without waiting for the 5-minute timer.
    server.say("available", 2);
    await tick();
    assert.equal(runs, 2);
    release();
  } finally { await svc.destroy(); }
});

test("sync: a network sign-in page (HTML, 200) is not 'the portal refused sync'; fetch failed is never shown", async () => {
  const svc = new AccountSyncService({ getService: async () => ({
    accountSession: () => ({ current: async () => ({ token: "t", scope: "account sync" }) }),
    portalUrl: async () => "http://portal.test",
  }) }, {});
  svc.fetchImpl = async () => new Response("<html>Sign in to the hotel Wi-Fi</html>", { status: 200, headers: { "content-type": "text/html" } });
  const portal = await svc.portalClient();
  await assert.rejects(portal.info(), (e) => e.code === "SYNC_UNREACHABLE" && !/refused/u.test(e.message));
  svc.fetchImpl = async () => { throw new TypeError("fetch failed"); };
  await assert.rejects(portal.info(), (e) => e.code === "SYNC_UNREACHABLE" && !/fetch failed/u.test(e.message));
  svc.online = gateAt("unavailable");
  let called = false;
  svc.fetchImpl = async () => { called = true; throw new TypeError("fetch failed"); };
  await assert.rejects(portal.info(), (e) => e.code === "SYNC_OFFLINE" && e.message === "Offline, will sync when connected.");
  assert.equal(called, false, "offline: no request at all");
  // A real refusal is still a refusal.
  svc.online = gateAt("available");
  svc.fetchImpl = async () => new Response(JSON.stringify({ ok: false, code: "SYNC_QUOTA", message: "Full" }), { status: 413, headers: { "content-type": "application/json" } });
  await assert.rejects(portal.info(), (e) => e.code === "SYNC_QUOTA");
});

test("sync: an offline failure is saved with our words and status says offline", () => withHomes(async (home) => {
  const { portal, second } = await pair(home);
  portal.fail = () => Object.assign(new Error("Offline, will sync when connected."), { code: "SYNC_OFFLINE" });
  await assert.rejects(second.reconcile("bookmarks", null));
  second.online = gateAt("unavailable");
  const status = await second.status();
  assert.equal(status.lastError.code, "SYNC_OFFLINE");
  assert.equal(status.lastError.message, "Offline, will sync when connected.");
  assert.equal(status.offline, true);
  portal.fail = () => new TypeError("fetch failed");
  await assert.rejects(second.reconcile("bookmarks", null));
  assert.doesNotMatch((await second.status()).lastError.message, /fetch failed/u);
}));

// ── mail ──

function mailService(fail) {
  const accounts = [{ id: "m1", providerId: "imap", label: "me", services: { mail: { enabled: true } } }];
  const svc = new UnifiedMailService({});
  const rows = new Map();
  svc.storage = {
    messages: new Map(), accounts: rows, sqliteDb: { all: async () => [], get: async () => ({ n: 0 }) },
    async upsertAccount(a) { rows.set(a.id, { ...rows.get(a.id), ...Object.fromEntries(Object.entries(a).filter(([, v]) => v !== undefined)) }); },
  };
  svc.userAccountService = { listAccounts: () => accounts, getAccount: (id) => accounts.find((a) => a.id === id), getCredentials: async () => ({}), storeCredentials: async () => {} };
  svc.flushOutbox = async () => {};
  return { svc, rows, fail };
}

test("mail: offline skips the round (no 30 s retries) and a failed round keeps lastSyncAt", async () => {
  const { accountProviderRegistry } = await import("../src/server/accounts/AccountProviderRegistry.js");
  const original = accountProviderRegistry.getProvider;
  let fetches = 0, failing = true;
  accountProviderRegistry.getProvider = () => ({ fetchMessages: async () => { fetches += 1; if (failing) throw new TypeError("fetch failed"); return { messages: [] }; } });
  try {
    const { svc, rows } = mailService();
    svc.online = gateAt("available");
    await svc.syncAllAccounts();
    assert.equal(fetches, 1);
    assert.equal(rows.get("m1").lastSyncAt, undefined, "a failed round is not a sync");
    assert.equal(rows.get("m1").syncStatus, "offline");
    failing = false;
    await svc.syncAllAccounts();
    const synced = rows.get("m1").lastSyncAt;
    assert.ok(synced);
    failing = true;
    await svc.syncAllAccounts();
    assert.equal(rows.get("m1").lastSyncAt, synced, "lastSyncAt stays the last success");
    svc.online = gateAt("unavailable");
    const answer = await svc.syncAllAccounts();
    assert.equal(fetches, 3, "offline: no attempt");
    assert.equal(answer.offline, true);
    assert.equal((await svc.syncAccount("m1")).offline, true, "a sync asked for offline says so");
  } finally { accountProviderRegistry.getProvider = original; }
});

test("mail: back online syncs at once", async () => {
  const server = busServer(conn("unavailable", 1));
  const svc = new UnifiedMailService(server);
  let rounds = 0;
  svc.syncAllAccounts = async () => { rounds += 1; };
  svc.storage = { init: async () => {}, close: async () => {} };
  svc._startSyncLoop = () => {};
  await svc.onServerStart();
  await tick(); await tick();
  server.say("available", 2);
  await tick();
  assert.equal(rounds, 1);
  await svc.onServerStop();
});

// ── MageLink control channel ──

test("MageLink: no reconnect timer while offline; back online drops the backoff and connects now", async () => {
  const svc = new AgentConnectionService({}, { configPath: "/nonexistent", tokenPath: "/nonexistent" });
  svc.agentManagerUrl = "https://portal.test";
  svc.agentToken = "token";
  let connects = 0;
  svc._connect = () => { connects += 1; };
  svc.online = gateAt("unavailable");
  svc._reconnectAttempt = 4;
  svc._scheduleReconnect();
  assert.equal(svc._reconnectTimer, null, "offline: nothing scheduled");
  svc.online = gateAt("available");
  assert.equal(svc.wakeOnline(), true);
  assert.equal(connects, 1);
  assert.equal(svc._reconnectAttempt, 0, "backoff reset");
  svc._connected = true;
  svc.ws = { readyState: 1 };
  assert.equal(svc.wakeOnline(), false, "an up link is left alone");
  svc._delegated = true;
  svc._connected = false;
  assert.equal(svc.wakeOnline(), false, "the machine agent owns a delegated link");
});

// ── WhatsApp ──

test("WhatsApp bridge: reconnects back off to 5 minutes, pause offline, and retry at once when back", async () => {
  const engine = new WhatsAppBridgeEngine({ accountId: "acc", stateDir: path.join(os.tmpdir(), "wa-offline-test") });
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7].map((n) => WhatsAppBridgeEngine.reconnectDelayMs(n)), [3000, 6000, 12000, 24000, 48000, 96000, 192000, 300000]);
  let starts = 0;
  engine._startBaileysSession = async () => { starts += 1; };
  engine._wantConnected = true;
  engine.status = "disconnected";
  assert.equal(engine._scheduleReconnect(), true);
  clearTimeout(engine._reconnectTimer); engine._reconnectTimer = null;
  assert.equal(engine._reconnectAttempt, 1);
  engine.setNetwork({ online: false });
  assert.equal(engine._scheduleReconnect(), false, "offline: no timer");
  assert.equal(engine._reconnectTimer, null);
  engine._reconnectAttempt = 6;
  const answer = engine.setNetwork({ online: true });
  assert.equal(answer.reconnecting, true);
  assert.equal(starts, 1);
  assert.equal(engine._reconnectAttempt, 0);
  // After a deliberate disconnect nothing reconnects.
  await engine.disconnect();
  engine.setNetwork({ online: false });
  engine.setNetwork({ online: true });
  assert.equal(starts, 1);
});

test("WhatsApp manager: a lost connection never changes whether the account is in use; each report is passed on", async () => {
  // As UserAccountService hands accounts out: copies that can't be changed.
  const said = [], events = [], account = Object.freeze({ id: "wa1", health: "connected" });
  const manager = new WhatsAppBridgeManager({
    io: { emit: (event, data) => events.push([event, data.connection]) },
    getService: async (name) => (name === "UserAccountService" ? { getAccount: () => account, setConnection: async (id, state) => { said.push(state); } } : null),
  });
  for (const status of ["disconnected", "disconnected", "logged_out"]) await manager._handleBridgeDisconnected("wa1", { status });
  assert.deepEqual(said, ["disconnected", "disconnected", "logged_out"]);
  assert.deepEqual(events, said.map((state) => ["online-accounts-changed", state]));
});

test("WhatsApp manager relays offline and online to every running bridge", async () => {
  const server = busServer(conn("unknown", 0));
  const manager = new WhatsAppBridgeManager(server);
  const calls = [];
  manager._bridges.set("wa1", { client: { call: async (method, params) => { calls.push([method, params.online]); return {}; } } });
  await manager.onServerStart();
  await tick(); await tick();
  server.say("unavailable", 1);
  server.say("available", 2);
  await tick();
  assert.deepEqual(calls, [["setNetwork", false], ["setNetwork", true]]);
  manager.online.stop();
});

// ── dynamic wallpaper ──

async function wallpaper(initial, home) {
  const store = { "wallpaper-state": structuredClone(initial) };
  const svc = new WallpaperService({
    io: { emit() {} },
    getService: async (name) => (name === "OSConfigurationService" ? {
      getSettings: async (key) => structuredClone(store[key] || {}),
      saveSettings: async (key, value) => { store[key] = structuredClone(value); },
    } : null),
  }, {});
  svc.getWallpapers = async () => ({});
  svc.setupTimerForTarget = async () => {};
  svc.online?.stop();
  return { svc, store, user: { username: "u", home } };
}

const dynamicState = { config: { type: "dynamic", value: "/assets/wallpaper.jpg", dynamicConfig: { source: "picsum" } }, resolved: "/assets/current-desktop-wallpaper.jpg", lastRotated: 1, picture: "https://old.example/pic.jpg" };

test("wallpaper: a sign-in page is never saved as the picture, and a failed download keeps the last one", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wp-offline-"));
  const realFetch = globalThis.fetch;
  try {
    const { svc, store, user } = await wallpaper(dynamicState, home);
    const cache = path.join(home, ".config", "desktop-config", "current-desktop-wallpaper.jpg");
    await mkdir(path.dirname(cache), { recursive: true });
    await writeFile(cache, "OLD-PICTURE");
    globalThis.fetch = async () => new Response("<html>Sign in to this network</html>", { status: 200, headers: { "content-type": "text/html" } });
    assert.equal(await svc.downloadAndCacheWallpaper("https://pic.test/next.jpg", cache), false);
    assert.equal(await readFile(cache, "utf8"), "OLD-PICTURE", "the cached picture is untouched");
    const before = structuredClone(store["wallpaper-state"]);
    const shown = await svc.rotateWallpaperForTarget("desktop", user, true);
    assert.equal(shown, "/assets/current-desktop-wallpaper.jpg", "never a remote URL");
    assert.deepEqual(store["wallpaper-state"], before, "nothing saved for a failed rotation");
    // A real picture is saved.
    globalThis.fetch = async () => new Response(new Uint8Array([0xff, 0xd8, 0xff]), { status: 200, headers: { "content-type": "image/jpeg" } });
    assert.equal(await svc.downloadAndCacheWallpaper("https://pic.test/next.jpg", cache), true);
    assert.deepEqual([...await readFile(cache)], [0xff, 0xd8, 0xff]);
    // A wallpaper source answering HTML is no picture either.
    globalThis.fetch = async () => new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } });
    assert.equal(await svc.fetchBing(), null);
  } finally {
    globalThis.fetch = realFetch;
    await rm(home, { recursive: true, force: true });
  }
});

test("wallpaper: an online rotation is skipped while offline and runs once when back", async () => {
  const { svc, store, user } = await wallpaper(dynamicState, "/home/u");
  let downloads = 0;
  svc.downloadAndCacheWallpaper = async () => { downloads += 1; return true; };
  svc.online = gateAt("unavailable");
  await svc.rotateWallpaperForTarget("desktop", user, true);
  assert.equal(downloads, 0);
  assert.equal(store["wallpaper-state"].lastRotated, 1);
  svc.online = gateAt("available");
  assert.equal(await svc.rotateSkipped(), 1);
  assert.equal(downloads, 1);
  assert.ok(store["wallpaper-state"].lastRotated > 1);
  assert.equal(await svc.rotateSkipped(), 0, "once");
});
