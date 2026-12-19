// "AppMage account shows signed in not joined. mesh and remote access is
// disabled. this should not be the case it must be fully connected and working, that's what we
// promise in the installation wizard."
//
// The live session's sign-in (installer) asks the portal to "join the computer you install"; the
// live session itself never joins. The sign-in is carried into the installed system, whose first
// login refreshes it with join=1 and its own name and OS user: the portal joins it as a new
// computer of the account and returns the enrolment, applied through OSSupernet.attachWithEnrollment
// with viaInstall (the session agent's remote-agent-enroll-install -> Root1, which takes the
// installer's one-time approval and turns the mesh on). Refused or unfinished, the portal's
// enrolment is given back (no ghost computer) and the person is told why (a translated
// notification), never a silent "not joined".
// Tokens below are synthetic.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import AppMageAccountService from "../src/server/services/AppMageAccountService.js";
import { memoryLogins } from "../src/server/services/appmage-account-logins.js";
import { CARRY_OVER_RELATIVE, readCarriedSignIn } from "../src/server/helpers/account-carry-over.js";

const BASE = "http://portal.test:4035";
const CARRIED = "SYNTHETIC-carried-refresh-0123456789";
const ACCOUNT = { email: "person@example.invalid", name: "Test Person", subscriptionId: "s1" };
const ENROLLMENT = { machineId: "m-new", subscriptionId: "s1", agentToken: "SYNTHETIC-agent-jwt" };

const dirs = [];
after(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))));
async function tmp(prefix) { const dir = await mkdtemp(path.join(os.tmpdir(), prefix)); dirs.push(dir); return dir; }

async function carriedFile(extra = {}) {
  const file = path.join(await tmp("join-at-install-"), CARRY_OVER_RELATIVE);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, JSON.stringify({ schemaVersion: 1, portalUrl: BASE, account: ACCOUNT, refreshToken: CARRIED, ...extra }), { mode: 0o600 });
  return file;
}

async function harness({ machine = { joined: true, requested: true, enrollment: ENROLLMENT }, attachFailures = 0, agentDown = 0, logins = [], media = "installed", features = ["join-at-install"], codeMachine = null } = {}) {
  const calls = [], notices = [], attached = [], released = [], tries = [];
  const supernet = {
    enrolled: false, machineId: null,
    async getPortalUrl() { return BASE; },
    async releaseUnappliedEnrollment(cfg, base) { released.push({ machineId: cfg.machineId, base }); return { ok: true, released: true }; },
    async attachWithEnrollment(cfg, base, { account, viaInstall = false }) {
      tries.push({ viaInstall });
      if (agentDown > 0) { agentDown -= 1; throw Object.assign(new Error("session agent not started"), { agentUnreachable: true }); }
      if (attachFailures > 0) { attachFailures -= 1; throw new Error("Root1 refused"); }
      attached.push({ cfg, base, account, viaInstall });
      Object.assign(supernet, { enrolled: true, machineId: cfg.machineId, subscriptionId: cfg.subscriptionId });
      return { ok: true };
    },
  };
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const form = Object.fromEntries(new URLSearchParams(init.body || ""));
    calls.push({ path: u.pathname, form });
    const json = (status, body) => ({ ok: status < 300, status, json: async () => body });
    if (u.pathname === "/public/portal/identity") return json(200, { ok: true, product: "osportal", apiVersion: 1, features });
    if (u.pathname === "/public/oauth/token" && form.grant_type === "refresh_token") {
      return json(200, { access_token: "ACCESS-secret", expires_in: 3600, refresh_token: "REFRESH-new-secret", scope: "account store ai sync",
        account: { ...ACCOUNT, userId: "u1" }, ...(form.join === "1" && machine ? { machine } : {}) });
    }
    if (u.pathname === "/public/oauth/token" && form.grant_type === "authorization_code") {
      return json(200, { access_token: "ACCESS-secret", expires_in: 3600, refresh_token: "REFRESH-code-secret", scope: "account store ai sync machine:join",
        account: { ...ACCOUNT, userId: "u1" }, ...(codeMachine ? { machine: codeMachine } : {}) });
    }
    return json(200, {});
  };
  const appServer = {
    io: { emit() {} },
    getService: async (name) => ({ OSSupernet: supernet, OSNotificationService: { async addNotification(n) { notices.push(n); return n; } },
      PlatformCapabilityService: { onConnectivity() { return () => {}; } } })[name] || null,
  };
  const service = new AppMageAccountService(appServer, {});
  const lines = [];
  service.log = Object.fromEntries(["info", "warn", "error", "debug"].map((l) => [l, (...a) => lines.push(`${l} ${a.join(" ")}`)]));
  service.fetchImpl = fetchImpl;
  service.storeOverride = memoryLogins(logins);
  service.openUrlOverride = async (url) => { service.opened = url; };
  service.linkedLoginsDir = await tmp("join-at-install-linked-");
  service.localUserOverride = "alex";
  service.mediaOverride = media;
  service.later = (fn) => setImmediate(fn);
  service.carriedAttachWaits = [0, 0, 0];
  return { service, calls, notices, attached, released, tries, supernet, lines };
}

