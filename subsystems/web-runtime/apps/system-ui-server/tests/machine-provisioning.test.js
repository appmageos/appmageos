// Plan-driven first-boot provisioning (cloud-try-compute-pool.md §5.4): metadata reference ->
// machine portal -> one exchange -> enrolment with the joining key -> machine policy -> the account
// session handed to the OS user. Everything outside is a fake; the order and the files are real.
import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { MachineProvisioning, devIncusMetadata, checkPlan, APPLIED_MARKER, FAILED_MARKER, NO_SCREEN_LOCK, PLAN_IN_FORCE, PROVISIONING_KEYS, provisionedSignInPath } from "../src/server/services/provisioning/MachineProvisioning.js";
import { BOOT_SWITCHES, MACHINE_FEATURE_WORDS, MACHINE_POLICY_PATH, assertMachineFeature, machineBootAllowed, machineFeatureAllowed, machineHasPassword, machineRestrictions } from "../src/server/helpers/machine-policy.js";
import { enrollmentPathsIn } from "../src/server/services/OSSupernet.js";
// Provisioning runs before any login: it writes into the account's /var store (from the resolver) and the
// files move into the home at the first login (user-home-persistence.md section 1b).
const STORE = (uid) => `/fake-store/${uid}`;
const userEnrollmentPaths = (uid) => enrollmentPathsIn(STORE(uid));

const PORTAL = "https://portal.test";
const REF = "R".repeat(43);
const plan = (over = {}) => ({
  version: 1, portalUrl: PORTAL, joiningKey: "ABCDE-FGHJK-MNPQR-STVWX",
  profile: { name: "Trial", config: { features: { mailSend: false, voip: false, chatLinking: false, sync: false, subsystems: false, weird: "no" } } },
  account: { username: "trial-0a1b2c3d", displayName: "AppMageOS trial", subscriptionId: "sub-trials", session: { access_token: "AT", refresh_token: "RT", expires_in: 2100, scope: "ai", account: { subscriptionId: "sub-trials" } } },
  ...over,
});

function world({ meta = { reference: REF, portalUrl: PORTAL, identity: "am-try-0123456789ab" }, exchange = { status: 200, body: { ok: true, plan: plan() } }, enroll = { status: 200, body: { ok: true, machineId: "m-1", subscriptionId: "sub-trials", agentToken: "AGENT.JWT", agentManagerUrl: "wss://am.test" } }, user = { name: "appmage", uid: 1001, gid: 1001 } } = {}) {
  const files = new Map();
  const steps = [];
  let portal = "https://os.appmage.online";
  const deps = {
    metadata: { read: async () => meta },
    portal: { getPortalUrl: async () => portal },
    rootctl: async (args) => {
      steps.push(["rootctl", ...args.map((a) => (files.has(a) ? `<file ${path.basename(a)}>` : a))]);
      if (args[0] === "system-portal-set") portal = args[1];
      if (args[0] === "remote-agent-enroll") steps.push(["agent-token-seen", files.get(args[2])?.text]);
      return "{}";
    },
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      steps.push(["fetch", url, Object.keys(body).sort().join(",")]);
      const r = url.endsWith("/public/machine/provisioning") ? exchange : enroll;
      return { ok: r.status < 400, status: r.status, json: async () => r.body };
    },
    users: { target: async () => user },
    files: {
      exists: async (p) => files.has(p),
      readText: async (p) => { if (!files.has(p)) throw Object.assign(new Error("no file"), { code: "ENOENT" }); return files.get(p).text; },
      write: async (p, text, opts) => { files.set(p, { text, ...opts }); },
      mkdir: async (p, opts) => { steps.push(["mkdir", p, opts.mode.toString(8), opts.uid]); },
      remove: async (p) => { files.delete(p); },
    },
    storeFor: async (uid) => STORE(uid),
    log: { info() {}, warn() {}, error() {} },
  };
  return { prov: new MachineProvisioning(deps), files, steps, deps };
}

