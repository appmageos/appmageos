// Online accounts say what really happened: a sign-in has an end (time limit, cancel, failure) and carries codes only,
// Sync syncs, and what could not be saved is not shown as done. Spec: settings-app.md, "Online Accounts:
// what a button answers".
import { test } from "node:test";
import assert from "node:assert/strict";
import UserAccountService from "../src/server/services/UserAccountService.js";
import { accountProviderRegistry } from "../src/server/accounts/AccountProviderRegistry.js";
import { fakeMicrosoft } from "./helpers/fake-microsoft.js";

const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const until = async (seen) => { for (let i = 0; i < 200 && !seen(); i += 1) await pause(10); assert.ok(seen()); };

async function signingIn(run) {
  const ms = await fakeMicrosoft(), provider = accountProviderRegistry.getProvider("microsoft"), { clientId, loginUrl, graphUrl } = provider;
  ms.connect(provider);
  const events = [], service = new UserAccountService({ isTestEnvironment: true, io: { emit: (name, data) => events.push([name, data]) }, getService: async () => null });
  try { await run({ service, ms, failures: () => events.filter(([name]) => name === "account:oauth-failed").map(([, data]) => data) }); }
  finally { Object.assign(provider, { clientId, loginUrl, graphUrl }); await service.onServerStop(); await ms.close(); }
}

test("a sign-in nobody finishes ends by itself, and the window is told", () => signingIn(async ({ service, failures }) => {
  service.signInTtlMs = 30;
  const { state } = await service.startOAuthFlow({ providerId: "microsoft" });
  assert.equal(service.checkOAuthFlow(state).status, "waiting");
  await pause(120);
  assert.equal(service.checkOAuthFlow(state).status, "expired");
  assert.deepEqual(failures(), [{ state, status: "expired", code: "expired" }]);
  assert.equal(service._loopbackServer, null, "nothing listens any more");
  await assert.rejects(service.completeOAuthFlow({ state, code: "c" }), { code: "expired" });
}));

test("one sign-in that expires leaves another one waiting", () => signingIn(async ({ service }) => {
  service.signInTtlMs = 30;
  const first = await service.startOAuthFlow({ providerId: "microsoft" });
  service.signInTtlMs = 5000;
  const second = await service.startOAuthFlow({ providerId: "microsoft" });
  await pause(120);
  assert.deepEqual([service.checkOAuthFlow(first.state).status, service.checkOAuthFlow(second.state).status], ["expired", "waiting"]);
  assert.ok(service._loopbackServer);
}));

test("a cancelled sign-in is over; also when the provider is just answering", () => signingIn(async ({ service, ms, failures }) => {
  const waiting = await service.startOAuthFlow({ providerId: "microsoft" });
  assert.deepEqual(service.cancelOAuthFlow(waiting.state), { cancelled: true });
  assert.equal(service.checkOAuthFlow(waiting.state).status, "cancelled");
  assert.equal(service._loopbackServer, null);

  let answer, asked = false;
  ms.route("GET", /^me$/u, () => { asked = true; return new Promise((resolve) => { answer = () => resolve({ json: ms.me }); }); });
  const { state, authUrl } = await service.startOAuthFlow({ providerId: "microsoft" });
  ms.scope = new URL(authUrl).searchParams.get("scope");
  const finishing = service.completeOAuthFlow({ state, code: "c" }).then(() => "added", (error) => error.code);
  await until(() => asked);
  service.cancelOAuthFlow(state);
  answer();
  assert.equal(await finishing, "failed");
  assert.equal(service.checkOAuthFlow(state).status, "cancelled");
  assert.equal(service.listAccounts().length, 0);
  assert.deepEqual(failures(), [], "whoever cancelled it is not told that it failed");
}));

test("a failed sign-in carries a code, never the provider's words", () => signingIn(async ({ service, ms, failures }) => {
  const outcome = async (payload, before = async () => {}) => {
    const { state } = await service.startOAuthFlow({ providerId: "microsoft" });
    await before();
    const error = await service.completeOAuthFlow({ state, code: "c", ...payload }).then(() => null, (e) => e);
    assert.doesNotMatch(JSON.stringify([error.message, service.checkOAuthFlow(state), failures()]), /AADSTS|words of the provider/u);
    assert.equal(service.checkOAuthFlow(state).status, "failed");
    return [error.code, service.checkOAuthFlow(state).code, failures().at(-1).code];
  };
  assert.deepEqual(await outcome({ error: "access_denied" }), ["denied", "denied", "denied"]);
  for (const error of ["consent_required", "interaction_required"]) assert.deepEqual(await outcome({ error }), ["denied", "denied", "denied"], error);
  assert.deepEqual(await outcome({}, () => { ms.next({ method: "POST", status: 400, json: { error: "consent_required", error_description: "AADSTS90094: words of the provider" } }); }), ["denied", "denied", "denied"]);
  assert.deepEqual(await outcome({ error: "words of the provider" }), ["failed", "failed", "failed"]);
  assert.deepEqual(await outcome({}, () => { ms.next({ method: "POST", status: 400, json: { error: "AADSTS700016" } }); }), ["failed", "failed", "failed"]);
  assert.deepEqual(await outcome({}, () => ms.down()), ["portal-unreachable", "portal-unreachable", "portal-unreachable"]);
}));

