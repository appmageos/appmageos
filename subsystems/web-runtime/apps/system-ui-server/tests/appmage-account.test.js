// Adding the AppMage account from Online Accounts with OAuth 2.1 + PKCE (RFC 8252
// loopback redirect), joining this computer in the same exchange without a joining key, refresh
// rotation, sign-out, and no token ever in a log line or an RPC result.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import AppMageAccountService, { CLIENT_ID } from "../src/server/services/AppMageAccountService.js";
import { memoryStore } from "../src/server/creations/PublisherKeys.js";
import { memoryLogins } from "../src/server/services/appmage-account-logins.js";

const BASE = "http://portal.test:4035";

const linkedDir = await mkdtemp(path.join(os.tmpdir(), "linked-logins-"));
after(() => rm(linkedDir, { recursive: true, force: true }));

function harness({ machine = { requested: true, joined: true }, enrolled = false, accounts = null } = {}) {
  const lines = [];
  const capture = (level) => (...args) => lines.push(`${level} ${args.map(String).join(" ")}`);
  const attached = [];
  const detached = [];
  const supernet = {
    enrolled, subscriptionId: enrolled ? "s1" : null, machineId: enrolled ? "m1" : null,
    async getPortalUrl() { return BASE; },
    async getStatus() { return { enrolled: this.enrolled, machineId: this.enrolled ? this.machineId : null, subscriptionId: this.enrolled ? this.subscriptionId : null }; },
    async attachWithEnrollment(cfg, base) { attached.push({ cfg, base }); this.enrolled = true; this.subscriptionId = cfg.subscriptionId || "s1"; this.machineId = cfg.machineId; },
    async detach(options = {}) { detached.push(options); this.enrolled = false; this.subscriptionId = null; this.machineId = null; return { ok: true, problems: [] }; },
    // An older portal by default: no leave from the computer itself, so the sign-in releases it.
    leaveOutcome: { ok: false, reason: "unsupported" },
    leaves: 0,
    async leavePortal() { this.leaves += 1; return this.leaveOutcome; },
  };
  const calls = [];
  let refreshCounter = 0;
  const portal = { revoked: [], ended: false, released: [] };
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const form = init.body && init.headers["content-type"]?.includes("urlencoded") ? Object.fromEntries(new URLSearchParams(init.body)) : JSON.parse(init.body || "{}");
    calls.push({ path: u.pathname, form, headers: init.headers });
    const json = (status, body) => ({ ok: status < 300, status, json: async () => body });
    if (u.pathname === "/public/oauth/token" && form.grant_type === "authorization_code") {
      // `accounts`: one sign-in after another, each from its own login (several logins).
      const next = accounts?.shift();
      if (next) return json(200, { access_token: `ACCESS-${next.tag}-secret`, token_type: "Bearer", expires_in: 3600, refresh_token: `REFRESH-${next.tag}-secret`, scope: next.scope || "account store ai sync", account: next.account, machine: next.machine || { joined: false, requested: false } });
      return json(200, {
        access_token: "ACCESS-1-secret", token_type: "Bearer", expires_in: 3600, refresh_token: "REFRESH-1-secret", scope: "account store ai machine:join",
        account: { email: "owner@example.com", name: "Owner", subscriptionId: "s1", userId: "u-owner" },
        machine: machine.joined ? { joined: true, requested: true, enrollment: { ok: true, machineId: "m9", agentToken: "AGENT-secret", subscriptionId: "s1" } } : { joined: false, ...machine },
      });
    }
    if (u.pathname === "/public/oauth/token" && form.grant_type === "refresh_token") {
      if (portal.ended) return json(400, { error: "invalid_grant", error_description: "This sign-in was ended." });
      refreshCounter += 1;
      return json(200, { access_token: `ACCESS-r${refreshCounter}-secret`, expires_in: 3600, refresh_token: `REFRESH-r${refreshCounter}-secret`, scope: "account store ai" });
    }
    if (u.pathname === "/public/oauth/revoke") { portal.revoked.push(form.token); return json(200, {}); }
    if (u.pathname === "/rpc" && form.method === "MachineRpc.release") { portal.released.push({ machineId: form.params.machineId, token: init.headers["x-session-token"] }); return json(200, { result: { ok: true, released: true } }); }
    if (u.pathname === "/rpc") return json(200, { result: { name: "Free", machines: { used: 1, max: 2 } } });
    return json(404, {});
  };
  const service = new AppMageAccountService({ io: { emit() {} }, getService: async (n) => (n === "OSSupernet" ? supernet : null) }, {});
  service.log = { info: capture("info"), warn: capture("warn"), error: capture("error"), debug: capture("debug") };
  service.fetchImpl = fetchImpl;
  service.storeOverride = memoryLogins();
  service.linkedLoginsDir = linkedDir;
  const opened = [];
  service.openUrlOverride = async (url) => { opened.push(url); };
  return { service, supernet, attached, detached, calls, opened, lines, portal };
}

/** Plays the browser: the portal redirects to the loopback address with a code (or an error). */
async function browserReturns(opened, params) {
  const auth = new URL(opened.at(-1));
  const redirect = new URL(auth.searchParams.get("redirect_uri"));
  for (const [k, v] of Object.entries({ state: auth.searchParams.get("state"), ...params })) if (v !== undefined) redirect.searchParams.set(k, v);
  const res = await fetch(redirect);
  return { status: res.status, text: await res.text(), auth };
}

