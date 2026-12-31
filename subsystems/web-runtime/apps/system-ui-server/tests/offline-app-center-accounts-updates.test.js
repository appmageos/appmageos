// App Center, Online Accounts health and the system update check behave honestly offline,
// behind a network sign-in page and when the portal is unreachable, and recover by themselves
// (First-Run Experience and Connectivity spec §2 rules 1-6, §4).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import AppCenterService from "../src/server/services/AppCenterService.js";
import AppStoreService from "../src/server/services/AppStoreService.js";
import UserAccountService from "../src/server/services/UserAccountService.js";
import OSUpdateService, { checkProblem } from "../src/server/services/OSUpdateService.js";
import { StoreSource } from "../src/server/services/app-center/StoreSource.js";
import { CONNECTIVITY_EVENT } from "../src/server/services/PlatformCapabilityService.js";
import { networkProblem } from "../src/server/helpers/network-problem.js";
import { setAvailabilitySource } from "../src/server/helpers/availability.js";
import { isExplicitRejection, providerAnswerError } from "../src/server/accounts/accountFailure.js";
import { accountProviderRegistry } from "../src/server/accounts/AccountProviderRegistry.js";
import GoogleProvider from "../src/server/accounts/providers/GoogleProvider.js";
import { CATALOG_NOTICE_WORDS } from "../../app-center/src/client/CatalogNetworkNotice.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const conn = (state, generation = 1, extra = {}) => ({ state, reason: `${state}-reason`, captivePortalUrl: null, clockSuspect: false, since: 1, generation, ...extra });

function appServerWith(connectivity) {
  const local = new EventEmitter();
  const sent = [];
  const platform = { getConnectivity: async () => connectivity.current };
  return {
    local, sent,
    io: { emit: (topic, data) => sent.push([topic, data]) },
    getEventManager: () => ({ local, fireLocal: (t, d) => local.emit(t, d) }),
    getService: async (name) => (name === "PlatformCapabilityService" ? platform : null),
  };
}

// ── App Center ──────────────────────────────────────────────────────────────────────────────

function appCenter(connectivity, cacheDir) {
  const center = Object.create(AppCenterService.prototype);
  center.appServer = appServerWith(connectivity);
  center.log = quiet;
  center.catalogCache = cacheDir;
  center.safeSubsystems = async () => [];
  center.loadCurationPolicy = async () => ({ defaultDecision: { appmage: "allow" }, entries: [] });
  // One portal-backed source, read through the shared managed-catalog path.
  center.providers.get("appmage").browse = async () => {
    const catalog = await center.loadManagedCatalog({ provider: "appmage", id: "main", url: "https://portal.invalid/public/app-center/v1/appmage.json" }, "appmage.json", 0);
    return catalog.apps;
  };
  return center;
}

function withFetch(impl, run) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (...args) => { calls.push(args[0]); return impl(...args); };
  return Promise.resolve().then(() => run(calls)).finally(() => { globalThis.fetch = original; });
}

const okCatalog = () => new Response(JSON.stringify({ apps: [{ id: "fresh", provider: "appmage", contentType: "app", available: true }] }), { status: 200 });

function cacheWithCopy() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ac-offline-"));
  fs.writeFileSync(path.join(dir, "appmage-main-r1.json"), JSON.stringify({ apps: [{ id: "saved", provider: "appmage", contentType: "app", available: true }] }));
  return dir;
}

test("App Center offline: the saved copy answers, marked, without trying the network", async () => {
  const connectivity = { current: conn("unavailable") };
  const center = appCenter(connectivity, cacheWithCopy());
  await withFetch(okCatalog, async (calls) => {
    const result = await center.browse({ provider: "appmage" });
    assert.deepEqual(result.apps.map((app) => app.id), ["saved"]);
    assert.equal(result.savedCopy, true);
    assert.equal(result.problem, "offline");
    assert.equal(calls.length, 0, "offline: no request is started (rule 1)");
  });
});