test("a provisioned VM: portal set and read back, one exchange, enrolment, policy, session for the user, marker", async () => {
  const { prov, files, steps } = world();
  const out = await prov.run();
  assert.equal(out.status, "applied");
  assert.equal(out.enrolled, true);
  assert.deepEqual(steps.filter((s) => s[0] === "fetch").map((s) => s[1]), [`${PORTAL}/public/machine/provisioning`, `${PORTAL}/public/machine/enroll`]);
  assert.deepEqual(steps.find((s) => s[0] === "fetch")[2], "identity,reference");
  assert.deepEqual(steps.find((s) => s[0] === "rootctl"), ["rootctl", "system-portal-set", PORTAL]);
  // The machine agent got its config through Root1 by file, never the token in argv; temp files gone.
  const enrolStep = steps.find((s) => s[1] === "remote-agent-enroll");
  assert.ok(!enrolStep.includes("AGENT.JWT"));
  assert.equal(steps.find((s) => s[0] === "agent-token-seen")[1], "AGENT.JWT");
  assert.equal(files.has("/run/appmage/provisioning/agent-token"), false);
  // The user's own enrolment view and sign-in hand-off, theirs and private.
  const p = userEnrollmentPaths(1001);
  assert.equal(JSON.parse(files.get(p.agentConfig).text).machineId, "m-1");
  assert.deepEqual([files.get(p.agentToken).text, files.get(p.agentToken).mode, files.get(p.agentToken).uid], ["AGENT.JWT", 0o600, 1001]);
  const signIn = files.get(provisionedSignInPath(STORE(1001)));
  assert.deepEqual([signIn.mode, signIn.uid], [0o600, 1001]);
  assert.equal(JSON.parse(signIn.text).session.refresh_token, "RT");
  assert.equal(JSON.parse(signIn.text).portalUrl, PORTAL);
  // Machine policy: root-owned, only explicit false switches.
  const policy = files.get(MACHINE_POLICY_PATH);
  assert.deepEqual([policy.uid, policy.mode], [0, 0o644]);
  assert.deepEqual(JSON.parse(policy.text).features, { mailSend: false, voip: false, chatLinking: false, sync: false, subsystems: false });
  // The marker holds no secret.
  const marker = files.get(APPLIED_MARKER).text;
  for (const secret of [REF, "AT", "RT", "AGENT.JWT", "ABCDE-FGHJK-MNPQR-STVWX"]) assert.ok(!marker.includes(`"${secret}"`) && !marker.includes(secret + '"'), secret);
});

test("runs once: a second boot only says that the plan is in force", async () => {
  const { prov, steps, files } = world();
  await prov.run();
  assert.ok(files.has(PLAN_IN_FORCE));
  files.delete(PLAN_IN_FORCE); // /run is empty after a restart
  const before = steps.length;
  assert.equal((await prov.run()).status, "already");
  assert.deepEqual(steps.slice(before).map((s) => s[0]), ["mkdir"]);
  assert.ok(files.has(PLAN_IN_FORCE));
  assert.ok(!files.has(NO_SCREEN_LOCK), "an account with a password can lock its screen");
});

test("a later boot without the plan's policy is not in force: the old record alone counts for nothing", async () => {
  for (const policy of [null, "damaged", JSON.stringify({ schemaVersion: 1, provisioning: "failed" })]) {
    const { prov, files } = world();
    await prov.run();
    files.delete(PLAN_IN_FORCE);
    if (policy === null) files.delete(MACHINE_POLICY_PATH); else files.set(MACHINE_POLICY_PATH, { text: policy });
    await assert.rejects(prov.run(), { code: "POLICY_MISSING" });
    assert.deepEqual([files.has(PLAN_IN_FORCE), files.has(FAILED_MARKER)], [false, true]);
  }
});

test("a container's account has no password: the policy says so, and the screen lock stays off at every boot", async () => {
  const { prov, files, deps } = world();
  const container = new MachineProvisioning({ ...deps, passwordless: async () => true });
  await container.run();
  assert.deepEqual(JSON.parse(files.get(MACHINE_POLICY_PATH).text).account, { password: false });
  files.delete(NO_SCREEN_LOCK);
  await prov.run();
  assert.ok(files.has(NO_SCREEN_LOCK));
  const { readFile } = await import("node:fs/promises");
  const lock = await readFile(new URL("../../../../../mkosi.extra/usr/lib/systemd/user/os-shell-lock.service", import.meta.url), "utf8");
  assert.ok(lock.includes(`\nConditionPathExists=!${NO_SCREEN_LOCK}\n`), "every way to lock starts this unit");
});