test("a CLI sign-in nobody finishes ends by itself and leaves no profile", async () => {
  const removed = [];
  const runtime = { ensureRuntimeInstalled: async () => {}, getOrCreateAdapter: async () => ({ startAuthSession: async () => ({}) }),
    getAdapter: () => ({ verifyAuth: async () => ({ authenticated: false }) }), removeProfile: async (...args) => { removed.push(args); } };
  const service = new UserAccountService({ isTestEnvironment: true, io: { emit() {} }, getService: async (name) => (name === "CliRuntimeManager" ? runtime : null) });
  service.signInTtlMs = 30;
  const { onboardingId } = await service.startCliOnboarding({ providerId: "claude-code" });
  assert.equal((await service.checkCliOnboarding(onboardingId)).status, "authenticating");
  await pause(120);
  assert.equal((await service.checkCliOnboarding(onboardingId)).status, "expired");
  assert.deepEqual(removed, [["claude-code", onboardingId]]);
});

/** An account service with one account and stand-ins for the services that sync. */
function syncing({ providerId = "google", mail = { success: true }, contacts = { success: true }, calendar = true, ...account } = {}) {
  const asked = [], answer = (name, value) => async (...args) => { asked.push([name, ...args]); if (value instanceof Error) throw value; return value; };
  const services = { UnifiedMailService: { syncNow: answer("mail", mail) }, UnifiedContactsService: { syncSource: answer("contacts", contacts) },
    UnifiedCalendarService: { syncAllAccounts: answer("calendar", { ok: calendar, accounts: [{ accountId: "a", ok: calendar }, { accountId: "other", ok: !calendar }] }) } };
  const service = new UserAccountService({ isTestEnvironment: true, io: { emit() {} }, getService: async (name) => services[name] || null });
  service._accounts.set("a", { id: "a", providerId, label: "A", scope: "device", config: {}, services: Object.fromEntries(["mail", "contacts", "calendar"].map((name) => [name, { enabled: true }])), ...account });
  service._saveAccounts = async () => {};
  return { service, asked, account: () => service._accounts.get("a") };
}

test("Sync asks mail, contacts and calendars, and keeps the time only when all of them were synced", async () => {
  const all = syncing();
  const done = await all.service.syncNow("a");
  assert.deepEqual([done.success, done.services], [true, { mail: "done", contacts: "done", calendar: "done" }]);
  assert.deepEqual(all.asked.map(([name]) => name).sort(), ["calendar", "contacts", "mail"]);
  assert.equal(all.account().lastSyncTime, done.timestamp);

  for (const [broken, services] of [
    [{ mail: { success: false } }, { mail: "failed", contacts: "done", calendar: "done" }],
    [{ contacts: new Error("secret words") }, { mail: "done", contacts: "failed", calendar: "done" }],
    [{ calendar: false }, { mail: "done", contacts: "done", calendar: "failed" }],
  ]) {
    const some = syncing(broken), result = await some.service.syncNow("a");
    assert.deepEqual(result, { success: false, reason: "failed", services });
    assert.equal(some.account().lastSyncTime, undefined);
  }
  const running = syncing({ mail: { success: true, status: "running" } });
  assert.equal((await running.service.syncNow("a")).status, "running");
  assert.equal(running.account().lastSyncTime, undefined, "still going on is not synced yet");
});

test("Sync leaves out what is off, and says when there is nothing to do", async () => {
  const off = syncing({ services: { mail: { enabled: true }, contacts: { enabled: false }, calendar: { enabled: true } } });
  assert.deepEqual((await off.service.syncNow("a")).services, { mail: "done", calendar: "done" });
  assert.deepEqual((await off.service.syncNow("a", "mail")).services, { mail: "done" });
  for (const [given, reason] of [[{ paused: true }, "paused"], [{ providerId: "openai" }, "nothing"], [{ providerId: "whatsapp" }, "nothing"]]) {
    const { service, asked } = syncing(given);
    assert.deepEqual(await service.syncNow("a"), { success: false, reason, services: {} });
    assert.deepEqual(asked, [], reason);
  }
  for (const [state, reason] of [["unavailable", "offline"], ["blocked", "network-sign-in"]]) {
    const { service, asked } = syncing();
    service._networkState = state;
    assert.equal((await service.syncNow("a")).reason, reason);
    assert.deepEqual(asked, []);
  }
});

