// Leaving the account (reported on a test laptop, 2026-12-08): a person signed out of their AppMage
// Account, then tried to leave it. Nothing happened and nothing said why: Leave only existed on a signed-in
// login's row and releaseMachine refused without one (ACCOUNT_SIGN_IN_REQUIRED, swallowed into
// { ok: false } with no log line), so the computer stayed joined, Portal Connection stayed locked
// and Quick Settings kept saying connected. Joining is the computer's: leaving needs an
// administrator, never a sign-in, and the computer tells the portal itself (its agent token).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import AppMageAccountService from "../src/server/services/AppMageAccountService.js";
import OSSupernet, { portalLeaveReason } from "../src/server/services/OSSupernet.js";
import { memoryLogins } from "../src/server/services/appmage-account-logins.js";
import { describeAccountState } from "../src/server/helpers/account-state.js";

const BASE = "http://portal.test:4035";
const quiet = () => {
  const lines = [];
  const at = (level) => (...args) => lines.push(`${level} ${args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")}`);
  return { lines, log: { info: at("info"), warn: at("warn"), error: at("error"), debug: at("debug") } };
};

/** AppMageAccountService on a joined computer whose person signed out (no logins). */
function signedOutJoined({ leaveOutcome = { ok: true }, logins = [] } = {}) {
  const supernet = {
    enrolled: true, subscriptionId: "s1", machineId: "m1", account: { name: "Omnix", email: "admin@omnix.example" },
    detachCalls: [], leaves: 0,
    async getPortalUrl() { return BASE; },
    async leavePortal() { this.leaves += 1; return leaveOutcome; },
    async detach(options = {}) { this.detachCalls.push(options); this.enrolled = false; this.machineId = null; this.subscriptionId = null; this.account = null; return { ok: true, problems: [] }; },
    async _hasPendingPortalLeave() { return this.detachCalls.some((o) => o.pendingPortalLeave); },
  };
  const portal = { rpc: [] };
  const service = new AppMageAccountService({ io: { emit() {} }, getService: async (n) => (n === "OSSupernet" ? supernet : null) }, {});
  const { lines, log } = quiet();
  service.log = log;
  service.fetchImpl = async (url, init) => {
    const u = new URL(url);
    if (u.pathname === "/public/oauth/token") return { ok: true, status: 200, json: async () => ({ access_token: "ACCESS-x", expires_in: 3600, refresh_token: "REFRESH-x" }) };
    if (u.pathname === "/rpc") { portal.rpc.push(JSON.parse(init.body).method); return { ok: true, status: 200, json: async () => ({ result: { ok: true } }) }; }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  service.storeOverride = memoryLogins(logins);
  return { service, supernet, portal, lines };
}

test("signed out, a joined computer still leaves: the computer tells the portal itself", async () => {
  const { service, supernet, portal, lines } = signedOutJoined();
  const out = await service.releaseMachine({});
  assert.equal(out.ok, true);
  assert.equal(out.released, true);
  assert.equal(out.portalNotified, true);
  assert.equal(supernet.leaves, 1, "the portal is told with the computer's own key");
  assert.deepEqual(portal.rpc, [], "no sign-in was needed");
  assert.equal(supernet.detachCalls.length, 1, "and it left here");
  assert.equal(supernet.detachCalls[0].pendingPortalLeave, undefined);
  assert.ok(lines.some((l) => /^info Leaving the account: machine m1, nobody signed in/.test(l)), "the attempt is logged");
  assert.ok(lines.some((l) => /^info This computer left its account \(machine m1, portal told by the machine\)/.test(l)));
});

test("the portal unreachable: it leaves here anyway, keeps the leave for later, and says so", async () => {
  const { service, supernet, lines } = signedOutJoined({ leaveOutcome: { ok: false, reason: "unreachable", error: "connect ECONNREFUSED", portalUrl: BASE } });
  const out = await service.releaseMachine({});
  assert.equal(out.released, true);
  assert.equal(out.portalNotified, false);
  assert.equal(out.portalPending, true);
  assert.match(out.next, /could not be reached \(connect ECONNREFUSED\).*tell it, which it does by itself/);
  assert.deepEqual(supernet.detachCalls[0].pendingPortalLeave, { portalUrl: BASE, reason: "unreachable" });
  assert.ok(lines.some((l) => /^warn This computer left its account here only/.test(l)));
  const state = await service.accountState();
  assert.equal(state.state, "not-joined");
  assert.equal(state.portalLocked, false, "the portal address can change now");
  assert.equal(state.portalLeavePending, true);
});

test("the portal refuses the computer's key: a signed-in login of this account releases it instead", async () => {
  const { service, supernet, portal } = signedOutJoined({
    leaveOutcome: { ok: false, reason: "token-refused", status: 401 },
    logins: [{ secret: "REFRESH-1", attributes: { email: "admin@omnix.example", subscriptionId: "s1", portalUrl: BASE, scope: "account" } }],
  });
  const out = await service.releaseMachine({});
  assert.equal(out.portalNotified, true);
  assert.deepEqual(portal.rpc, ["MachineRpc.release"]);
  assert.equal(supernet.detachCalls.length, 1);
});

test("refused everywhere: it leaves here and says to remove it in the portal (no silent no-op)", async () => {
  const { service, supernet } = signedOutJoined({ leaveOutcome: { ok: false, reason: "token-refused", status: 401 } });
  const out = await service.releaseMachine({});
  assert.equal(out.portalNotified, false);
  assert.equal(out.portalPending, false);
  assert.match(out.next, /no longer accepts this computer's own key.*Machines page/);
  assert.equal(supernet.detachCalls[0].pendingPortalLeave, undefined, "a refused key is not retried");
});

test("not joined: leaving says so instead of doing nothing", async () => {
  const { service, supernet } = signedOutJoined();
  supernet.enrolled = false;
  supernet.machineId = null;
  await assert.rejects(service.releaseMachine({}), (e) => e.code === "ACCOUNT_NOT_JOINED");
});

test("one wording of joined and signed in or out, for every surface", async () => {
  const { service } = signedOutJoined();
  const state = await service.accountState();
  assert.equal(state.state, "joined-signed-out");
  assert.equal(state.summary, "This computer is joined to Omnix (admin@omnix.example); you're signed out.");
  assert.equal(state.canLeave, true);
  assert.equal(state.portalLocked, true);
  const st = await service.status();
  assert.equal(st.signedIn, false);
  assert.equal(st.joined, true);
  assert.equal(st.accountState.state, "joined-signed-out");
  assert.match(st.next, /stays joined while you're signed out/);
  assert.equal(describeAccountState({ joined: true, signedIn: true, machineAccountSignedIn: true }).summary, "This computer is joined to an AppMage Account; you're signed in.");
  assert.equal(describeAccountState({ joined: true, signedIn: true }).state, "joined-signed-in-other");
  assert.equal(describeAccountState({ signedIn: true }).state, "signed-in-not-joined");
  assert.equal(describeAccountState({}).state, "not-joined");
});

// ── OSSupernet: the computer's own leave, the local part, and telling the portal later ──
async function supernetIn(dir, { fetchImpl, rootAdmin = async () => ({ ok: true }) } = {}) {
  const { lines, log } = quiet();
  const s = new OSSupernet({ log, io: null, getService: async () => null }, {});
  s.paths = {
    agentConfig: path.join(dir, "agent-config.json"), agentToken: path.join(dir, "agent-token"),
    machineAccount: path.join(dir, "machine-account.json"), portalLeavePending: path.join(dir, "portal-leave-pending.json"),
  };
  s.fetchImpl = fetchImpl;
  s.mesh = { state: async () => ({ ok: false, code: "MESH_OFF" }) };
  s._rootAdmin = rootAdmin;
  s.getPortalUrl = async () => BASE;
  await fs.writeFile(s.paths.agentConfig, JSON.stringify({ machineId: "m1", subscriptionId: "s1", portalUrl: BASE }));
  await fs.writeFile(s.paths.agentToken, "AGENT-TOKEN");
  Object.assign(s, { enrolled: true, machineId: "m1", subscriptionId: "s1" });
  return { s, lines };
}

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), "account-leave-"));
const respond = (status, body) => ({ ok: status < 300, status, json: async () => body });