const assertNoSecrets = (value, label) => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  for (const s of ["ACCESS-", "REFRESH-", "AGENT-secret", "verifier"]) assert.ok(!text.includes(s), `${label} leaks ${s}`);
};

test("sign-in opens the portal with PKCE S256, a loopback redirect and state; joining enrols with no key", async () => {
  const { service, attached, calls, opened, lines } = harness();
  const started = await service.startSignIn({ join: true });
  assert.equal(started.joinRequested, true);
  const auth = new URL(opened[0]);
  assert.equal(auth.origin + auth.pathname, `${BASE}/public/oauth/authorize`);
  assert.equal(auth.searchParams.get("client_id"), CLIENT_ID);
  assert.equal(auth.searchParams.get("code_challenge_method"), "S256");
  assert.match(auth.searchParams.get("redirect_uri"), /^http:\/\/127\.0\.0\.1:\d+\/oauth\/callback$/);
  assert.ok(auth.searchParams.get("scope").split(" ").includes("machine:join"));
  assert.ok(auth.searchParams.get("state").length >= 32);

  const back = await browserReturns(opened, { code: "CODE-1" });
  assert.equal(back.status, 200);
  assert.match(back.text, /joined to your account/);
  const exchange = calls.find((c) => c.form.grant_type === "authorization_code");
  // The verifier sent matches the challenge in the authorize URL.
  assert.equal(createHash("sha256").update(exchange.form.code_verifier).digest("base64url"), auth.searchParams.get("code_challenge"));
  assert.equal(exchange.form.redirect_uri, auth.searchParams.get("redirect_uri"));
  assert.equal(attached.length, 1);
  assert.equal(attached[0].cfg.machineId, "m9");
  assert.equal(attached[0].base, BASE);

  const status = await service.status();
  assert.equal(status.signedIn, true);
  assert.equal(status.email, "owner@example.com");
  assert.equal(status.lastSignIn.joined, true);
  assert.equal(status.plan.name, "Free");
  assertNoSecrets(status, "status()");
  assertNoSecrets(started, "startSignIn()");
  assertNoSecrets(lines.join("\n"), "the log");
  assert.equal((await service.accountSession().current()).token, "ACCESS-1-secret");
});

test("a callback with the wrong state is refused and nothing is exchanged", async () => {
  const { service, calls, opened } = harness();
  await service.startSignIn({});
  const back = await browserReturns(opened, { state: "forged-state-value", code: "CODE-X" });
  assert.equal(back.status, 400);
  assert.equal(calls.length, 0);
  assert.equal((await service.status()).signedIn, false);
  await service.endFlow(service.flow, "expired");
});

test("a refused join still adds the account and says why", async () => {
  const { service, attached, opened } = harness({ machine: { requested: true, joined: false, reason: "seat-limit", message: "Your Free plan allows 2 computers." } });
  await service.startSignIn({});
  const back = await browserReturns(opened, { code: "CODE-2" });
  // The page says it plainly; why is shown in Settings (status().lastSignIn), not on the page.
  assert.match(back.text, /was not joined to your account\. Settings › Online Accounts shows why\./);
  assert.equal(attached.length, 0);
  const status = await service.status();
  assert.equal(status.signedIn, true);
  assert.equal(status.lastSignIn.reason, "seat-limit");
});

test("an already joined computer doesn't ask to join again; Don't allow saves nothing", async () => {
  const { service, opened } = harness({ enrolled: true });
  const started = await service.startSignIn({ join: true });
  assert.equal(started.joinRequested, false);
  assert.ok(!new URL(opened[0]).searchParams.get("scope").includes("machine:join"));
  const back = await browserReturns(opened, { error: "access_denied" });
  assert.match(back.text, /You chose not to allow AppMageOS\. Nothing was changed\./);
  assert.equal((await service.status()).signedIn, false);
});

test("access tokens refresh with a rotated refresh token; an ended sign-in is forgotten", async () => {
  const { service, opened, portal } = harness();
  await service.startSignIn({});
  await browserReturns(opened, { code: "CODE-3" });
  for (const t of service.tokens.values()) t.exp = Date.now(); // about to expire
  assert.equal(await service.accessToken(), "ACCESS-r1-secret");
  assert.equal((await service.storeOverride.list())[0].secret, "REFRESH-r1-secret");
  for (const t of service.tokens.values()) t.exp = Date.now();
  portal.ended = true;
  await assert.rejects(service.accessToken(), (e) => e.code === "ACCOUNT_SIGN_IN_ENDED");
  assert.deepEqual(await service.storeOverride.list(), []);
  assert.equal(await service.accountSession().current(), null);
});

test("sign out revokes at the portal and keeps the computer joined unless asked", async () => {
  const { service, opened, portal, detached } = harness();
  await service.startSignIn({});
  await browserReturns(opened, { code: "CODE-4" });
  const out = await service.signOut({});
  assert.deepEqual(portal.revoked, ["REFRESH-1-secret"]);
  assert.equal(out.revoked, true);
  assert.equal(out.machineRemoved, false);
  assert.equal(detached.length, 0);
  assertNoSecrets(out, "signOut()");
  assert.equal((await service.status()).signedIn, false);

  const again = harness();
  await again.service.startSignIn({});
  await browserReturns(again.opened, { code: "CODE-5" });
  const removed = await again.service.signOut({ removeMachine: true });
  assert.equal(removed.machineRemoved, true);
  assert.equal(again.detached.length, 1);
});