test("the installed system's first login joins this computer as a new one, with its own name and OS user", async () => {
  const h = await harness();
  const file = await carriedFile({ joinAtInstall: true });
  const result = await h.service.applyCarriedSignIn({ path: file });
  assert.deepEqual(result, { applied: true, joined: true });
  const refresh = h.calls.find((c) => c.form.grant_type === "refresh_token");
  assert.equal(refresh.form.join, "1");
  assert.equal(refresh.form.machine_name, os.hostname().slice(0, 64));
  assert.equal(refresh.form.local_user, "alex");
  assert.equal(h.attached.length, 1, "joined through the one join path");
  assert.equal(h.attached[0].cfg.machineId, "m-new");
  assert.equal(h.attached[0].viaInstall, true, "through Root1's first-join verb, not the administrator's");
  assert.equal(h.released.length, 0);
  const state = await h.service.accountState();
  assert.equal(state.state, "joined-signed-in");
  assert.deepEqual(state.carriedJoin, { state: "joined" });
  assert.equal(h.notices.length, 0);
  assert.ok(!h.lines.join("\n").includes("secret"), "no token in the log");
});

test("a carried sign-in without the consent never asks to join, and a returned join is given back", async () => {
  const h = await harness();
  // The fake portal only joins on join=1, so force a returned join to prove it is never applied.
  h.service.fetchImpl = ((inner) => async (url, init) => {
    const r = await inner(url, init);
    if (!String(url).endsWith("/public/oauth/token")) return r;
    const body = await r.json();
    return { ...r, json: async () => ({ ...body, machine: { joined: true, requested: true, enrollment: ENROLLMENT } }) };
  })(h.service.fetchImpl);
  await h.service.applyCarriedSignIn({ path: await carriedFile() });
  const refresh = h.calls.find((c) => c.form.grant_type === "refresh_token");
  assert.equal(refresh.form.join, undefined);
  assert.equal(h.attached.length, 0);
  assert.deepEqual(h.released.map((r) => r.machineId), ["m-new"]);
  assert.equal((await h.service.accountState()).carriedJoin, undefined);
});

test("refused by the portal (no free seat): signed in, not joined, and the person is told why", async () => {
  const h = await harness({ machine: { joined: false, requested: true, reason: "seat-limit", message: "Your Free plan allows 2 computers." } });
  const result = await h.service.applyCarriedSignIn({ path: await carriedFile({ joinAtInstall: true }) });
  assert.deepEqual(result, { applied: true, joined: false });
  assert.deepEqual((await h.service.accountState()).carriedJoin, { state: "not-joined", reason: "seat-limit" });
  assert.equal(h.notices.length, 1);
  assert.equal(h.notices[0].id, "appmage-account-not-joined");
  assert.match(h.notices[0].text, /free computer seat/u);
});

test("a portal that does not join at all is not taken for a join", async () => {
  const h = await harness({ machine: null });
  const result = await h.service.applyCarriedSignIn({ path: await carriedFile({ joinAtInstall: true }) });
  assert.equal(result.joined, false);
  assert.deepEqual((await h.service.accountState()).carriedJoin, { state: "not-joined", reason: "portal-did-not-join" });
  assert.equal(h.notices[0].id, "appmage-account-not-joined");
});

test("the session agent not started yet: tried again (the request never reached Root1)", async () => {
  const h = await harness({ agentDown: 2 });
  const result = await h.service.applyCarriedSignIn({ path: await carriedFile({ joinAtInstall: true }) });
  assert.deepEqual(result, { applied: true, joined: true });
  assert.equal(h.attached.length, 1);
  assert.equal(h.released.length, 0);
  assert.equal(h.notices.length, 0);
});

test("Root1 refuses (its approval is spent): one attempt, the portal's enrolment is given back, the person is told", async () => {
  const h = await harness({ attachFailures: 99 });
  const result = await h.service.applyCarriedSignIn({ path: await carriedFile({ joinAtInstall: true }) });
  assert.equal(result.joined, false);
  assert.equal(h.tries.length, 1, "Root1's refusal is not retried");
  assert.deepEqual(h.released.map((r) => r.machineId), ["m-new"], "no ghost computer left in the account");
  assert.equal((await h.service.accountState()).joined, false);
  assert.deepEqual((await h.service.accountState()).carriedJoin, { state: "not-joined", reason: "attach-failed" });
  assert.equal(h.notices[0].id, "appmage-account-not-joined");
});

test("the consent is only read from a file that carries a token", async () => {
  assert.equal((await readCarriedSignIn(await carriedFile({ joinAtInstall: true }))).joinAtInstall, true);
  assert.equal((await readCarriedSignIn(await carriedFile({ joinAtInstall: true, refreshToken: undefined }))).joinAtInstall, false);
});

