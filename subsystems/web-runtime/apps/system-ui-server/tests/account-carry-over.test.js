// 0.3: the live session's AppMage Account sign-in carried into the
// installed system, and "Sign back in as ..." when it was not carried or could not be used.
//
// Live session: handOverForInstall() gives the installer the refresh token and stops refreshing it
// (a refresh would rotate the handed copy out); finishHandOver() signs the live session out after a
// successful install (never revoked: same grant) or lifts the hold after a failed one.
// Installed system: applyCarriedSignIn() rotates the carried token at the portal, saves it in the
// keyring, deletes the file; a rejection leaves a secret-free hint and offers sign-back-in; no
// network keeps the file and tries again when the connectivity signal says the internet is back.
// Tokens below are synthetic.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import AppMageAccountService from "../src/server/services/AppMageAccountService.js";
import { memoryLogins } from "../src/server/services/appmage-account-logins.js";
import { CARRY_OVER_RELATIVE } from "../src/server/helpers/account-carry-over.js";

const BASE = "http://portal.test:4035";
const CARRIED = "SYNTHETIC-carried-refresh-0123456789";
const ACCOUNT = { email: "person@example.invalid", name: "Test Person", subscriptionId: "s1" };

const homes = [];
const linkedDir = await mkdtemp(path.join(os.tmpdir(), "carry-over-linked-"));
homes.push(linkedDir);
after(() => Promise.all(homes.map((dir) => rm(dir, { recursive: true, force: true }))));

async function home() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "carry-over-"));
  homes.push(dir);
  return { dir, file: path.join(dir, CARRY_OVER_RELATIVE) };
}

async function writeCarried(file, extra = {}) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, JSON.stringify({ schemaVersion: 1, portalUrl: BASE, account: ACCOUNT, refreshToken: CARRIED, ...extra }), { mode: 0o600 });
}

function harness({ portal = {}, logins = [], keyringLocked = false } = {}) {
  const lines = [];
  const capture = (level) => (...args) => lines.push(`${level} ${args.map(String).join(" ")}`);
  const calls = [];
  const notices = [];
  const connectivity = new Set();
  let counter = 0;
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const form = Object.fromEntries(new URLSearchParams(init.body || ""));
    calls.push({ path: u.pathname, form });
    const json = (status, body) => ({ ok: status < 300, status, json: async () => body });
    if (portal.offline) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    if (u.pathname === "/public/oauth/token" && form.grant_type === "refresh_token") {
      if (portal.delay) await portal.delay;
      if (portal.ended) return json(400, { error: "invalid_grant", error_description: "This sign-in was ended." });
      counter += 1;
      return json(200, { access_token: `ACCESS-r${counter}-secret`, expires_in: 3600, refresh_token: `REFRESH-r${counter}-secret`, scope: "account store ai sync",
        account: { ...ACCOUNT, userId: "u1" } });
    }
    if (u.pathname === "/public/oauth/revoke") return json(200, {});
    return json(404, {});
  };
  const supernet = { async getPortalUrl() { return BASE; }, async getStatus() { return { enrolled: false }; } };
  const platform = { onConnectivity(listener) { connectivity.add(listener); return () => connectivity.delete(listener); } };
  const notifications = { async addNotification(n) { notices.push(n); return { id: n.id }; } };
  const appServer = {
    io: { emit() {} },
    getService: async (name) => ({ OSSupernet: supernet, PlatformCapabilityService: platform, OSNotificationService: notifications })[name] || null,
  };
  const service = new AppMageAccountService(appServer, {});
  service.log = { info: capture("info"), warn: capture("warn"), error: capture("error"), debug: capture("debug") };
  service.fetchImpl = fetchImpl;
  const store = memoryLogins(logins);
  service.storeOverride = keyringLocked
    ? { ...store, async list() { throw Object.assign(new Error("locked"), { code: "KEYRING_LOCKED" }); } }
    : store;
  const opened = [];
  service.openUrlOverride = async (url) => { opened.push(url); };
  service.linkedLoginsDir = linkedDir;
  return { service, store, calls, lines, notices, connectivity, opened, portal };
}

const live = (extra = {}) => ({ label: "AppMage Account", secret: "REFRESH-live-secret", attributes: { type: "appmage-account", ...ACCOUNT, portalUrl: BASE, ...extra } });

// ── live session ──

test("the live session hands over a fresh token with a 24 h first-use window and never refreshes it again", async () => {
  const h = harness({ logins: [live()] });
  const carried = await h.service.handOverForInstall();
  // Coordinator, 2026-12-17: carry=1 makes the portal give the handed token a carryUntil (24 h).
  const handing = h.calls.filter((c) => c.form.grant_type === "refresh_token");
  assert.equal(handing.length, 1);
  assert.equal(handing[0].form.carry, "1");
  assert.equal(handing[0].form.refresh_token, "REFRESH-live-secret");
  assert.deepEqual(carried, { refreshToken: "REFRESH-r1-secret", portalUrl: BASE, email: ACCOUNT.email, name: ACCOUNT.name, subscriptionId: "s1" });
  assert.equal((await h.store.list())[0].secret, "REFRESH-r1-secret", "the keyring holds the handed token");
  assert.ok((await h.store.list())[0].attributes.handedOverAt, "the hold is kept in the keyring too");
  // The access token from that rotation keeps the Assistant working; nothing refreshes again.
  assert.equal(await h.service.accessToken(), "ACCESS-r1-secret");
  h.service.tokens.clear();
  assert.equal(await h.service.accessToken(), null);
  assert.equal(h.calls.length, 1, "no refresh after the hand-over");
  // A restarted session server still holds it (the keyring attribute).
  h.service.handedOver = null;
  assert.equal(await h.service.accessToken(), null);
  assert.equal(h.calls.length, 1);
  assert.ok(!h.lines.join("\n").includes("secret"));
});

