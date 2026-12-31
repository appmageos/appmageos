// Joining this computer to an AppMage account needs an administrator of this computer (2026-12-07).
// Before: any signed-in person could join it (signIn with join, the joining key), release it,
// leave the account on sign-out or change who may remote-login to it. Now each needs an elevation
// token with the account.machine scope (the desktop's administrator prompt) and Root1's
// org.appmage.account.manage-machine through the session agent; personal sign-in stays open.
// The check never records an elevation need, so the Assistant never asks for this password.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import AppMageAccountRpc from "../src/server/rpc/AppMageAccountRpc.js";
import SupernetRpc from "../src/server/rpc/SupernetRpc.js";
import UpdateRpc from "../src/server/rpc/UpdateRpc.js";
import AppMageAccountService from "../src/server/services/AppMageAccountService.js";
import OSElevationService from "../src/server/services/OSElevationService.js";
import OSSupernet from "../src/server/services/OSSupernet.js";
import OSUpdateService from "../src/server/services/OSUpdateService.js";
import { elevationNeeds } from "../src/server/helpers/elevation-needs.js";

function elevationService() {
  const svc = Object.create(OSElevationService.prototype);
  svc.activeElevations = new Map();
  svc.secret = "test-secret";
  return svc;
}

function harness({ enrolled = false, rootRefuses = false, admin = false } = {}) {
  const elevation = elevationService();
  const rootCalls = [];
  const serviceCalls = [];
  const account = {
    async machine() { return { enrolled, machineId: enrolled ? "m1" : null }; },
    async status() { return { ok: true, signedIn: false }; },
    async startSignIn(o) { serviceCalls.push(["startSignIn", o]); return { ok: true, started: true, joinRequested: o.join }; },
    async startDeviceSignIn(o) { serviceCalls.push(["startDeviceSignIn", o]); return { ok: true, started: true, joinRequested: o.join }; },
    async signOut(o) { serviceCalls.push(["signOut", o]); return { ok: true }; },
    async releaseMachine(o) { serviceCalls.push(["releaseMachine", o]); return { ok: true, released: true }; },
    async setRemoteLogin(o) { serviceCalls.push(["setRemoteLogin", o]); return { ok: true }; },
    async setRemoteLoginUser(o) { serviceCalls.push(["setRemoteLoginUser", o]); return { ok: true }; },
  };
  const supernet = {
    async attachWithKey(key) { serviceCalls.push(["attachWithKey", key]); return { ok: true }; },
    async detach() { serviceCalls.push(["detach"]); return { ok: true }; },
    async getStatus() { return { enrolled }; },
    async setPortalUrl(url) { serviceCalls.push(["setPortalUrl", url]); },
    async getPortalUrl() { return "https://portal.test"; },
  };
  const root = { async run(args) { rootCalls.push(args); if (rootRefuses) throw new Error("Administrator authentication is required."); return { ok: true }; } };
  const identity = { getCurrentUser: () => ({ userId: "1000", username: "kid", uid: 1000, roles: admin ? ["os:user", "os:admin"] : ["os:user"] }) };
  const services = { OSElevationService: elevation, AppMageAccountService: account, OSSupernet: supernet, Root1ClientService: root, OSIdentityService: identity, OSUpdateService: { async setPreferences(p) { serviceCalls.push(["setPreferences", p]); return { ok: true }; } } };
  const appServer = { getService: async (name) => services[name], io: { emit() {} } };
  const make = (Rpc) => { const rpc = Object.create(Rpc.prototype); rpc.appServer = appServer; return rpc; };
  const grant = (scopes) => elevation.grantElevation({ user: { userId: "1000", username: "admin" }, appId: "org.appmage.Settings", windowId: null, scopes, reason: "", method: "polkit-password" });
  return { account: make(AppMageAccountRpc), supernetRpc: make(SupernetRpc), updateRpc: make(UpdateRpc), elevation, rootCalls, serviceCalls, grant };
}

const noToken = {};