test("a keyring that refuses to delete: signing out doesn't say it is done, and can be repeated", async () => {
  const { service, opened } = harness();
  await service.startSignIn({});
  await browserReturns(opened, { code: "CODE-6" });
  const remove = service.storeOverride.remove;
  service.storeOverride.remove = async () => { throw Object.assign(new Error("Locked"), { code: "KEYRING_FAILED" }); };
  const kept = await service.signOut({});
  assert.deepEqual([kept.ok, kept.verified, kept.removed, kept.code, kept.signedIn], [false, false, false, "KEYRING_FAILED", true]);
  assertNoSecrets(kept, "signOut()");
  service.storeOverride.remove = remove;
  const gone = await service.signOut({});
  assert.deepEqual([gone.ok, gone.removed, gone.signedIn], [true, true, false]);
});

test("a locked keyring is not 'nothing saved': signing out says so, and works once it is unlocked", async () => {
  const { service, opened, portal } = harness();
  await service.startSignIn({});
  await browserReturns(opened, { code: "CODE-7" });
  const list = service.storeOverride.list;
  service.storeOverride.list = async () => { throw Object.assign(new Error("Your keyring is locked"), { code: "KEYRING_LOCKED" }); };
  await assert.rejects(service.signOut({}), { code: "KEYRING_LOCKED" }); // the RPC answers { ok: false } with it
  assert.deepEqual(portal.revoked, []);
  service.storeOverride.list = list;
  assert.equal((await service.logins()).length, 1);
  const gone = await service.signOut({});
  assert.deepEqual([gone.ok, gone.removed, gone.signedIn, portal.revoked.length], [true, true, false, 1]);
  assert.equal((await service.signOut({})).ok, true); // nothing saved any more: nothing to do
});

test("the store uses the Online Accounts AppMage sign-in first, and its own sign-in otherwise", async () => {
  const { default: AppStoreService } = await import("../src/server/services/AppStoreService.js");
  const { service, opened } = harness();
  const services = { AppMageAccountService: null, OSSupernet: { async getPortalUrl() { return BASE; } } };
  const store = new AppStoreService({ getService: async (n) => services[n] || null }, {});
  store.sessionStoreOverride = memoryStore();
  await store.sessionStoreOverride.save({ label: "store", secret: "STORE-OWN", attributes: { email: "old@example.com" } });
  assert.equal((await store.accountSession().current()).token, "STORE-OWN");
  services.AppMageAccountService = service;
  assert.equal((await store.accountSession().current()).token, "STORE-OWN", "no account sign-in yet");
  await service.startSignIn({});
  await browserReturns(opened, { code: "CODE-6" });
  const current = await store.accountSession().current();
  assert.equal(current.token, "ACCESS-1-secret");
  assert.equal(current.email, "owner@example.com");
});