test("live session: the installer's sign-in asks to join the computer it installs, never this one", async () => {
  const h = await harness({ media: "live" });
  const started = await h.service.startSignIn({ join: false, joinAtInstall: true, origin: "installer" });
  assert.equal(started.joinAtInstall, true);
  assert.equal(started.joinRequested, false, "the live session is not joined");
  const url = new URL(h.service.opened);
  assert.equal(url.searchParams.get("join_at_install"), "1");
  assert.ok(url.searchParams.get("scope").split(" ").includes("machine:join"));
  assert.equal(url.searchParams.get("local_user"), null, "the live user is not who will remote-login");
  h.service.endFlow(h.service.flow, "cancelled");
  h.service.flow?.server?.close?.();
  // Installed (or any media but live): no join at install.
  const installed = await harness({ media: "installed" });
  await installed.service.startSignIn({ join: false, joinAtInstall: true });
  assert.equal(new URL(installed.service.opened).searchParams.get("join_at_install"), null);
  installed.service.endFlow(installed.service.flow, "cancelled");
  installed.service.flow?.server?.close?.();
  // A portal that does not offer it would join the live session itself: never asked there.
  const older = await harness({ media: "live", features: [] });
  const personal = await older.service.startSignIn({ join: false, joinAtInstall: true });
  const olderUrl = new URL(older.service.opened);
  assert.equal(olderUrl.searchParams.get("join_at_install"), null);
  assert.ok(!olderUrl.searchParams.get("scope").split(" ").includes("machine:join"));
  assert.equal(personal.joinAtInstall, false);
  assert.equal(personal.joinAtInstallUnavailable, true, "the installer says joining isn't available yet");
  older.service.endFlow(older.service.flow, "cancelled");
  older.service.flow?.server?.close?.();
});

test("live session: an ordinary join is refused, in the browser and the device sign-in alike", async () => {
  const h = await harness({ media: "live" });
  const started = await h.service.startSignIn({ join: true });
  assert.equal(started.joinRequested, false);
  assert.ok(!new URL(h.service.opened).searchParams.get("scope").split(" ").includes("machine:join"));
  h.service.endFlow(h.service.flow, "cancelled");
  h.service.flow?.server?.close?.();
  const d = await harness({ media: "live" });
  d.service.fetchImpl = ((inner) => async (url, init) => {
    if (String(url).endsWith("/device_authorization")) {
      d.calls.push({ path: "/device_authorization", form: Object.fromEntries(new URLSearchParams(init.body)) });
      return { ok: true, status: 200, json: async () => ({ device_code: "dc", user_code: "ABCD-EFGH", verification_uri: `${BASE}/device`, expires_in: 600, interval: 5 }) };
    }
    return inner(url, init);
  })(d.service.fetchImpl);
  await d.service.startDeviceSignIn({ join: true }).catch(() => null);
  const asked = d.calls.find((c) => c.path === "/device_authorization");
  assert.ok(asked, "the device sign-in started");
  assert.ok(!asked.form.scope.split(" ").includes("machine:join"), "the live session is never joined");
  d.service.endDeviceFlow?.(d.service.deviceFlow, "cancelled");
});

test("live session: a join the portal returns anyway is given back, never applied; atInstall comes only from the portal", async () => {
  const h = await harness({ media: "live", codeMachine: { joined: true, requested: true, enrollment: ENROLLMENT } });
  await h.service.exchange({ base: BASE, verifier: "v", redirectUri: "http://127.0.0.1/cb", joinAtInstall: true }, "code");
  assert.equal(h.attached.length, 0);
  assert.deepEqual(h.released.map((r) => r.machineId), ["m-new"]);
  assert.equal((await h.service.handOverForInstall()).joinAtInstall, undefined, "a portal that joined instead never said atInstall");
  const ok = await harness({ media: "live", codeMachine: { joined: false, requested: true, atInstall: true } });
  await ok.service.exchange({ base: BASE, verifier: "v", redirectUri: "http://127.0.0.1/cb", joinAtInstall: true }, "code");
  assert.equal((await ok.service.handOverForInstall()).joinAtInstall, true);
  const notAsked = await harness({ media: "live", codeMachine: { joined: false, requested: true, atInstall: true } });
  await notAsked.service.exchange({ base: BASE, verifier: "v", redirectUri: "http://127.0.0.1/cb", joinAtInstall: false }, "code");
  assert.equal((await notAsked.service.handOverForInstall()).joinAtInstall, undefined, "never kept for a flow that did not ask");
});

test("live session: the hand-over says the sign-in allowed the join only when the portal said so", async () => {
  const live = (scope, extra = {}) => ({ label: "AppMage Account", secret: "REFRESH-live-secret", attributes: { type: "appmage-account", ...ACCOUNT, portalUrl: BASE, scope, ...extra } });
  const h = await harness({ logins: [live("account store ai sync machine:join", { joinAtInstall: "1" })] });
  assert.equal((await h.service.handOverForInstall()).joinAtInstall, true);
  assert.equal((await h.service.signedInAccount()).joinAtInstall, true);
  const scopeOnly = await harness({ logins: [live("account store ai sync machine:join")] });
  assert.equal((await scopeOnly.service.handOverForInstall()).joinAtInstall, undefined, "never inferred from the scope");
});