test("a non-administrator cannot release this computer or change its remote logins without approval", async () => {
  const h = harness();
  for (const [method, input] of [["releaseMachine", {}], ["setRemoteLogin", { id: "joined", enabled: false }], ["setRemoteLoginUser", { id: "joined", osUser: "kid" }], ["signOut", { removeMachine: true }]]) {
    const out = await h.account[method](input, noToken);
    assert.equal(out.ok, false, method);
    assert.equal(out.code, "ADMIN_REQUIRED", method);
    assert.equal(out.needsAdministrator, true, method);
    assert.match(out.error, /administrator of this computer/);
  }
  assert.deepEqual(h.serviceCalls, [], "nothing reached the portal or the computer");
  assert.deepEqual(h.rootCalls, []);
});

test("asking to join without an administrator's approval is refused; personal sign-in still works", async () => {
  const h = harness();
  const refused = await h.account.signIn({ join: true }, noToken);
  assert.equal(refused.code, "ADMIN_REQUIRED");
  const refusedDevice = await h.account.signInOnAnotherDevice({ join: true }, noToken);
  assert.equal(refusedDevice.code, "ADMIN_REQUIRED");
  assert.deepEqual(h.serviceCalls, []);

  const personal = await h.account.signIn({ join: false }, noToken);
  assert.equal(personal.ok, true);
  const unasked = await h.account.signIn({}, noToken);
  assert.equal(unasked.ok, true);
  assert.equal(unasked.joinSkipped, "needs-administrator", "left out, it signs in for personal use and says why");
  assert.deepEqual(h.serviceCalls.map(([, o]) => o.join), [false, false]);
  assert.deepEqual(h.rootCalls, [], "personal sign-in needs no administrator");
});

test("signing out without leaving the account needs no administrator", async () => {
  const h = harness();
  assert.equal((await h.account.signOut({}, noToken)).ok, true);
  assert.deepEqual(h.serviceCalls, [["signOut", {}]]);
});

test("signing out while the keyring is locked answers that it isn't done, and why", async () => {
  const h = harness();
  const service = Object.create(AppMageAccountService.prototype);
  service.storeOverride = { list: async () => { throw Object.assign(new Error("Your keyring is locked; unlock it (Wallet) and try again."), { code: "KEYRING_LOCKED" }); } };
  h.account.service = async () => service;
  const out = await h.account.signOut({}, noToken);
  assert.deepEqual([out.ok, out.code], [false, "KEYRING_LOCKED"]);
  assert.match(out.error, /unlock it/);
});

test("an administrator's approval is checked by Root1 and then joins, releases and changes remote logins", async () => {
  const h = harness();
  const { elevationToken, elevation } = h.grant(["account.machine"]);
  const ctx = { elevationToken };
  const join = await h.account.signIn({ join: true }, ctx);
  assert.equal(join.ok, true);
  assert.deepEqual(h.serviceCalls[0], ["startSignIn", { join: true, joinApprovedUntil: elevation.expiresAt }]);
  assert.equal((await h.account.releaseMachine({}, ctx)).ok, true);
  assert.equal((await h.account.setRemoteLogin({ id: "account-admin", enabled: false }, ctx)).ok, true);
  assert.deepEqual(h.rootCalls, [["machine-account-authorize"], ["machine-account-authorize"], ["machine-account-authorize"]]);
  // Already joined: signing in again never asks to join.
  const joined = harness({ enrolled: true });
  assert.equal((await joined.account.signIn({ join: true }, noToken)).ok, true);
  assert.equal(joined.serviceCalls[0][1].join, false);
});

test("Root1 has the last word: its refusal stops the change", async () => {
  const h = harness({ rootRefuses: true });
  const { elevationToken } = h.grant(["account.machine"]);
  const out = await h.account.releaseMachine({}, { elevationToken });
  assert.equal(out.code, "ADMIN_REQUIRED");
  assert.deepEqual(h.serviceCalls, []);
});

test("a token for another scope does not approve machine changes", async () => {
  const h = harness();
  const { elevationToken } = h.grant(["settings.system"]);
  assert.equal((await h.account.releaseMachine({}, { elevationToken })).code, "ADMIN_REQUIRED");
});

test("the check never turns into a password request from the Assistant", async () => {
  const h = harness();
  const capture = {};
  await elevationNeeds.run(capture, () => h.account.releaseMachine({}, noToken));
  assert.equal(capture.missing, undefined, "no elevation need recorded: an administrator approves it in Settings");
});