test("the callback moves the browser to a plain address, so the used code isn't left in it", async () => {
  const { service, opened } = harness();
  await service.startSignIn({ join: true });
  const auth = new URL(opened.at(-1));
  const redirect = new URL(auth.searchParams.get("redirect_uri"));
  redirect.searchParams.set("state", auth.searchParams.get("state"));
  redirect.searchParams.set("code", "CODE-CLEAN");
  const first = await fetch(redirect, { redirect: "manual" });
  assert.equal(first.status, 303);
  const location = first.headers.get("location");
  assert.equal(location, "/oauth/done");
  assert.equal(first.headers.get("referrer-policy"), "no-referrer");
  const done = await fetch(new URL(location, redirect));
  assert.equal(done.status, 200);
  const text = await done.text();
  assert.match(text, /You're signed in/);
  assert.match(text, /joined to your account/);
  assert.ok(!text.includes("CODE-CLEAN"));
});

test("sign in on another device: shows a code, polls, and joins once the person allows it (RFC 8628)", async () => {
  const { service, attached, calls, lines } = harness();
  let polls = 0;
  const base = service.fetchImpl;
  service.fetchImpl = async (url, init) => {
    const u = new URL(url);
    const form = Object.fromEntries(new URLSearchParams(init.body || ""));
    if (u.pathname === "/public/oauth/device_authorization") {
      calls.push({ path: u.pathname, form });
      return { ok: true, status: 200, json: async () => ({ device_code: "DEVICE-secret", user_code: "BCDF-GHJK", verification_uri: `${BASE}/device`, verification_uri_complete: `${BASE}/device?code=BCDF-GHJK`, expires_in: 600, interval: 5 }) };
    }
    if (u.pathname === "/public/oauth/token" && form.grant_type === "urn:ietf:params:oauth:grant-type:device_code") {
      polls += 1;
      calls.push({ path: u.pathname, form });
      if (polls === 1) return { ok: false, status: 400, json: async () => ({ error: "authorization_pending" }) };
      if (polls === 2) return { ok: false, status: 400, json: async () => ({ error: "slow_down" }) };
      return { ok: true, status: 200, json: async () => ({ access_token: "ACCESS-d-secret", expires_in: 3600, refresh_token: "REFRESH-d-secret", scope: "account store ai machine:join",
        account: { email: "owner@example.com", subscriptionId: "s1" }, machine: { joined: true, requested: true, enrollment: { ok: true, machineId: "m7", agentToken: "AGENT-secret" } } }) };
    }
    return base(url, init);
  };
  // Run the poll timers at once.
  const realSetTimeout = globalThis.setTimeout;
  service.later = (fn) => realSetTimeout(fn, 0);
  try {
    const view = await service.startDeviceSignIn({ join: true });
    assert.equal(view.userCode, "BCDF-GHJK");
    assert.equal(view.verificationUriComplete, `${BASE}/device?code=BCDF-GHJK`);
    assert.ok(calls[0].form.scope.split(" ").includes("machine:join"));
    assertNoSecrets(view, "startDeviceSignIn()");
    assert.ok(!JSON.stringify(view).includes("DEVICE-secret"));
    const pending = await service.status();
    assert.equal(pending.device.userCode, "BCDF-GHJK");
    assert.ok(!JSON.stringify(pending).includes("DEVICE-secret"));
    for (let i = 0; i < 50 && service.deviceFlow.status !== "done"; i += 1) await new Promise((r) => realSetTimeout(r, 5));
    assert.equal(service.deviceFlow.status, "done");
    assert.equal(polls, 3);
    assert.equal(service.deviceFlow.interval, 10, "slow_down adds 5 seconds");
    assert.equal(attached.length, 1);
    assert.equal(attached[0].cfg.machineId, "m7");
    const status = await service.status();
    assert.equal(status.signedIn, true);
    assert.equal(status.device, undefined);
    assertNoSecrets(status, "status()");
    assertNoSecrets(lines.join("\n"), "the log");
    assert.ok(!lines.join("\n").includes("DEVICE-secret"));
  } finally {
    service.cancelDeviceSignIn();
  }
});

test("a refused device sign-in saves nothing and stops polling", async () => {
  const { service } = harness();
  const base = service.fetchImpl;
  service.fetchImpl = async (url, init) => {
    const u = new URL(url);
    if (u.pathname === "/public/oauth/device_authorization") return { ok: true, status: 200, json: async () => ({ device_code: "D2", user_code: "BCDF-GHJK", verification_uri: `${BASE}/device`, expires_in: 600, interval: 5 }) };
    if (u.pathname === "/public/oauth/token") return { ok: false, status: 400, json: async () => ({ error: "access_denied" }) };
    return base(url, init);
  };
  service.later = () => null; // poll by hand
  await service.startDeviceSignIn({});
  await service.pollDevice(service.deviceFlow);
  assert.equal(service.deviceFlow.status, "denied");
  assert.equal((await service.status()).signedIn, false);
  assert.equal(service.cancelDeviceSignIn().cancelled, false);
});

// ── Several logins (account model 2026-12-07) ──
const ARUN = { tag: "arun", account: { email: "arun@other.example", name: "Arun", subscriptionId: "s2" } };
const ALEX_AGAIN = { tag: "k2", account: { email: "owner@example.com", name: "Owner", subscriptionId: "s1" } };

test("a login from another account is personal only: never joins, releases or changes this computer", async () => {
  const accounts = [];
  const { service, opened, attached, detached, portal, supernet } = harness({ accounts });
  // The first person joins the computer to their account (s1) first, then signs out of this login; the
  // computer stays joined (one AppMage account per local login: Arun links on his own login).
  await service.startSignIn({ join: true });
  await browserReturns(opened, { code: "CODE-K" });
  assert.equal(attached.length, 1);
  await service.signOut({});
  assert.equal(supernet.enrolled, true);
  // Arun signs in with a login from another account (s2) on the same, still joined, computer.
  accounts.push(ARUN);
  const started = await service.startSignIn({ join: true });
  assert.equal(started.joinRequested, false, "a joined computer never asks to join again");
  const auth = new URL(opened.at(-1));
  assert.ok(!auth.searchParams.get("scope").includes("machine:join"));
  assert.equal(auth.searchParams.get("machine_id"), "m9", "it tells the portal it is joined, so the portal keeps the sign-in personal");
  await browserReturns(opened, { code: "CODE-A" });
  assert.equal(attached.length, 1, "still one join");

  const st = await service.status();
  const arun = st.logins.find((l) => l.email === "arun@other.example");
  assert.equal(st.logins.length, 1);
  assert.equal(arun.relation, "personal");
  assert.equal(arun.canJoin, false);
  assert.equal(arun.canRelease, false);
  assert.match(arun.note, /Personal only/);
  assertNoSecrets(st, "status()");
  assert.equal((await service.accountSession().current()).email, "arun@other.example");
  assert.equal(await service.accessToken(), "ACCESS-arun-secret");
  assert.equal(supernet.enrolled, true);

  // The personal login can't make the computer leave or release it.
  await assert.rejects(service.signOut({ loginId: arun.loginId, removeMachine: true }), (e) => e.code === "ACCOUNT_NOT_THIS_COMPUTERS");
  await assert.rejects(service.releaseMachine({ loginId: arun.loginId }), (e) => e.code === "ACCOUNT_NOT_THIS_COMPUTERS");
  assert.equal(portal.released.length, 0);
  assert.equal(detached.length, 0);
});

test("a sign-in that comes back with a join is never applied to an already joined computer", async () => {
  const { service, attached } = harness({ enrolled: true });
  const out = await service.applyGrant(BASE, { access_token: "ACCESS-x-secret", refresh_token: "REFRESH-x-secret", expires_in: 3600, scope: "account",
    account: { email: "x@other.example", subscriptionId: "s9" }, machine: { joined: true, requested: true, enrollment: { ok: true, machineId: "m-other", subscriptionId: "s9", agentToken: "AGENT-secret" } } });
  assert.equal(attached.length, 0);
  assert.equal(out.machine.joined, false);
  assert.equal(out.machine.reason, "already-joined-here");
});

// One AppMage account per local login. Linking a different one needs
// unlinking first; signing in again with the same one replaces its sign-in.
test("one AppMage account per login: the same one signs in again; a different one is refused until unlinked", async () => {
  const { service, opened, portal } = harness({ accounts: [ALEX_AGAIN, ARUN, { ...ALEX_AGAIN, tag: "k3" }, ARUN] });
  await service.startSignIn({ join: false });
  await browserReturns(opened, { code: "C1" });
  await service.startSignIn({ join: false });
  const refused = await browserReturns(opened, { code: "C2" });
  assert.match(refused.text, /Unlink/i, "the page says to unlink first");
  assert.equal(service.lastResult.reason, "ACCOUNT_ONE_PER_LOGIN");
  assert.ok(portal.revoked.includes("REFRESH-arun-secret"), "the refused sign-in is ended at the portal");
  assert.deepEqual((await service.storeOverride.list()).map((x) => x.attributes.email), ["owner@example.com"]);
  await service.startSignIn({ join: false });
  await browserReturns(opened, { code: "C3" });
  assert.deepEqual((await service.storeOverride.list()).map((x) => x.attributes.email), ["owner@example.com"]);
  assert.ok(portal.revoked.includes("REFRESH-k2-secret"), "the replaced sign-in of the same account is ended at the portal");
  // Unlinked, another AppMage account may link.
  await service.signOut({});
  await service.startSignIn({ join: false });
  await browserReturns(opened, { code: "C4" });
  assert.deepEqual((await service.storeOverride.list()).map((x) => x.attributes.email), ["arun@other.example"]);
  await assert.rejects(service.useLogin({ loginId: "nobody" }), () => true);
});

test("a join, or a sign-in on a joined computer (to bind the grant to this login), tells the portal the OS user; otherwise not", async () => {
  const { service, opened } = harness();
  const joined = harness({ enrolled: true });
  service.localUserOverride = "merlyne";
  joined.service.localUserOverride = "merlyne";
  try {
    await service.startSignIn({ join: true });
    const first = new URL(opened[0]).searchParams.get("local_user");
    await service.startSignIn({ join: false }); // reopens the same flow; end it for a fresh one
    await service.endFlow(service.flow, "expired");
    await service.startSignIn({ join: false });
    const unjoined = new URL(opened.at(-1)).searchParams.get("local_user");
    await joined.service.startSignIn({ join: true });
    assert.equal(first, "merlyne");
    assert.equal(unjoined, null);
    assert.equal(new URL(joined.opened[0]).searchParams.get("local_user"), "merlyne", "a joined computer binds the sign-in to this login (machine + person + login)");
    assert.equal(new URL(joined.opened[0]).searchParams.get("scope").includes("machine:join"), false);
  } finally {
    await service.endFlow(service.flow, "expired");
    await joined.service.endFlow(joined.service.flow, "expired");
  }
});

test("sign in on another device sends the OS user with the join too", async () => {
  const { service, calls } = harness();
  service.localUserOverride = "merlyne";
  const base = service.fetchImpl;
  service.fetchImpl = async (url, init) => {
    if (new URL(url).pathname === "/public/oauth/device_authorization") {
      calls.push({ path: "/public/oauth/device_authorization", form: Object.fromEntries(new URLSearchParams(init.body)) });
      return { ok: true, status: 200, json: async () => ({ device_code: "DEVICE-secret", user_code: "BCDF-GHJK", verification_uri: `${BASE}/device`, expires_in: 600, interval: 5 }) };
    }
    return base(url, init);
  };
  service.later = () => ({ unref() {} });
  await service.startDeviceSignIn({ join: true });
  assert.equal(calls.find((c) => c.path === "/public/oauth/device_authorization").form.local_user, "merlyne");
  service.cancelDeviceSignIn();
});

test("remote access: Settings lists who may remote-login and why, and the person turns one off", async () => {
  const { service, opened, calls } = harness();
  await service.startSignIn({ join: true });
  await browserReturns(opened, { code: "CODE-R" });
  const entries = [
    { id: "joined", osUser: "merlyne", reason: "joined", why: "joined by you", enabled: true, mine: true, canChange: true },
    { id: "account-admin", osUser: "merlyne", reason: "account-admin", why: "account admin", enabled: true, mine: false, canChange: true },
  ];
  const base = service.fetchImpl;
  service.fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body || "{}");
    if (new URL(url).pathname === "/rpc" && body.method === "MachineRpc.remoteLogins") {
      calls.push({ path: "/rpc", form: body, headers: init.headers });
      return { ok: true, status: 200, json: async () => ({ result: { machineId: body.params.machineId, remoteLogins: entries } }) };
    }
    if (new URL(url).pathname === "/rpc" && body.method === "MachineRpc.setRemoteLogin") {
      calls.push({ path: "/rpc", form: body, headers: init.headers });
      entries.find((e) => e.id === body.params.id).enabled = body.params.enabled;
      return { ok: true, status: 200, json: async () => ({ result: { ok: true, remoteLogins: entries } }) };
    }
    return base(url, init);
  };
  const status = await service.status();
  assert.equal(status.remoteAccess.available, true);
  assert.deepEqual(status.remoteAccess.logins.map((e) => [e.id, e.osUser, e.why, e.enabled]), [["joined", "merlyne", "joined by you", true], ["account-admin", "merlyne", "account admin", true]]);
  const asked = calls.find((c) => c.form.method === "MachineRpc.remoteLogins");
  assert.equal(asked.form.params.machineId, "m9", "this computer's own machine");
  assert.equal(asked.headers["x-session-token"], "ACCESS-1-secret", "with the login from this computer's account");

  const off = await service.setRemoteLogin({ id: "account-admin", enabled: false });
  assert.equal(off.ok, true);
  const sent = calls.find((c) => c.form.method === "MachineRpc.setRemoteLogin");
  assert.deepEqual(sent.form.params, { machineId: "m9", id: "account-admin", enabled: false });
  assert.equal((await service.status()).remoteAccess.logins.find((e) => e.id === "account-admin").enabled, false);
  await assert.rejects(service.setRemoteLogin({ id: "everyone", enabled: true }), { code: "ACCOUNT_BAD_INPUT" });
  assertNoSecrets(off, "setRemoteLogin()");
});