test("the computer's own leave: Bearer agent token to /public/machine/leave, each answer classified", async () => {
  const dir = await tmp();
  const seen = [];
  let answer = respond(200, { ok: true, released: true });
  const { s } = await supernetIn(dir, { fetchImpl: async (url, init) => { seen.push([url, init.method, init.headers.Authorization]); if (answer instanceof Error) throw answer; return answer; } });
  assert.deepEqual(await s.leavePortal(), { ok: true, alreadyReleased: false, portalUrl: BASE });
  assert.deepEqual(seen[0], [`${BASE}/public/machine/leave`, "POST", "Bearer AGENT-TOKEN"]);
  answer = respond(404, {});
  assert.equal((await s.leavePortal()).reason, "unsupported");
  answer = respond(401, { ok: false });
  assert.equal((await s.leavePortal()).reason, "token-refused");
  answer = new Error("fetch failed");
  const down = await s.leavePortal();
  assert.equal(down.reason, "unreachable");
  assert.match(portalLeaveReason(down), /could not be reached \(fetch failed\)/);
  await fs.rm(dir, { recursive: true, force: true });
});

test("leaving here never swallows a failure: a refused machine-agent cleanup is reported", async () => {
  const dir = await tmp();
  const { s, lines } = await supernetIn(dir, { rootAdmin: async () => { throw new Error("Not authorized"); } });
  const out = await s.detach();
  assert.equal(out.ok, true);
  assert.deepEqual(out.problems, ["the machine agent could not be cleared: Not authorized"]);
  assert.equal(s.enrolled, false);
  await assert.rejects(fs.access(s.paths.agentToken), "the enrolment files are gone");
  assert.ok(lines.some((l) => /^warn OSSupernet: left the account here .* with problems/.test(l)));
  await fs.rm(dir, { recursive: true, force: true });
});