test("a saved catalogue dated ahead of the clock is not taken for fresh for as long as the clock is behind", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ac-ahead-"));
  const center = appCenter({ current: conn("full") }, dir);
  const file = path.join(dir, "x.json");
  const day = 24 * 60 * 60;
  for (const [ahead, maxAge, text] of [[5, 0, "new"], [400 * day, day * 1000, "new"], [-60, day * 1000, "saved"]]) {
    fs.writeFileSync(file, "saved");
    fs.utimesSync(file, Date.now() / 1000 + ahead, Date.now() / 1000 + ahead);
    await withFetch(async () => new Response("new"), async () => assert.equal(await center.fetchCatalogText("x.json", "https://portal.invalid/x", maxAge), text, `${ahead} s`));
  }
});

test("App Center offline with nothing saved: one translated sentence, no address, no raw error", async () => {
  const connectivity = { current: conn("unavailable") };
  const center = appCenter(connectivity, fs.mkdtempSync(path.join(os.tmpdir(), "ac-empty-")));
  await withFetch(okCatalog, async () => {
    const all = await center.browse({});
    assert.equal(all.problem, "offline");
    assert.ok(all.providerErrors.length > 0);
    await assert.rejects(center.browse({ provider: "appmage" }), (error) => {
      assert.equal(error.code, "CATALOG_UNREACHABLE");
      assert.equal(error.message, CATALOG_NOTICE_WORDS.offline, "the server and the client say the same sentence");
      assert.doesNotMatch(error.message, /https?:|portal\.invalid|AppMage Account/u);
      return true;
    });
  });
});

test("App Center behind a network sign-in page says so, not 'couldn't reach your account'", async () => {
  const connectivity = { current: conn("blocked", 1, { captivePortalUrl: "http://login.example/" }) };
  const center = appCenter(connectivity, fs.mkdtempSync(path.join(os.tmpdir(), "ac-captive-")));
  await withFetch(okCatalog, async (calls) => {
    await assert.rejects(center.browse({ provider: "appmage" }), (error) => error.message === CATALOG_NOTICE_WORDS["network-sign-in"]);
    assert.equal(calls.length, 0);
  });
});

test("App Center with the portal unreachable while online: saved copy plus portal-unreachable", async () => {
  const connectivity = { current: conn("degraded") };
  const center = appCenter(connectivity, cacheWithCopy());
  // An old cache file is not fresh (maxAge 0), so the portal is asked and does not answer.
  await withFetch(async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }); }, async (calls) => {
    const result = await center.browse({ provider: "appmage" });
    assert.equal(calls.length, 1);
    assert.deepEqual(result.apps.map((app) => app.id), ["saved"]);
    assert.equal(result.savedCopy, true);
    assert.equal(result.problem, "portal-unreachable");
  });
});

test("App Center recovers: back online the catalog is fresh and carries no notice", async () => {
  const connectivity = { current: conn("unavailable") };
  const center = appCenter(connectivity, cacheWithCopy());
  await withFetch(okCatalog, async (calls) => {
    assert.equal((await center.browse({ provider: "appmage" })).problem, "offline");
    connectivity.current = conn("available", 2);
    const result = await center.browse({ provider: "appmage" });
    assert.equal(calls.length, 1);
    assert.deepEqual(result.apps.map((app) => app.id), ["fresh"]);
    assert.equal(result.problem, undefined);
    assert.equal(result.savedCopy, undefined);
  });
});

test("App Center refuses install and update offline with the resolver's words; removal stays local", async () => {
  const center = Object.create(AppCenterService.prototype);
  center.log = quiet;
  const runs = [];
  const source = center.providers.get("appmage");
  source.run = async (operation) => { runs.push(operation); return { taskId: "t" }; };
  center.assertCatalogAllowed = async () => {};
  setAvailabilitySource({ connectivity: async () => conn("unavailable"), state: async () => null });
  try {
    await assert.rejects(center.mutate("install", "appmage", "org.example.App"), (error) => error.code === "NOT_AVAILABLE_HERE" && error.reason === "offline");
    await assert.rejects(center.mutate("update", "appmage", "org.example.App"), (error) => error.code === "NOT_AVAILABLE_HERE");
    await center.mutate("uninstall", "appmage", "org.example.App");
    setAvailabilitySource({ connectivity: async () => conn("blocked", 2, { captivePortalUrl: "http://login.example/" }), state: async () => null });
    await assert.rejects(center.mutate("install", "appmage", "org.example.App"), (error) => error.reason === "network-sign-in");
    setAvailabilitySource({ connectivity: async () => conn("available", 3), state: async () => null });
    await center.mutate("install", "appmage", "org.example.App");
  } finally {
    setAvailabilitySource(null);
  }
  assert.deepEqual(runs, ["uninstall", "install"]);
});