test("the portal unreachable at hand-over: no token is carried, the hold is lifted", async () => {
  const h = harness({ logins: [live()], portal: { offline: true } });
  assert.equal(await h.service.handOverForInstall(), null);
  assert.equal((await h.store.list())[0].secret, "REFRESH-live-secret");
  assert.equal((await h.store.list())[0].attributes.handedOverAt, undefined);
  assert.equal(h.service.handedOver, null);
});

test("a refresh already running finishes first, so the handed token is the latest one", async () => {
  let release;
  const h = harness({ logins: [live()], portal: { delay: new Promise((r) => { release = r; }) } });
  const refreshing = h.service.accessToken();
  while (!h.calls.length) await new Promise((r) => setImmediate(r)); // the refresh is at the portal
  const handing = h.service.handOverForInstall();
  release();
  await refreshing;
  // The running refresh saved r1 first; the hand-over rotated that one (carry=1) into r2.
  assert.equal((await handing).refreshToken, "REFRESH-r2-secret");
  const refreshes = h.calls.filter((c) => c.form.grant_type === "refresh_token");
  assert.equal(refreshes.length, 2);
  assert.equal(refreshes[1].form.refresh_token, "REFRESH-r1-secret");
});

test("after a successful install the live session is signed out here and nothing is revoked", async () => {
  const h = harness({ logins: [live()] });
  await h.service.handOverForInstall();
  assert.deepEqual(await h.service.finishHandOver({ installed: true }), { ok: true, handedOver: true, signedOut: true });
  assert.deepEqual(await h.store.list(), []);
  assert.equal(h.calls.filter((c) => c.path === "/public/oauth/revoke").length, 0, "revoking would end the installed system's copy");
  // Repeated progress polls after the end change nothing.
  assert.deepEqual(await h.service.finishHandOver({ installed: true }), { ok: true, handedOver: false });
});

test("after a failed install the hold is lifted and the session refreshes again", async () => {
  const h = harness({ logins: [live()] });
  await h.service.handOverForInstall();
  await h.service.finishHandOver({ installed: false });
  assert.equal((await h.store.list())[0].attributes.handedOverAt, undefined);
  assert.equal(await h.service.accessToken(), "ACCESS-r1-secret");
});

test("signed out, there is nothing to hand over", async () => {
  const h = harness();
  assert.equal(await h.service.handOverForInstall(), null);
  assert.equal(await h.service.signedInAccount(), null);
});

// ── installed system, first login ──

test("a carried sign-in is rotated at once, saved in the keyring and its file deleted", async () => {
  const { file } = await home();
  await writeCarried(file);
  const h = harness();
  assert.deepEqual(await h.service.applyCarriedSignIn({ path: file }), { applied: true });
  const refresh = h.calls.filter((c) => c.form.grant_type === "refresh_token");
  assert.equal(refresh.length, 1);
  assert.equal(refresh[0].form.refresh_token, CARRIED);
  const [saved] = await h.store.list();
  assert.equal(saved.secret, "REFRESH-r1-secret", "the rotated token, never the carried one");
  assert.equal(saved.attributes.email, ACCOUNT.email);
  await assert.rejects(stat(file), { code: "ENOENT" });
  assert.equal(await h.service.accessToken(), "ACCESS-r1-secret");
  assert.ok(!h.lines.join("\n").includes("secret") && !h.lines.join("\n").includes(CARRIED));
  assert.deepEqual(await h.service.applyCarriedSignIn({ path: file }), { applied: false, reason: "none" });
});

test("an ended sign-in leaves only a secret-free hint and offers to sign back in", async () => {
  const { file } = await home();
  await writeCarried(file);
  const h = harness({ portal: { ended: true } });
  const result = await h.service.applyCarriedSignIn({ path: file });
  assert.deepEqual(result, { applied: false, reason: "ended", signBackIn: true });
  const text = await readFile(file, "utf8");
  assert.ok(!text.includes(CARRIED), "the token is gone from the file");
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(await h.service.signBackInOffer(), { email: ACCOUNT.email, name: ACCOUNT.name });
  assert.deepEqual(await h.store.list(), []);
  const [notice] = h.notices;
  assert.equal(notice.id, "appmage-account-sign-back-in");
  assert.match(notice.text, /person@example\.invalid/u);
  assert.deepEqual(notice.actions.map((a) => a.rpc), ["AppMageAccountRpc.signBackIn", "AppMageAccountRpc.dismissSignBackIn"]);
  assert.ok(!JSON.stringify(notice).includes(CARRIED));
});