// P4-AC2: joining and leaving reach Root1 only through the machine agent's enrolment; Root1 turns
// the mesh on or off with it (machine_agent.py mesh reconcile). No baseline VPN call is left.
test("joining and leaving ask Root1 only for the machine agent's enrolment, nothing else", async () => {
  const dir = await tmp();
  const asked = [];
  const { s } = await supernetIn(dir, { rootAdmin: async (args) => { asked.push(args[0]); return { ok: true }; } });
  s.enrolled = false;
  await s.attachWithEnrollment({ machineId: "m2", subscriptionId: "s1", agentToken: "T", agentManagerUrl: "https://agent.test",
    supernet: { enabled: true, managementUrl: "https://old-vpn.test", setupKey: "SETUP-secret" } }, BASE);
  const config = JSON.parse(await fs.readFile(s.paths.agentConfig, "utf8"));
  assert.deepEqual(Object.keys(config).sort(), ["accountName", "agentManagerUrl", "enrolledAt", "machineId", "portalUrl", "subscriptionId"]);
  await s.detach();
  assert.deepEqual(asked, ["remote-agent-enroll", "remote-agent-clear"]);
  assert.equal(typeof s.retrySupernet, "undefined");
  await fs.rm(dir, { recursive: true, force: true });
});

test("a leave the portal missed is kept (0600) and told later, then forgotten", async () => {
  const dir = await tmp();
  let up = false;
  const { s } = await supernetIn(dir, { fetchImpl: async () => { if (!up) throw new Error("ECONNREFUSED"); return respond(200, { ok: true, released: true }); } });
  await s.detach({ pendingPortalLeave: { portalUrl: BASE, reason: "unreachable" } });
  const kept = JSON.parse(await fs.readFile(s.paths.portalLeavePending, "utf8"));
  assert.deepEqual([kept.machineId, kept.subscriptionId, kept.agentToken, kept.portalUrl], ["m1", "s1", "AGENT-TOKEN", BASE]);
  assert.equal((await fs.stat(s.paths.portalLeavePending)).mode & 0o777, 0o600);
  assert.equal((await s.getStatus()).portalLeavePending, true, "Settings can say the portal still has to hear it");
  assert.equal((await s.retryPortalLeave()).pending, true, "still unreachable: kept");
  up = true;
  const told = await s.retryPortalLeave();
  assert.equal(told.ok, true);
  await assert.rejects(fs.access(s.paths.portalLeavePending), "told: forgotten");
  await fs.rm(dir, { recursive: true, force: true });
});