// ── Store catalog: a saved copy on disk for browsing ─────────────────────────────────────────

function store(connectivity, feed) {
  const service = Object.create(AppStoreService.prototype);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "store-copy-"));
  service.appServer = appServerWith(connectivity);
  service.log = quiet;
  service.catalogCache = null;
  service.dataHome = async () => home;
  service.installed = async () => ({});
  service.portal = () => ({ feed });
  return service;
}

const storeCatalog = { apps: [{ id: "a.b", kind: "app", name: "Saved", latest: { version: "1.0" } }] };

test("Store catalog: a good answer is kept on disk and answers, marked, offline and when the store is down", async () => {
  const connectivity = { current: conn("available") };
  let feeds = 0;
  let fail = null;
  const service = store(connectivity, async () => { feeds += 1; if (fail) throw fail; return storeCatalog; });
  assert.equal((await service.search({ savedCopy: true })).savedCopy, undefined);
  service.catalogCache = null;
  connectivity.current = conn("unavailable", 2);
  const offline = await service.search({ savedCopy: true });
  assert.equal(offline.savedCopy, true);
  assert.equal(offline.apps[0].name, "Saved");
  assert.equal(feeds, 1, "offline: the store is not asked");
  connectivity.current = conn("available", 3);
  fail = Object.assign(new Error("The AppMageOS store could not be reached (fetch failed)."), { code: "STORE_UNREACHABLE" });
  assert.equal((await service.search({ savedCopy: true })).savedCopy, true);
  // Installing never uses a saved copy.
  await assert.rejects(service.catalog({ refresh: true }), (error) => error.code === "STORE_UNREACHABLE");
});

test("StoreSource notes a saved copy and a store that did not answer for App Center's notice", async () => {
  const notes = [];
  const center = { noteCatalogFallback: (value) => notes.push(value || {}), log: quiet, appServer: { getService: async () => storeService } };
  let storeService = { search: async () => ({ apps: [], savedCopy: true }) };
  const source = Object.create(StoreSource.prototype);
  source.center = center;
  await source.browse("");
  storeService = { search: async () => { throw Object.assign(new Error("down"), { code: "STORE_UNREACHABLE" }); } };
  const rows = await source.browse("");
  assert.ok(rows._providerError);
  assert.deepEqual(notes, [{ savedCopy: true }, {}]);
});

// ── Online Accounts health ──────────────────────────────────────────────────────────────────

test("an explicit rejection is told apart from no answer", () => {
  assert.equal(isExplicitRejection(providerAnswerError(400, { error: "invalid_grant", error_description: "Token has been expired or revoked." })), true);
  assert.equal(isExplicitRejection(providerAnswerError(401, {})), true);
  assert.equal(isExplicitRejection(new Error("No Google refresh token available")), true);
  assert.equal(isExplicitRejection(Object.assign(new Error("Authentication failed (401/403)"), { status: 403 })), true);
  assert.equal(isExplicitRejection(Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } })), false);
  assert.equal(isExplicitRejection(Object.assign(new Error("Request timed out"), { name: "TimeoutError" })), false);
  assert.equal(isExplicitRejection(new Error("Invalid response: <html><title>Wi-Fi login</title>")), false, "a network sign-in page");
  assert.equal(isExplicitRejection(providerAnswerError(503, { error: "temporarily_unavailable" })), false);
  assert.equal(isExplicitRejection(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })), false);
});

function accountsWith(connectivity, provider, health = "connected") {
  const appServer = appServerWith(connectivity);
  const accounts = new UserAccountService(appServer);
  accounts.log = quiet;
  accounts._accounts.set("acc", { id: "acc", providerId: provider.id, health, paused: false, statusMessage: health === "action_required" ? "OAuth token refresh required" : null });
  accounts._saveAccounts = async () => {};
  accounts.getCredentials = async () => ({ accessToken: "x", refreshToken: "r", expiresAt: Date.now() + 1000 });
  accounts.storeCredentials = async () => {};
  return { accounts, appServer };
}

function withProvider(provider, run) {
  const original = accountProviderRegistry.getProvider;
  accountProviderRegistry.getProvider = (id) => (id === provider.id ? provider : original.call(accountProviderRegistry, id));
  return Promise.resolve().then(run).finally(() => { accountProviderRegistry.getProvider = original; });
}