test("a sync that takes longer than a person waits is answered as still running", async () => {
  const { syncAccountNow } = await import("../src/server/accounts/AccountSyncNow.js");
  const result = await syncAccountNow({ account: { id: "a", services: {} }, provider: accountProviderRegistry.getProvider("google"), only: "mail", patienceMs: 20,
    appServer: { getService: async () => ({ syncNow: () => new Promise(() => {}) }) } });
  assert.deepEqual(result, { success: true, status: "running", services: { mail: "running" } });
});

test("a pause that could not be saved is not shown as paused", async () => {
  const { service, account } = syncing();
  service._saveAccounts = async () => { throw new Error("disk full"); };
  await assert.rejects(service.updateAccount({ accountId: "a", paused: true, isElevated: true }), /disk full/u);
  assert.notEqual(account().paused, true);
});

test("Sync refuses an account of another person", async () => {
  const { service, asked } = syncing({ scope: "user", ownerId: "user:somebody-else", assignedUid: 4242 });
  await assert.rejects(service.syncNow("a"), /Account not found/u);
  assert.deepEqual(asked, []);
});

test("a cancel that comes while the account is being saved says that it is too late", () => signingIn(async ({ service, ms }) => {
  const { state, authUrl } = await service.startOAuthFlow({ providerId: "microsoft" });
  ms.scope = new URL(authUrl).searchParams.get("scope");
  const add = service.addAccount.bind(service);
  let cancelled;
  service.addAccount = async (payload) => { cancelled = service.cancelOAuthFlow(state); return add(payload); };
  await service.completeOAuthFlow({ state, code: "c" });
  assert.deepEqual(cancelled, { cancelled: false });
  assert.equal(service.checkOAuthFlow(state).status, "completed");
  assert.equal(service.listAccounts().length, 1);
  assert.deepEqual(service.cancelOAuthFlow(state), { cancelled: false }, "nor afterwards");
}));

test("a CLI sign-in that is being saved keeps its profile, also when it is cancelled then", async () => {
  const removed = [], adapter = { startAuthSession: async () => ({}), verifyAuth: async () => ({ authenticated: true }) };
  const runtime = { ensureRuntimeInstalled: async () => {}, getOrCreateAdapter: async () => adapter, getAdapter: () => adapter, removeProfile: async (...args) => { removed.push(args); } };
  const service = new UserAccountService({ isTestEnvironment: true, io: { emit() {} }, getService: async (name) => (name === "CliRuntimeManager" ? runtime : null) });
  const { onboardingId } = await service.startCliOnboarding({ providerId: "claude-code" });
  let cancelled;
  service.addAccount = async ({ id }) => { cancelled = await service.cancelCliOnboarding(id); service._accounts.set(id, { id }); return { id }; };
  await service.completeCliOnboarding(onboardingId);
  assert.equal(cancelled.cancelled, false);
  assert.equal((await service.cancelCliOnboarding(onboardingId)).cancelled, false, "nor afterwards");
  assert.deepEqual(removed, []);
  // One whose saving failed can be cancelled again.
  const again = await service.startCliOnboarding({ providerId: "claude-code" });
  service.addAccount = async () => { throw new Error("disk full"); };
  await assert.rejects(service.completeCliOnboarding(again.onboardingId), /disk full/u);
  assert.equal((await service.cancelCliOnboarding(again.onboardingId)).cancelled, true);
  assert.equal(removed.length, 1);
});

test("a change that could not be saved takes back only itself", async () => {
  const { service, account } = syncing({ config: { kept: 1 }, health: "connected" }), held = account();
  service._saveAccounts = async () => { held.connection = { state: "disconnected" }; held.health = "offline"; throw new Error("disk full"); };
  await assert.rejects(service.updateAccount({ accountId: "a", label: "B", paused: true, services: { mail: { enabled: false } }, config: { kept: 2, added: 3 }, isElevated: true }), /disk full/u);
  assert.equal(account(), held, "whoever holds the account goes on with the same one");
  assert.deepEqual([held.label, "paused" in held, held.services.mail.enabled, held.config], ["A", false, true, { kept: 1 }]);
  assert.deepEqual([held.health, held.connection], ["offline", { state: "disconnected" }], "what another call changed stays");
});

test("Sync right after Resume waits for the calendar's next round when the one going on began without the account", async () => {
  const { service } = syncing(), rounds = [{ coalesced: true, accounts: [{ accountId: "other", ok: true }] }, { coalesced: false, accounts: [{ accountId: "a", ok: true }] }];
  const others = service.appServer.getService;
  service.appServer.getService = async (name) => (name === "UnifiedCalendarService" ? { syncAllAccounts: async () => rounds.shift() } : others(name));
  assert.deepEqual((await service.syncNow("a", "calendar")).services, { calendar: "done" });
  assert.equal(rounds.length, 0);
});