test("the portal address stays locked while joined and says how to unlock it", async () => {
  const dir = await tmp();
  const { s } = await supernetIn(dir);
  await assert.rejects(s.setPortalUrl("https://other.example"), (e) => e.code === "ACCOUNT_JOINED" && /Leave the account first to change the portal/.test(e.message));
  await fs.rm(dir, { recursive: true, force: true });
});

test("the account a computer joined is remembered for 'joined to <account>' and forgotten on leave", async () => {
  const dir = await tmp();
  const { s } = await supernetIn(dir);
  await s.rememberAccount({ name: "Omnix", email: "admin@omnix.example", subscriptionId: "s1" });
  assert.deepEqual(await s._readMachineAccount(), { name: "Omnix", email: "admin@omnix.example" });
  await s.detach();
  assert.equal(s.account, null);
  assert.equal(await s._readMachineAccount(), null);
  await fs.rm(dir, { recursive: true, force: true });
});

// Live on the VM and a test laptop: the user is in wheel, yet status().machineAdmin said they weren't, so
// the card offered no Unlock ("An administrator must unlock Settings") and Leave stayed out of reach.
test("an administrator in the administrators group is one, the same rule the unlock applies", async () => {
  const { isComputerAdministrator } = await import("../src/server/helpers/machine-account-admin.js");
  const user = { username: "alex", uid: 1000, roles: ["user"] }; // session roles carry no os:admin
  const services = (inWheel) => ({
    OSIdentityService: { getCurrentUser: () => user, isUserInAdminGroup: () => inWheel },
    OSElevationService: { canAttemptElevation: (u) => u.roles?.includes("os:admin") || u.uid === 0 || inWheel },
  });
  const appServer = (inWheel) => ({ getService: async (n) => services(inWheel)[n] || null });
  assert.equal(await isComputerAdministrator(appServer(true)), true);
  assert.equal(await isComputerAdministrator(appServer(false)), false);
});

test("a computer joined before names were kept learns its account's name from its own account's sign-in", async () => {
  const remembered = [];
  const supernet = { enrolled: true, subscriptionId: "s1", machineId: "m1", account: null, async getPortalUrl() { return BASE; },
    async rememberAccount(a) { remembered.push(a); this.account = { name: a.name, email: a.email }; } };
  const service = new AppMageAccountService({ io: { emit() {} }, getService: async (n) => (n === "OSSupernet" ? supernet : null) }, {});
  service.log = quiet().log;
  service.storeOverride = memoryLogins();
  await service.applyGrant(BASE, { refresh_token: "R", access_token: "A", expires_in: 60, scope: "account", account: { email: "other@x.example", subscriptionId: "s2" } });
  assert.deepEqual(remembered, [], "another account's login never names this computer's account");
  service.storeOverride.items.length = 0; // unlinked (one AppMage account per local login)
  await service.applyGrant(BASE, { refresh_token: "R2", access_token: "A2", expires_in: 60, scope: "account", account: { email: "admin@omnix.example", name: "Omnix", subscriptionId: "s1" } });
  assert.deepEqual(remembered.map((a) => a.email), ["admin@omnix.example"]);
  assert.equal((await service.accountState()).account, "Omnix (admin@omnix.example)");
});