test("a token refresh that gets no answer leaves the account as it is; only a rejection marks it", async () => {
  const connectivity = { current: conn("available") };
  let failure = null;
  const provider = { id: "test-oauth", authMode: "oauth2", refreshToken: async (_a, creds) => { if (failure) throw failure; return { ...creds, expiresAt: Date.now() + 3600_000 }; } };
  await withProvider(provider, async () => {
    const { accounts } = accountsWith(connectivity, provider);
    for (const noAnswer of [
      Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } }),
      Object.assign(new Error("Request timed out"), { name: "TimeoutError", code: "ETIMEDOUT" }),
      new Error("Invalid response: <html>sign in to the hotel Wi-Fi</html>"),
      providerAnswerError(503, { error: "temporarily_unavailable" }),
    ]) {
      failure = noAnswer;
      await accounts.reconcileTokenExpiries();
      assert.equal(accounts._accounts.get("acc").health, "connected", `kept on: ${noAnswer.message}`);
    }
    failure = providerAnswerError(400, { error: "invalid_grant", error_description: "Token has been expired or revoked." });
    await accounts.reconcileTokenExpiries();
    assert.equal(accounts._accounts.get("acc").health, "action_required");
    // The provider accepts it again (signed in again elsewhere, a clock fixed): the mark goes.
    failure = null;
    await accounts.reconcileTokenExpiries();
    assert.equal(accounts._accounts.get("acc").health, "connected");
    assert.equal(accounts._accounts.get("acc").statusMessage, null);
  });
});

test("testing an account offline, behind a sign-in page or with no answer says which, and keeps it", async () => {
  const connectivity = { current: conn("unavailable") };
  let verify = async () => ({ healthy: true, status: "connected", services: {} });
  const provider = { id: "test-verify", verifyConnection: (...args) => verify(...args) };
  await withProvider(provider, async () => {
    const { accounts } = accountsWith(connectivity, provider, "action_required");
    accounts._networkState = "available";
    assert.equal((await accounts.testConnection("acc")).status, "offline");
    connectivity.current = conn("blocked", 2);
    assert.equal((await accounts.testConnection("acc")).status, "network-sign-in");
    assert.equal(accounts._accounts.get("acc").health, "action_required", "not touched while offline");

    connectivity.current = conn("available", 3);
    verify = async () => { throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }); };
    const unreachable = await accounts.testConnection("acc");
    assert.equal(unreachable.status, "portal-unreachable");
    assert.equal(accounts._accounts.get("acc").health, "action_required", "no answer changes nothing");

    verify = async () => ({ healthy: true, status: "connected", services: {} });
    assert.equal((await accounts.testConnection("acc")).healthy, true);
    assert.equal(accounts._accounts.get("acc").health, "connected", "a good answer resets it");

    verify = async () => { throw providerAnswerError(401, { error: "invalid_token" }); };
    assert.equal((await accounts.testConnection("acc")).status, "action_required");
    assert.equal(accounts._accounts.get("acc").health, "action_required");
  });
});

test("Google: a refresh that gets no answer is thrown to the caller, not reported as action_required", async () => {
  const google = new GoogleProvider();
  google._httpGet = async () => { throw providerAnswerError(401, { error: "invalid_token" }); };
  google._httpPost = async () => { throw Object.assign(new Error("getaddrinfo ENOTFOUND oauth2.googleapis.com"), { code: "ENOTFOUND" }); };
  await assert.rejects(google.verifyConnection({ id: "g" }, { accessToken: "a", refreshToken: "r" }), (error) => error.code === "ENOTFOUND");
  google._httpPost = async () => { throw providerAnswerError(400, { error: "invalid_grant", error_description: "Token has been expired or revoked." }); };
  const rejected = await google.verifyConnection({ id: "g" }, { accessToken: "a", refreshToken: "r" });
  assert.equal(rejected.status, "action_required");
});