test("a carried sign-in from another portal is not used", async () => {
  const { file } = await home();
  await writeCarried(file, { portalUrl: "https://other.example.invalid" });
  const h = harness();
  assert.equal((await h.service.applyCarriedSignIn({ path: file })).reason, "other-portal");
  assert.equal(h.calls.length, 0, "the token never goes to a portal this computer doesn't use");
  assert.ok(!(await readFile(file, "utf8")).includes(CARRIED));
});

test("without the internet the file is kept and tried again when the signal says available", async () => {
  const { file } = await home();
  await writeCarried(file);
  const h = harness({ portal: { offline: true } });
  assert.deepEqual(await h.service.applyCarriedSignIn({ path: file }), { applied: false, reason: "offline", retry: true });
  assert.ok((await readFile(file, "utf8")).includes(CARRIED), "a network failure is not an account failure (spec §2 rule 6)");
  assert.equal(h.notices.length, 0);
  await new Promise((r) => setImmediate(r));
  assert.equal(h.connectivity.size, 1);
  h.portal.offline = false;
  for (const listener of [...h.connectivity]) listener({ state: "unavailable" });
  assert.equal(h.connectivity.size, 1, "only 'available' wakes it");
  for (const listener of [...h.connectivity]) listener({ state: "available" });
  assert.equal(h.connectivity.size, 0);
  for (let i = 0; i < 200 && (await stat(file).then(() => true, () => false)); i++) await new Promise((r) => setTimeout(r, 10));
  await assert.rejects(stat(file), { code: "ENOENT" });
  assert.equal((await h.store.list())[0].secret, "REFRESH-r1-secret");
});

test("a locked keyring waits: nothing is rotated that could not be saved", async () => {
  const { file } = await home();
  await writeCarried(file);
  const h = harness({ keyringLocked: true });
  assert.equal((await h.service.applyCarriedSignIn({ path: file })).reason, "keyring");
  assert.equal(h.calls.length, 0);
  assert.ok((await readFile(file, "utf8")).includes(CARRIED));
});

test("an unreadable file is removed", async () => {
  const { file } = await home();
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `{"refreshToken":"${CARRIED}"`, { mode: 0o600 });
  const h = harness();
  assert.deepEqual(await h.service.applyCarriedSignIn({ path: file }), { applied: false, reason: "unreadable" });
  await assert.rejects(stat(file), { code: "ENOENT" });
});

test("not carried: one click opens the ordinary sign-in for that account, and signing in ends the offer", async () => {
  const { file } = await home();
  await writeCarried(file, { refreshToken: undefined });
  const h = harness();
  h.service.carriedPath = file;
  assert.equal((await h.service.applyCarriedSignIn({ path: file })).reason, "not-carried");
  const status = await h.service.status();
  assert.deepEqual(status.signBackIn, { email: ACCOUNT.email, name: ACCOUNT.name });
  const started = await h.service.signBackIn();
  assert.equal(started.ok, true);
  const url = new URL(h.opened.at(-1));
  assert.equal(url.searchParams.get("login_hint"), ACCOUNT.email);
  assert.ok(!url.searchParams.get("scope").includes("machine:join"), "personal sign-in only");
  h.service.endFlow(h.service.flow, "cancelled");
  // Any successful sign-in removes the hint.
  await h.service.applyGrant(BASE, { access_token: "ACCESS-x-secret", refresh_token: "REFRESH-x-secret", expires_in: 3600, scope: "account", account: ACCOUNT });
  await assert.rejects(stat(file), { code: "ENOENT" });
  assert.equal(await h.service.signBackInOffer(), null);
});

test("dismissing the offer removes it", async () => {
  const { file } = await home();
  await writeCarried(file, { refreshToken: undefined });
  const h = harness();
  h.service.carriedPath = file;
  assert.ok(await h.service.signBackInOffer());
  await h.service.dismissSignBackIn();
  await assert.rejects(stat(file), { code: "ENOENT" });
  assert.equal(await h.service.signBackInOffer(), null);
});

test("a hand-over whose install never started ends by itself; a started one holds until the end", async () => {
  const old = new Date(Date.now() - 12 * 60_000).toISOString();
  const h = harness({ logins: [live({ handedOverAt: old })] });
  assert.equal(await h.service.accessToken(), "ACCESS-r1-secret", "the plan expired unused: this session refreshes again");
  assert.equal((await h.store.list())[0].attributes.handedOverAt, undefined);
  const started = harness({ logins: [live()] });
  await started.service.handOverForInstall();
  assert.equal(await started.service.confirmHandOver(), true);
  const [item] = await started.store.list();
  await started.store.save({ ...item, attributes: { ...item.attributes, handedOverAt: old } });
  started.service.handedOver = null; // a restarted session server: the keyring still says so
  started.service.tokens.clear();
  assert.equal(await started.service.accessToken(), null);
  assert.equal(started.calls.length, 1, "only the hand-over's own rotation");
});