// §21 #4 (2026-12-13): Root1 writes the enrolment per computer, but each session read only its own
// per-login copy, so a second person on a joined computer was shown "not joined", their sign-in sent
// no machine id and the portal could not refuse a second join. Every session now reads Root1's
// machine-wide summary (/var/lib/appmage/machine-enrollment.json: no token, no signing key).
test("a second person's session reads the computer's machine-wide enrolment", async () => {
  const dir = await tmp();
  const { log } = quiet();
  const s = new OSSupernet({ log, io: null, getService: async () => null }, {});
  s.paths = {
    agentConfig: path.join(dir, "agent-config.json"), agentToken: path.join(dir, "agent-token"),
    machineAccount: path.join(dir, "machine-account.json"), portalLeavePending: path.join(dir, "portal-leave-pending.json"),
    machineEnrollment: path.join(dir, "machine-enrollment.json"),
  };
  s.getPortalUrl = async () => BASE;
  s._isAgentConnected = async () => false;
  s.mesh = { state: async () => ({ ok: false, code: "MESH_OFF" }) };
  s.retryPortalLeave = async () => {};
  await s.initialize();
  assert.equal(s.enrolled, false);
  // Another person joins the computer (Root1 writes the summary); this session sees it without a restart.
  await fs.writeFile(s.paths.machineEnrollment, JSON.stringify({ machineId: "m1", subscriptionId: "s1", portalUrl: BASE, accountName: "Home" }));
  const st = await s.getStatus();
  assert.equal(st.enrolled, true);
  assert.equal(st.machineId, "m1");
  assert.equal(st.subscriptionId, "s1");
  assert.deepEqual(st.account, { name: "Home", email: "" });
  await assert.rejects(s.attachWithKey("AAAAA-BBBBB-CCCCC-DDDDD"), /Already/, "a joined computer is never joined again from this session");
  await s.destroy();
  // A fresh session (another login) starts joined.
  const t = new OSSupernet({ log, io: null, getService: async () => null }, {});
  Object.assign(t, { paths: s.paths, getPortalUrl: s.getPortalUrl, _isAgentConnected: s._isAgentConnected, mesh: s.mesh, retryPortalLeave: s.retryPortalLeave });
  await t.initialize();
  assert.equal(t.enrolled, true);
  assert.equal(t.subscriptionId, "s1");
  await t.destroy();
  await fs.rm(dir, { recursive: true, force: true });
});

// 0.3.0 test laptop, 2026-12-18: the installer's carried join ran at first login and Quick Settings kept
// "Not joined", because only SupernetRpc announced a join. Every join announces itself now.
test("regression: joining announces pro-status-changed, whichever path joined", async () => {
  const dir = await tmp();
  const prev = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = dir;
  try {
    const { log } = quiet();
    const emitted = [];
    const s = new OSSupernet({ log, io: { emit: (name, body) => emitted.push([name, body]) }, getService: async () => null }, {});
    s.paths = {
      agentConfig: path.join(dir, "agent-config.json"), agentToken: path.join(dir, "agent-token"),
      machineAccount: path.join(dir, "machine-account.json"), portalLeavePending: path.join(dir, "portal-leave-pending.json"),
    };
    s._rootAdmin = async () => ({ ok: true });
    s.getStatus = async () => ({ enrolled: s.enrolled, machineId: s.machineId });
    await s.attachWithEnrollment({ machineId: "m9", subscriptionId: "s9", agentToken: "T" }, BASE, { viaInstall: true });
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(emitted.find(([name]) => name === "pro-status-changed")?.[1], { enrolled: true, machineId: "m9" });
  } finally {
    if (prev === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = prev;
    await fs.rm(dir, { recursive: true, force: true });
  }
});