// OSPortal 19738d42: a member given access (id member:<id>) can be turned off like the others, and
// an entry with no OS user yet (pending) gets one of this computer's users via setRemoteLoginUser,
// routed with the login from this computer's account just like setRemoteLogin.
test("remote access: a member's entry turns off, and a pending entry gets one of this computer's users", async () => {
  const { service, opened, calls } = harness();
  await service.startSignIn({ join: true });
  await browserReturns(opened, { code: "CODE-P" });
  const entries = [
    { id: "joined", osUser: "merlyne", reason: "joined", enabled: true, mine: true, canChange: true, canPickUser: true, pending: false },
    { id: "member:u7", portalUserId: "u7", osUser: null, reason: "granted", enabled: true, mine: false, canChange: true, canPickUser: true, pending: true },
  ];
  service.localOsUsers = async () => ["merlyne", "arun"];
  const base = service.fetchImpl;
  service.fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body || "{}");
    const reply = (result) => ({ ok: true, status: 200, json: async () => ({ result }) });
    if (new URL(url).pathname === "/rpc" && body.method?.startsWith("MachineRpc.") && body.method !== "MachineRpc.release") {
      calls.push({ path: "/rpc", form: body, headers: init.headers });
      const e = entries.find((x) => x.id === body.params.id);
      if (body.method === "MachineRpc.setRemoteLogin") e.enabled = body.params.enabled;
      if (body.method === "MachineRpc.setRemoteLoginUser") Object.assign(e, { osUser: body.params.osUser, pending: false });
      return reply({ ok: true, machineId: body.params.machineId, remoteLogins: entries });
    }
    return base(url, init);
  };
  const status = await service.status();
  assert.deepEqual(status.remoteAccess.osUsers, ["merlyne", "arun"], "this computer's users, offered for the pending entry");

  await service.setRemoteLogin({ id: "member:u7", enabled: false });
  assert.deepEqual(calls.find((c) => c.form.method === "MachineRpc.setRemoteLogin").form.params, { machineId: "m9", id: "member:u7", enabled: false });

  const picked = await service.setRemoteLoginUser({ id: "member:u7", osUser: "arun" });
  assert.equal(picked.ok, true);
  const sent = calls.find((c) => c.form.method === "MachineRpc.setRemoteLoginUser");
  assert.deepEqual(sent.form.params, { machineId: "m9", id: "member:u7", osUser: "arun" });
  assert.equal(sent.headers["x-session-token"], "ACCESS-1-secret", "with the login from this computer's account");
  assert.equal((await service.status()).remoteAccess.osUsers, undefined, "nothing pending: no users offered");

  await assert.rejects(service.setRemoteLoginUser({ id: "member:u7", osUser: "root" }), { code: "ACCOUNT_BAD_INPUT" });
  await assert.rejects(service.setRemoteLoginUser({ id: "member:u7", osUser: "stranger" }), { code: "ACCOUNT_BAD_INPUT" }, "only this computer's users");
  await assert.rejects(service.setRemoteLoginUser({ id: "everyone", osUser: "arun" }), { code: "ACCOUNT_BAD_INPUT" });
  assertNoSecrets(picked, "setRemoteLoginUser()");
});