test("the joining key and leaving through Supernet need an administrator too", async () => {
  const h = harness();
  await assert.rejects(h.supernetRpc.attachWithKey({ joiningKey: "AAAAA-BBBBB-CCCCC-DDDDD" }, noToken), (e) => e.code === "ADMIN_REQUIRED");
  await assert.rejects(h.supernetRpc.detach({}, noToken), (e) => e.code === "ADMIN_REQUIRED");
  assert.deepEqual(h.serviceCalls, []);
  const { elevationToken } = h.grant(["account.machine"]);
  await h.supernetRpc.attachWithKey({ joiningKey: "AAAAA-BBBBB-CCCCC-DDDDD" }, { elevationToken });
  assert.deepEqual(h.serviceCalls, [["attachWithKey", "AAAAA-BBBBB-CCCCC-DDDDD"]]);
});

// Owner S7 (machine-groups-and-sync.md, 2026-12-13): only an administrator puts this computer on the
// private network or takes it off. Since the cutover (appmage-mesh-network.md P4-AC2, PAR-5) that is
// MeshRpc.setEnabled (mesh.manage, tests/mesh-control.test.js); the baseline VPN's SupernetRpc
// enable/disable/retrySupernet/disableSupernet are gone, not kept as aliases.
test("SupernetRpc has no baseline VPN on/off methods left (S7 lives in MeshRpc.setEnabled)", () => {
  const h = harness();
  for (const method of ["enable", "disable", "retrySupernet", "disableSupernet"]) {
    assert.equal(typeof h.supernetRpc[method], "undefined", method);
  }
});

test("status says whether machine-level controls need an administrator", async () => {
  assert.deepEqual((await harness().account.status()).machineAdmin, { administrator: false, needsAdministrator: true, scope: "account.machine" });
  assert.equal((await harness({ admin: true }).account.status()).machineAdmin.needsAdministrator, false);
});

test("account.machine is a known elevation scope", () => {
  assert.deepEqual(elevationService().normalizeScopes(["account.machine"]), ["account.machine"]);
});

// The 2026-12-07 live finding: Settings › Portal connection was refused even for an unlocked
// administrator, because the session server called Root1 directly and polkit could never prompt.
test("portal and update policy go through the administrator window and the session agent", async () => {
  const h = harness();
  await assert.rejects(h.supernetRpc.setPortalUrl({ url: null }, noToken), (e) => e.code === "ADMIN_REQUIRED");
  await assert.rejects(h.updateRpc.setPreferences({ checkAutomatically: true }, noToken), (e) => e.code === "ADMIN_REQUIRED");
  assert.deepEqual(h.serviceCalls, []);

  const runs = [];
  const root = { async run(args, opts) { runs.push(args); return { ok: true }; } };
  const appServer = { getService: async (name) => (name === "Root1ClientService" ? root : null) };
  const supernet = Object.create(OSSupernet.prototype);
  supernet.appServer = appServer; supernet.enrolled = false;
  await supernet.setPortalUrl(null);
  const update = Object.create(OSUpdateService.prototype);
  update.appServer = appServer;
  await update.setPreferences({ checkAutomatically: false });
  assert.deepEqual(runs, [["system-portal-set", ""], ["system-update-set-preferences", "{\"checkAutomatically\":false}"]]);
});

test("enrolling and leaving the machine agent go through the session agent, never a direct rootctl call", () => {
  const source = fs.readFileSync(new URL("../src/server/services/OSSupernet.js", import.meta.url), "utf8");
  assert.match(source, /_rootAdmin\(\[viaInstall \? 'remote-agent-enroll-install' : 'remote-agent-enroll', agentConfig, String\(agentToken\)\]/);
  assert.match(source, /_rootAdmin\(\['remote-agent-clear'\]/);
  assert.doesNotMatch(source, /_runRootCtl\(\['remote-agent-(enroll|clear)'/);
  assert.doesNotMatch(source, /ROOTCTL, \['system-portal-set'/);
});

test("a sign-in that joins ends when the administrator's approval does", () => {
  assert.equal(AppMageAccountService.flowExpiry(10_000, true, 4_000), 4_000);
  assert.equal(AppMageAccountService.flowExpiry(10_000, false, 4_000), 10_000);
  assert.equal(AppMageAccountService.flowExpiry(10_000, true, null), 10_000);
});