test("accounts marked offline come back by themselves on reconnect", async () => {
  const connectivity = { current: conn("unavailable") };
  const provider = { id: "test-x" };
  const { accounts, appServer } = accountsWith(connectivity, provider);
  let reconciled = 0;
  accounts.reconcileTokenExpiries = async () => { reconciled += 1; };
  accounts._subscribePlatformCapabilities();
  await new Promise((resolve) => setImmediate(resolve));
  appServer.local.emit(CONNECTIVITY_EVENT, conn("unavailable", 2));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(accounts._accounts.get("acc").health, "offline");
  appServer.local.emit(CONNECTIVITY_EVENT, conn("available", 3));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(accounts._accounts.get("acc").health, "connected");
  assert.equal(reconciled, 1, "a refresh round once on reconnect");
  accounts._unsubscribePlatformCapabilities();
});

// ── System update check ─────────────────────────────────────────────────────────────────────

function updates(connectivity, rootctl) {
  const service = Object.create(OSUpdateService.prototype);
  service.appServer = appServerWith(connectivity);
  service.log = quiet;
  service._checkProblem = null;
  service._lastNotifiedFor = null;
  service._rootctl = rootctl;
  service._reactTo = async () => {};
  return service;
}

test("the update check offline or behind a sign-in page does not start and ends with the reason", async () => {
  const connectivity = { current: conn("unavailable") };
  const calls = [];
  const service = updates(connectivity, async (args) => { calls.push(args[0]); return { state: "IDLE" }; });
  const offline = await service.checkNow();
  assert.equal(offline.checkProblem, "offline");
  assert.equal(offline.state, "IDLE");
  assert.deepEqual(calls, ["system-update-status"], "the check itself was not started");
  connectivity.current = conn("blocked", 2);
  assert.equal((await service.checkNow()).checkProblem, "network-sign-in");
  assert.equal((await service.getStatus()).checkProblem, "network-sign-in", "the panel reads it back");
});

test("an update check that fails always ends, with a code and never raw text", async () => {
  const connectivity = { current: conn("available") };
  const fail = (stderr) => Object.assign(new Error("Command failed: appmage-rootctl system-update-check"), { stderr });
  let checkError = fail("update-check:unreachable\n");
  const service = updates(connectivity, async (args) => {
    if (args[0] === "system-update-check") throw checkError;
    return { state: "IDLE", lastCheckError: "unreachable" };
  });
  const unreachable = await service.checkNow();
  assert.equal(unreachable.state, "IDLE");
  assert.equal(unreachable.checkProblem, "portal-unreachable");
  checkError = Object.assign(new Error("killed"), { killed: true, signal: "SIGTERM" });
  assert.equal((await service.checkNow()).checkProblem, "portal-unreachable", "a check past its deadline ends too");
  checkError = fail("update-check:verify\n");
  assert.equal((await service.checkNow()).checkProblem, "verify");
  connectivity.current = conn("blocked", 2);
  assert.equal((await service.checkNow()).checkProblem, "network-sign-in", "a sign-in page answering is not 'corrupt'");
  assert.equal(checkProblem("stale", conn("available")), "stale");
  assert.equal(checkProblem("something-new", conn("available")), "failed");
});

test("a later successful check clears the problem; a network failure rechecks once on reconnect", async () => {
  const connectivity = { current: conn("unavailable") };
  let status = { state: "IDLE" };
  const checks = [];
  const service = updates(connectivity, async (args) => {
    if (args[0] === "system-update-check") { checks.push(1); return { state: "IDLE", lastCheckedAt: Date.now() + 10 }; }
    return status;
  });
  await service.checkNow();
  assert.equal(service._checkProblem.code, "offline");
  connectivity.current = conn("available", 2);
  await service._recheckAfterReconnect();
  assert.equal(checks.length, 1);
  assert.equal(service._checkProblem, null);
  await service._recheckAfterReconnect();
  assert.equal(checks.length, 1, "nothing left to recheck");
  service._checkProblem = { code: "offline", at: 5 };
  status = { state: "IDLE", lastCheckedAt: 10 };
  assert.equal((await service.getStatus()).checkProblem, undefined, "Root1's later check replaces it");
});

test("networkProblem reads the signal: unknown is never offline", () => {
  assert.equal(networkProblem(conn("unavailable")), "offline");
  assert.equal(networkProblem(conn("blocked")), "network-sign-in");
  assert.equal(networkProblem(conn("degraded")), "portal-unreachable");
  assert.equal(networkProblem(conn("unknown")), "portal-unreachable");
  assert.equal(networkProblem(null), "portal-unreachable");
});