test("remote access needs this computer's own account: none when not joined", async () => {
  const { service } = harness();
  await assert.rejects(service.remoteLogins(), { code: "ACCOUNT_NOT_JOINED" });
  assert.equal((await service.status()).remoteAccess, undefined);
});

// AI usage per person (the pool is the account's): read with the account scope from the portal
// (SubscriptionRpc.getAiUsage) beside the gateway's pool usage; the person's own, everyone's for the
// admin. Shown in Settings › AI and to the Assistant through account status, never with a token.
function withUsage(service, report) {
  const base = service.fetchImpl;
  const asked = [];
  service.fetchImpl = async (url, init) => {
    const u = new URL(url);
    if (u.pathname === "/public/ai/v1/usage") return { ok: true, status: 200, json: async () => ({ ok: true, plan: "Pro", models: [{ id: "appmage-basic", weight: 1 }], pool: { used: 18, free: 2000, unit: "1k tokens" } }) };
    const body = JSON.parse(init.body || "{}");
    if (u.pathname === "/rpc" && body.method === "SubscriptionRpc.getAiUsage") { asked.push(init.headers["x-session-token"]); return { ok: true, status: 200, json: async () => ({ result: report }) }; }
    return base(url, init);
  };
  return asked;
}
const PERSON = (name, me, units, extra = {}) => ({ userId: `u-${name}`, name, email: `${name}@example.com`, me, ai: { units, share: units / 18, ofPool: units / 2000, models: [{ model: "appmage-basic", units }] }, voice: { listeningMinutes: 0, listeningUnits: 0, speechCharacters: 0, speechUnits: 0, ...extra } });