test("who has no password is told so instead of being asked for one or locked out", async () => {
  const { default: OSElevationService } = await import("../src/server/services/OSElevationService.js");
  const { default: DesktopSessionService } = await import("../src/server/services/DesktopSessionService.js");
  const dir = await mkdtemp(path.join(tmpdir(), "policy-"));
  const file = path.join(dir, "machine-policy.json");
  try {
    assert.equal(await machineHasPassword(file), true);
    for (const account of [null, {}, { password: "no" }, { password: true }]) {
      await writeFile(file, JSON.stringify({ schemaVersion: 1, account }));
      assert.equal(await machineHasPassword(file), true, JSON.stringify(account));
    }
    await writeFile(file, JSON.stringify({ schemaVersion: 1, account: { password: false }, features: {} }));
    assert.deepEqual((await machineRestrictions(file)).off.map((one) => one.feature), ["screenLock", "administratorPassword"], "the Assistant can say it beforehand");
    const ran = [], notices = [];
    const appServer = { getService: async (name) => (name === "OSNotificationService" ? { addNotification: async (n) => { notices.push(n.text); } } : null) };
    const session = Object.assign(Object.create(DesktopSessionService.prototype), { appServer, machinePolicyPath: file, log: { info() {}, warn() {}, error() {} }, processService: { runUserCommand: async (c) => { ran.push(c); return { success: true }; } } });
    assert.deepEqual([(await session.performAction("lock")).code, ran, notices.length], ["NO_PASSWORD", [], 1]);
    const elevation = Object.assign(Object.create(OSElevationService.prototype), { identity: { requireCurrentUser: () => ({ userId: "1", username: "appmage", roles: ["administrator"] }) }, canAttemptElevation: () => true, hasPasswordlessSudo: async () => false, appServer, machinePolicyPath: file, log: { info() {}, warn() {}, error() {} } });
    const answer = await elevation.requestElevation({ appId: "settings", scopes: ["app.launch.elevated"] }).catch((e) => ({ threw: e.message }));
    assert.deepEqual([answer.granted, answer.requiresPassword, answer.code], [false, false, "NO_PASSWORD"], JSON.stringify(answer));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("no reference in the metadata: nothing happens (an ordinary machine)", async () => {
  const { prov, steps, files } = world({ meta: {} });
  assert.equal((await prov.run()).status, "not-provisioned");
  assert.equal(steps.length, 0);
  assert.equal(files.size, 0);
});

test("a reference without a portal URL, or a portal that does not read back, fails loudly before any exchange", async () => {
  const a = world({ meta: { reference: REF, identity: "am-try-1" } });
  await assert.rejects(a.prov.run(), { code: "PORTAL_MISSING" });
  assert.equal(a.steps.filter((s) => s[0] === "fetch").length, 0);
  const b = world();
  b.deps.portal.getPortalUrl = async () => "https://os.appmage.online";
  await assert.rejects(b.prov.run(), { code: "PORTAL_NOT_SET" });
  assert.equal(b.steps.filter((s) => s[0] === "fetch").length, 0);
});

/** Nothing of the plan applied: only the fail-closed policy and the session gate (§14.4). */
function onlyFailClosed(files) {
  assert.deepEqual([...files.keys()].sort(), [FAILED_MARKER, MACHINE_POLICY_PATH].sort());
  assert.equal(JSON.parse(files.get(MACHINE_POLICY_PATH).text).provisioning, "failed");
}

test("a refused exchange applies nothing of the plan and leaves no applied marker (the next boot tries again)", async () => {
  const { prov, files } = world({ exchange: { status: 403, body: { ok: false, error: "invalid-reference" } } });
  await assert.rejects(prov.run(), { code: "EXCHANGE_REFUSED" });
  onlyFailClosed(files);
});

test("enrolment failing still signs the user in (AI works) and records enrolled:false", async () => {
  const { prov, files } = world({ enroll: { status: 402, body: { ok: false, error: "seat-limit" } } });
  const out = await prov.run();
  assert.equal(out.enrolled, false);
  assert.ok(files.has(provisionedSignInPath(STORE(1001))));
  assert.equal(files.has(userEnrollmentPaths(1001).agentToken), false);
});

test("the plan is checked before anything is applied; root and system users are never signed in", async () => {
  assert.throws(() => checkPlan(plan({ version: 2 })), { code: "PLAN_INVALID" });
  assert.throws(() => checkPlan(plan({ joiningKey: "nope" })), { code: "PLAN_INVALID" });
  assert.throws(() => checkPlan(plan({ account: { session: {} } })), { code: "PLAN_INVALID" });
  assert.throws(() => checkPlan({ ...plan(), account: { ...plan().account, osUser: "Bad User" } }), { code: "PLAN_INVALID" });
  const { prov, files } = world({ user: { name: "root", uid: 0, gid: 0 } });
  await assert.rejects(prov.run(), { code: "NO_USER" });
  assert.equal(files.has(provisionedSignInPath(STORE(0))), false);
});

test("devIncus: the reference, the portal and the machine name come from the guest API", async () => {
  const answers = {
    [`/1.0/config/${PROVISIONING_KEYS.reference}`]: [200, `${REF}\n`],
    [`/1.0/config/${PROVISIONING_KEYS.portal}`]: [200, PORTAL],
    "/1.0/meta-data": [200, "#cloud-config\ninstance-id: af6a01c7\nlocal-hostname: am-try-0123456789ab\n"],
  };
  const md = devIncusMetadata({ exists: async () => true, request: async (_s, p) => ({ status: answers[p]?.[0] || 404, body: answers[p]?.[1] || "" }) });
  assert.deepEqual(await md.read(), { reference: REF, portalUrl: PORTAL, identity: "am-try-0123456789ab" });
  const none = devIncusMetadata({ exists: async () => true, request: async () => ({ status: 404, body: "" }) });
  assert.deepEqual(await none.read(), {});
  const noSocket = devIncusMetadata({ exists: async () => false, request: async () => { throw new Error("no"); } });
  assert.deepEqual(await noSocket.read(), {});
});

test("machine policy: one that can't be read turns off what it could govern, until it can be read", { skip: process.getuid?.() === 0 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "policy-"));
  const folder = path.join(dir, "config"); const file = path.join(folder, "machine-policy.json");
  const refused = async (why) => {
    for (const name of Object.keys(MACHINE_FEATURE_WORDS).filter((n) => n !== "installer")) {
      await assert.rejects(assertMachineFeature(name, file), { code: "MACHINE_POLICY", feature: name }, why);
    }
    for (const name of BOOT_SWITCHES) assert.equal(await machineBootAllowed(name, file), false, why);
  };
  try {
    assert.equal(await machineFeatureAllowed("mailSend", file), true, "no folder: no policy");
    await mkdir(folder);
    await writeFile(file, JSON.stringify({ schemaVersion: 1, features: { sync: false } }));
    assert.equal(await machineFeatureAllowed("mailSend", file), true);
    await chmod(folder, 0o600); await refused("closed folder");
    await chmod(folder, 0o755);
    assert.equal(await machineFeatureAllowed("mailSend", file), true, "opened again, with the same time");
    await writeFile(file, "[]"); await refused("not a policy");
    await writeFile(file, '{"features": '); await refused("damaged");
    await rm(file);
    await writeFile(file, "{}", { mode: 0o000 }); await refused("closed file");
    await rm(file);
    assert.equal(await machineFeatureAllowed("mailSend", file), true, "no file: no policy");
  } finally {
    await chmod(folder, 0o755).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});

test("machine policy: an explicit false turns a feature off with plain words; no file allows everything", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "policy-"));
  const file = path.join(dir, "machine-policy.json");
  try {
    assert.equal(await machineFeatureAllowed("mailSend", file), true);
    await writeFile(file, JSON.stringify({ schemaVersion: 1, features: { mailSend: false, sync: false } }));
    await assert.rejects(assertMachineFeature("mailSend", file), { code: "MACHINE_POLICY", message: "Sending mail is turned off on this computer." });
    await assert.rejects(assertMachineFeature(["voip", "sync"], file), { feature: "sync" });
    await assertMachineFeature("voip", file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ─── Re-review 2026-12-13 ──────────────────────────────────────────────────────────────

test("HIGH 2: a plan naming another portal is refused before any state; the machine's portal is never re-pointed", async () => {
  const { prov, files, steps } = world({ exchange: { status: 200, body: { ok: true, plan: plan({ portalUrl: "https://evil.test" }) } } });
  await assert.rejects(prov.run(), { code: "PLAN_PORTAL_MISMATCH" });
  assert.deepEqual(steps.filter((s) => s[1] === "system-portal-set").map((s) => s[2]), [PORTAL], "set once, from the metadata only");
  assert.equal(steps.filter((s) => s[0] === "fetch").length, 1, "no enrolment");
  onlyFailClosed(files); // no plan policy, no session, no applied marker
});

test("HIGH 2: a redirect from the portal is refused, nothing applied", async () => {
  for (const answer of [{ status: 302, redirected: false }, { status: 200, redirected: true }, { status: 200, url: "https://elsewhere.test/public/machine/provisioning" }]) {
    const w = world();
    w.prov.fetch = async (url, init) => {
      w.steps.push(["fetch", url, init.redirect]);
      return { ok: answer.status < 300, status: answer.status, redirected: Boolean(answer.redirected), url: answer.url || url, json: async () => ({ ok: true, plan: plan() }) };
    };
    await assert.rejects(w.prov.run(), { code: "PORTAL_REDIRECT" });
    assert.equal(w.steps.find((s) => s[0] === "fetch")[2], "manual", "redirects are not followed");
    onlyFailClosed(w.files);
  }
});

test("MEDIUM 2: the policy is applied before the session is released; a failed policy leaves no session", async () => {
  const w = world();
  const order = [];
  const write = w.deps.files.write;
  w.deps.files.write = async (p, text, opts) => {
    if (p === MACHINE_POLICY_PATH && w.failPolicy) throw Object.assign(new Error("read-only"), { code: "EROFS" });
    order.push(p);
    return write(p, text, opts);
  };
  await w.prov.run();
  assert.ok(order.indexOf(MACHINE_POLICY_PATH) < order.indexOf(provisionedSignInPath(STORE(1001))), "policy first");
  const f = world();
  const fwrite = f.deps.files.write;
  f.deps.files.write = async (p, text, opts) => {
    if (p === MACHINE_POLICY_PATH) throw Object.assign(new Error("read-only"), { code: "EROFS" });
    return fwrite(p, text, opts);
  };
  await assert.rejects(f.prov.run());
  assert.equal(f.files.has(provisionedSignInPath(STORE(1001))), false, "no session without its policy");
  assert.equal(f.files.has(APPLIED_MARKER), false);
});

// cloud-try §14.4: a provisioned machine whose plan is not applied never shows an unrestricted desktop.
test("a plan that is not applied fails closed: strictest policy, no sign-in, and the marker that stops the session", async () => {
  for (const [what, over] of [
    ["exchange refused", { exchange: { status: 410, body: { ok: false, error: "trial-not-active" } } }],
    ["bad plan", { exchange: { status: 200, body: { ok: true, plan: { ...plan(), joiningKey: "nope" } } } }],
    ["no user", { user: null }],
  ]) {
    const { prov, files } = world(over);
    await assert.rejects(() => prov.run(), undefined, what);
    const policy = JSON.parse(files.get(MACHINE_POLICY_PATH).text);
    assert.equal(policy.provisioning, "failed", what);
    for (const f of ["mailSend", "voip", "chatLinking", "sync", "subsystems", "installer"]) assert.equal(policy.features[f], false, `${what}: ${f}`);
    assert.deepEqual(policy.boot, { installer: false, firstBootSetup: false }, what);
    assert.ok(files.has(FAILED_MARKER), `${what}: the session gate is set`);
    assert.ok(![...files.keys()].some((k) => k.endsWith("provisioned-sign-in.json")), `${what}: no sign-in left`);
    assert.ok(!files.has(APPLIED_MARKER), what);
  }
});

test("a later boot that applies the plan lifts the session gate; a machine without a reference is untouched", async () => {
  const { prov, files } = world();
  files.set(FAILED_MARKER, { text: "{}" });
  assert.equal((await prov.run()).status, "applied");
  assert.ok(!files.has(FAILED_MARKER));
  const plain = world({ meta: {} });
  assert.equal((await plain.prov.run()).status, "not-provisioned");
  assert.equal(plain.files.size, 0);
});

test("appmage-start-session refuses a desktop session while the plan is not applied", async () => {
  const { readFile } = await import("node:fs/promises");
  const script = await readFile(new URL("../../../../../mkosi.extra/usr/local/bin/appmage-start-session", import.meta.url), "utf8");
  const gate = script.indexOf(FAILED_MARKER);
  assert.ok(gate > 0, "the session script checks the failure marker");
  assert.ok(gate < script.indexOf("uwsm"), "before anything of the desktop starts");
  assert.match(script.slice(gate - 200, gate + 400), /exit 1/u);
});