test("AI usage per person: the admin sees everyone and who used the most; status carries it", async () => {
  const { service, opened } = harness();
  await service.startSignIn({ join: false });
  await browserReturns(opened, { code: "CODE-U" });
  const asked = withUsage(service, { ok: true, scope: "account", period: { start: "2026-12-01T00:00:00.000Z" }, pools: {}, people: [PERSON("ann", true, 15, { speechCharacters: 1800 }), PERSON("bob", false, 3, { listeningMinutes: 2.5 })], mostUsed: { userId: "u-ann", name: "ann", units: 15 } });
  const status = await service.status();
  assert.equal(asked[0], "ACCESS-1-secret", "read with the account's own sign-in");
  assert.equal(status.ai.usage.scope, "account");
  assert.deepEqual(status.ai.usage.me, { name: "ann", me: true, units: 15, share: 15 / 18, ofPool: 15 / 2000, models: [{ model: "appmage-basic", units: 15 }], listeningMinutes: 0, speechCharacters: 1800 });
  assert.deepEqual(status.ai.usage.people.map((p) => [p.name, p.units, p.listeningMinutes]), [["ann", 15, 0], ["bob", 3, 2.5]]);
  assert.deepEqual(status.ai.usage.mostUsed, { name: "ann", units: 15 });
  assertNoSecrets(status, "status()");
});

test("AI usage per person: a member sees only their own; an old portal leaves usage out", async () => {
  const { service, opened } = harness();
  await service.startSignIn({ join: false });
  await browserReturns(opened, { code: "CODE-M" });
  withUsage(service, { ok: true, scope: "me", people: [PERSON("bob", true, 3)] });
  const usage = (await service.aiUsage({ fresh: true })).usage;
  assert.equal(usage.scope, "me");
  assert.equal(usage.me.units, 3);
  assert.equal(usage.people, undefined);
  assert.equal(usage.mostUsed, undefined);
  withUsage(service, { name: "Free", machines: { used: 1, max: 2 } }); // a portal without getAiUsage
  assert.equal((await service.aiUsage({ fresh: true })).usage, null);
});

test("this login's linked AppMage identity (id only) is recorded for the heartbeat, and removed at sign-out", async () => {
  const { readLinkedLogins } = await import("../src/server/helpers/linked-login.js");
  const { service, opened } = harness();
  await service.startSignIn({});
  await browserReturns(opened, { code: "CODE-L" });
  assert.deepEqual(await readLinkedLogins(linkedDir), [{ uid: process.getuid(), portalUserId: "u-owner" }]);
  await service.signOut({});
  assert.deepEqual(await readLinkedLogins(linkedDir), []);
});

test("a provisioned sign-in (from the machine's provisioning plan) is applied once, from this machine's portal only", async () => {
  const { mkdtemp, writeFile, rm, access } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const path = (await import("node:path")).default;
  const dir = await mkdtemp(path.join(tmpdir(), "prov-signin-"));
  try {
    const file = path.join(dir, "provisioned-sign-in.json");
    const session = { access_token: "ACCESS-P-secret", refresh_token: "REFRESH-P-secret", expires_in: 2100, scope: "ai", account: { subscriptionId: "sub-trials", name: "AppMageOS trial" }, machine: { joined: true, enrollment: { ok: true, machineId: "x" } } };
    // From another portal: refused and removed.
    const other = harness();
    await writeFile(file, JSON.stringify({ portalUrl: "https://elsewhere.test", session }), { mode: 0o600 });
    assert.deepEqual(await other.service.applyProvisionedSignIn({ path: file }), { applied: false, reason: "other-portal" });
    await assert.rejects(access(file));
    // From this machine's portal: applied as a sign-in, the machine join in it ignored, file gone.
    const h = harness();
    await writeFile(file, JSON.stringify({ portalUrl: `${BASE}/`, session }), { mode: 0o600 });
    assert.deepEqual(await h.service.applyProvisionedSignIn({ path: file }), { applied: true });
    await assert.rejects(access(file));
    assert.equal(h.attached.length, 0, "the plan's own enrolment joined the machine, not the sign-in");
    const logins = JSON.stringify(await h.service.item());
    assert.ok(logins.includes("REFRESH-P-secret"));
    assert.ok(!h.lines.join("\n").includes("secret"));
    assert.deepEqual(await h.service.applyProvisionedSignIn({ path: file }), { applied: false, reason: "none" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a sign-in under way is pending from the moment it starts until it ends, and says so with appmage-account-changed", async () => {
  const { service, opened } = harness();
  const events = [];
  service.appServer.io.emit = (topic) => events.push([topic, service.signInPending()]);
  assert.equal(service.signInPending(), false);
  await service.startSignIn({});
  assert.equal(service.signInPending(), true);
  assert.deepEqual(events[0], ["appmage-account-changed", true], "readiness learns it before the browser opens");
  await browserReturns(opened, { code: "CODE-1" });
  assert.equal(service.signInPending(), false);
  assert.deepEqual(events.at(-1), ["appmage-account-changed", false], "and again once it ends");
  assert.equal(service.signInPending(Date.now()), false);
  service.flow = { status: "waiting", expiresAt: Date.now() - 1 };
  assert.equal(service.signInPending(), false, "an expired page is not pending");
});

// ── the sign-in's end page (it said "go back to Settings" after a sign-in
// started from the installer, unstyled and English only) ──
test("the end page names where the sign-in started, follows light/dark, and that window comes back to the front", async () => {
  const { service, opened } = harness();
  const focused = [];
  const base = service.appServer.getService;
  service.appServer.getService = async (n) => (n === "DesktopWindowService"
    ? { async windowAction(request) { focused.push(request); return { ok: true, verified: true }; } }
    : base(n));
  await service.startSignIn({ join: false, origin: "installer" });
  const auth = new URL(opened.at(-1));
  const redirect = new URL(auth.searchParams.get("redirect_uri"));
  redirect.searchParams.set("state", auth.searchParams.get("state"));
  redirect.searchParams.set("code", "CODE-ORIGIN");
  const first = await fetch(redirect, { redirect: "manual" });
  assert.equal(first.status, 303);
  assert.deepEqual(focused, [{ app: "org.appmage.Installer", action: "focus" }], "the installer comes back before the page shows");
  const done = await fetch(new URL(first.headers.get("location"), redirect));
  const html = await done.text();
  assert.match(html, /You're signed in/);
  assert.match(html, /Go back to the installer to carry on\./);
  assert.match(html, /You can close this tab\./);
  assert.ok(!html.includes("Settings to carry on"), "never sends an installer sign-in back to Settings");
  assert.match(html, /prefers-color-scheme:dark/);
  assert.match(html, /<html lang="en" dir="ltr">/);
  assert.match(done.headers.get("content-security-policy"), /default-src 'none'/);
  assert.ok(!html.includes("CODE-ORIGIN") && !html.includes(auth.searchParams.get("state")));
});

test("a sign-in started from Settings, the Assistant or the first login says so; with no known start it names no place", async () => {
  for (const [origin, line] of [["settings", "Go back to Settings to carry on."], ["assistant", "Go back to the Assistant to carry on."],
    ["first-login", "You can carry on where you left off."], [null, "You can carry on where you left off."], ["bogus", "You can carry on where you left off."]]) {
    const { service, opened } = harness();
    await service.startSignIn({ join: false, origin });
    const back = await browserReturns(opened, { code: `CODE-${origin}` });
    assert.ok(back.text.includes(line), `${origin}: ${line}`);
  }
});

test("a refusal or a denial never repeats what came in the address, and says what to do next", async () => {
  const { service, opened } = harness();
  await service.startSignIn({ join: false, origin: "installer" });
  const back = await browserReturns(opened, { error: "access_denied", error_description: "<script>alert(1)</script>Trial computers can't join" });
  assert.ok(!back.text.includes("<script>alert") && !back.text.includes("Trial computers"), "error_description is never on the page");
  assert.match(back.text, /Your AppMage Account did not allow this sign-in\. Nothing was changed\./);
  assert.match(back.text, /Go back to the installer to try again, or carry on without an account\./);
  assert.equal(service.lastResult.message, "<script>alert(1)</script>Trial computers can't join", "kept for the installer or Settings to show");

  const other = harness();
  await other.service.startSignIn({ join: false, origin: "settings" });
  const failed = await browserReturns(other.opened, { error: "server_error" });
  assert.match(failed.text, /The sign-in didn't finish\. Nothing was changed\./);
  assert.match(failed.text, /Go back to Settings › Online Accounts to try again\./);
});

test("the end page is in the session's language, right to left for Arabic", async () => {
  for (const [language, expect, dir] of [["es", "Has iniciado sesión", "ltr"], ["ar", "تم تسجيل دخولك", "rtl"]]) {
    const { service, opened } = harness();
    const base = service.appServer.getService;
    service.appServer.getService = async (n) => (n === "OSConfigurationService" ? { async getSettings() { return { language }; } } : base(n));
    await service.startSignIn({ join: false, origin: "installer" });
    const back = await browserReturns(opened, { code: `CODE-${language}` });
    assert.ok(back.text.includes(expect), language);
    assert.ok(back.text.includes(`<html lang="${language}" dir="${dir}">`), language);
    assert.ok(!back.text.includes("You're signed in"), `${language}: no English left`);
  }
});

test("where a sign-in started comes from the caller: the Assistant, the installer, Settings, or nothing", async () => {
  const { signInOrigin } = await import("../src/server/helpers/account-sign-in-page.js");
  assert.equal(signInOrigin({ identity: { appId: "org.appmage.Installer" } }, null), "installer");
  assert.equal(signInOrigin({ identity: { appId: "org.appmage.Settings" } }, null), "settings");
  assert.equal(signInOrigin({ identity: { appId: "org.appmage.Settings" } }, "assistant"), "assistant");
  assert.equal(signInOrigin({ actor: "assistant", identity: { appId: "org.appmage.Installer" } }, null), "assistant");
  assert.equal(signInOrigin({ identity: { appId: "os-core" } }, null), null);
  assert.equal(signInOrigin(undefined, null), null);
});

test("the end page's logo is served from the image's one copy; unknown addresses get a page, not a stack", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "signin-logo-"));
  try {
    const { writeFile } = await import("node:fs/promises");
    const { service, opened } = harness();
    service.logoFile = path.join(dir, "logo.png");
    await writeFile(service.logoFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await service.startSignIn({ join: false });
    const redirect = new URL(new URL(opened.at(-1)).searchParams.get("redirect_uri"));
    const logo = await fetch(new URL("/oauth/logo.png", redirect));
    assert.equal(logo.status, 200);
    assert.equal(logo.headers.get("content-type"), "image/png");
    const missing = await fetch(new URL("/nope?x=<b>", redirect));
    assert.equal(missing.status, 404);
    const text = await missing.text();
    assert.match(text, /Page not found/);
    assert.ok(!text.includes("<b>"));
    service.endFlow(service.flow, "expired");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
