// Plan-driven first-boot provisioning (cloud-try-compute-pool.md §5.4; installation-and-cloud-init.md
// "Shared provisioning plan"). Generic: nothing here knows why a machine was made.
//
// At first boot, as root, before the greeter (appmage-provisioning.service):
//   1. Read the one-time provisioning reference and the portal URL from the machine's metadata
//      (Incus `user.appmage.provisioning.*` config through /dev/incus; a cloud metadata source
//      plugs in later with the same shape). No reference: nothing to do.
//   2. Make that portal the machine's portal (Root1 system-portal-set), then resolve it the one way
//      the OS ever does, OSSupernet.getPortalUrl(). A reference without a portal URL, or a portal
//      that does not read back, fails loudly: there is no default.
//   3. Exchange the reference, once, with the machine's own name, for the plan:
//      {version:1, portalUrl, joiningKey, profile:{name, config}, account:{username, osUser?, session}}.
//   4. Enrol with the plan's joining key (POST /public/machine/enroll), hand the enrolment to the
//      machine agent through Root1 (remote-agent-enroll), and record it for the OS user who will
//      use the machine, in the files OSSupernet reads.
//   5. Apply the profile's feature switches, its generic boot switches (installer, firstBootSetup)
//      and its lease as the machine policy (root-owned, read by the services that send mail, call,
//      link chats, sync or run subsystems, by the installer and first-boot setup, and by the desktop
//      that shows the lease: helpers/machine-policy.js).
//   6. Leave the account session for that OS user (their own 0600 file); their session applies it
//      as an ordinary AppMage Account sign-in at start (AppMageAccountService.applyProvisionedSignIn).
//   7. Record that it ran (no secrets), so later boots skip it.
//   8. At every boot: once the plan is applied and its policy is there, say so in /run (PLAN_IN_FORCE). What
//      starts a desktop for a trial waits for that and not for the record, which could be from another start.
//
// In a container the account has no password (the container's start program locks it). The policy says so
// (`account.password: false`), and the screen is never locked there: nobody could unlock it.
//
// Fail closed (cloud-try-compute-pool.md §14.4): a machine with a reference whose plan is not
// applied gets the strictest policy (every feature off, no installer, no first-boot setup) and the
// failure marker, which stops any desktop session from starting (appmage-start-session). A later
// boot that applies the plan removes the marker. Without a reference nothing changes.
//
// The reference is spent at the exchange; secrets never reach the journal, argv or the marker.
import { agentConfigFor, enrollmentPathsIn } from "../OSSupernet.js";
import { appmageStateDir, resolveUserDirs } from "../../helpers/user-data-paths.js";
import { MACHINE_POLICY_PATH, BOOT_SWITCHES, MACHINE_FEATURE_WORDS, checkLease } from "../../helpers/machine-policy.js";

export const PROVISIONING_KEYS = Object.freeze({
  reference: "user.appmage.provisioning.reference",
  portal: "user.appmage.provisioning.portal",
});
export const PROVISIONING_STATE_DIR = "/var/lib/appmage/provisioning";
export const APPLIED_MARKER = `${PROVISIONING_STATE_DIR}/plan-applied.json`;
// Present while a provisioned machine's plan is not applied: no desktop session starts.
export const FAILED_MARKER = `${PROVISIONING_STATE_DIR}/plan-failed.json`;
const RUN_DIR = "/run/appmage/provisioning";
export const PLAN_IN_FORCE = `${RUN_DIR}/plan-in-force`;
// While it is there, os-shell-lock.service doesn't start.
export const NO_SCREEN_LOCK = "/run/appmage/no-screen-lock";
// The session reads it from its own state folder; provisioning (before any login) writes it into the account's /var
// store, and it moves into the home at the first login (user-home-persistence.md section 1b).
export const provisionedSignInPath = (dir = appmageStateDir()) => `${dir}/provisioned-sign-in.json`;

const JOINING_KEY_RE = /^[0-9A-Z]{5}(-[0-9A-Z]{5}){3}$/u;
const OS_USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/u;
const NOT_TARGET_USERS = new Set(["root", "greeter", "appmage-agent", "nobody"]);
const trimSlash = (u) => String(u || "").trim().replace(/\/+$/u, "");

export class ProvisioningFailure extends Error {
  constructor(message, code = "PROVISIONING_FAILED") {
    super(message);
    this.code = code;
  }
}

/** The plan as the portal sent it, checked before anything is applied. Throws ProvisioningFailure. */
export function checkPlan(plan) {
  const fail = (what) => { throw new ProvisioningFailure(`The provisioning plan is not usable: ${what}.`, "PLAN_INVALID"); };
  if (!plan || typeof plan !== "object") fail("no plan");
  if (plan.version !== 1) fail(`unknown version ${plan.version}`);
  if (!JOINING_KEY_RE.test(String(plan.joiningKey || ""))) fail("no joining key");
  const session = plan.account?.session;
  if (!session?.access_token || !session?.refresh_token) fail("no account session");
  if (plan.account.osUser != null && !OS_USER_RE.test(String(plan.account.osUser))) fail("bad OS user");
  if (plan.profile != null && typeof plan.profile !== "object") fail("bad profile");
  return plan;
}

export class MachineProvisioning {
  /**
   * @param {object} deps
   * @param {{read: () => Promise<{reference?:string, portalUrl?:string, identity?:string}>}} deps.metadata
   * @param {{getPortalUrl: () => Promise<string>}} deps.portal          OSSupernet (getPortalUrl only)
   * @param {(args:string[]) => Promise<string>} deps.rootctl          appmage-rootctl, argv without secrets
   * @param {(url:string, init:object) => Promise<Response>} deps.fetch
   * @param {{target: (name?:string|null) => Promise<{name:string, uid:number, gid:number}|null>}} deps.users
   * @param {object} deps.files  {exists, readText, write(path, text, {mode, uid, gid}), mkdir(path, {mode, uid, gid}), remove}
   * @param {(uid:number) => Promise<string>} [deps.storeFor]  the account's /var store (resolver), where a not-yet-logged-in account's files wait
   * @param {() => Promise<boolean>} [deps.passwordless]  whether the account of this machine has no password (a container)
   * @param {object} [deps.log]
   */
  constructor({ metadata, portal, rootctl, fetch, users, files, storeFor = async (uid) => (await resolveUserDirs(uid)).store, passwordless = async () => false, log = null }) {
    Object.assign(this, { metadata, portal, rootctl, fetch, users, files, storeFor, passwordless, log });
  }

  async run() {
    const applied = await this.files.exists(APPLIED_MARKER);
    const meta = applied ? null : await this.metadata.read();
    if (!applied && !meta?.reference) return { status: "not-provisioned" };
    try {
      const out = applied ? { status: "already" } : await this.apply(meta);
      await this.putInForce();
      await this.files.remove(FAILED_MARKER);
      return out;
    } catch (err) {
      await this.failClosed(err?.code || "PROVISIONING_FAILED");
      throw err;
    }
  }

  /** Says for this boot that the plan's policy is there; throws when it isn't. */
  async putInForce() {
    let policy;
    try { policy = JSON.parse(await this.files.readText(MACHINE_POLICY_PATH)); } catch { policy = null; }
    if (!policy || policy.schemaVersion !== 1 || policy.provisioning === "failed") throw new ProvisioningFailure("The machine policy of the plan is not there.", "POLICY_MISSING");
    const root = { uid: 0, gid: 0 };
    if (policy.account?.password === false) await this.files.write(NO_SCREEN_LOCK, "", { mode: 0o644, ...root });
    await this.files.mkdir(RUN_DIR, { mode: 0o700, ...root });
    await this.files.write(PLAN_IN_FORCE, "", { mode: 0o600, ...root });
  }

  /**
   * The plan was not applied: the strictest policy, then the marker that keeps a desktop session
   * from starting. Each is tried on its own, so one failing write still leaves the other.
   */
  async failClosed(code) {
    const features = Object.fromEntries(Object.keys(MACHINE_FEATURE_WORDS).map((k) => [k, false]));
    const boot = Object.fromEntries(BOOT_SWITCHES.map((k) => [k, false]));
    const root = { uid: 0, gid: 0 };
    await this.files.mkdir(PROVISIONING_STATE_DIR, { mode: 0o755, ...root }).catch(() => {});
    await this.files.write(FAILED_MARKER, JSON.stringify({ failedAt: new Date().toISOString(), code: String(code).slice(0, 60) }), { mode: 0o644, ...root })
      .catch((err) => this.log?.error?.(`provisioning: failure marker not written: ${err?.code || "WRITE_FAILED"}`));
    await this.files.mkdir(MACHINE_POLICY_PATH.slice(0, MACHINE_POLICY_PATH.lastIndexOf("/")), { mode: 0o755, ...root }).catch(() => {});
    await this.files.write(MACHINE_POLICY_PATH, JSON.stringify({ schemaVersion: 1, profile: null, provisioning: "failed", features, boot, lease: null }), { mode: 0o644, ...root })
      .catch((err) => this.log?.error?.(`provisioning: fail-closed policy not written: ${err?.code || "WRITE_FAILED"}`));
    this.log?.warn?.(`provisioning: plan not applied (${code}); no desktop session will start`);
  }

  async apply(meta) {
    if (!meta.portalUrl) throw new ProvisioningFailure("The machine has a provisioning reference but no portal URL.", "PORTAL_MISSING");
    if (!meta.identity) throw new ProvisioningFailure("The machine's own name is not in its metadata.", "IDENTITY_MISSING");

    // The machine's portal comes from its metadata (the host that made it), never from a plan: a
    // plan naming any other portal is refused before anything is applied (review 2026-12-13, HIGH 2).
    const base = await this.usePortal(meta.portalUrl);
    const plan = checkPlan(await this.exchange(base, meta.reference, meta.identity));
    if (trimSlash(plan.portalUrl) !== base) throw new ProvisioningFailure("The provisioning plan names a different portal from this machine's.", "PLAN_PORTAL_MISMATCH");

    const user = await this.users.target(plan.account.osUser || null);
    if (!user || NOT_TARGET_USERS.has(user.name)) throw new ProvisioningFailure("There is no OS user to sign in on this machine.", "NO_USER");
    const paths = enrollmentPathsIn(await this.storeFor(user.uid));
    await this.files.mkdir(paths.dir, { mode: 0o700, uid: user.uid, gid: user.gid });

    // The machine policy before the session is released (review 2026-12-13, MEDIUM 2): a policy that
    // cannot be applied leaves no sign-in behind. Then the session: AI works even if joining fails.
    await this.applyPolicy(plan.profile);
    await this.files.write(provisionedSignInPath(paths.dir), JSON.stringify({ portalUrl: base, session: plan.account.session, receivedAt: new Date().toISOString() }),
      { mode: 0o600, uid: user.uid, gid: user.gid });
    let enrolment = null;
    try {
      enrolment = await this.enrol(base, plan.joiningKey, user, plan.account);
    } catch (err) {
      this.log?.error?.(`provisioning: joining the account failed: ${err?.code || "ENROL_FAILED"}`);
    }
    await this.files.mkdir(PROVISIONING_STATE_DIR, { mode: 0o755, uid: 0, gid: 0 });
    const marker = { appliedAt: new Date().toISOString(), portalUrl: base, user: user.name, profile: plan.profile?.name || null, machineId: enrolment?.machineId || null, enrolled: Boolean(enrolment) };
    await this.files.write(APPLIED_MARKER, JSON.stringify(marker), { mode: 0o644, uid: 0, gid: 0 });
    this.log?.info?.(`provisioning: applied (user=${user.name}, profile=${marker.profile || "none"}, enrolled=${marker.enrolled})`);
    return { status: "applied", ...marker };
  }

  /** Make `url` the machine's portal, then read it back through the one resolver. */
  async usePortal(url) {
    const wanted = trimSlash(url);
    if (!/^https?:\/\/[^\s/]+/u.test(wanted)) throw new ProvisioningFailure("The provisioning portal URL is not a URL.", "PORTAL_INVALID");
    await this.rootctl(["system-portal-set", wanted]);
    const resolved = trimSlash(await this.portal.getPortalUrl());
    if (resolved !== wanted) throw new ProvisioningFailure(`The machine's portal did not change to ${wanted} (it reads ${resolved}).`, "PORTAL_NOT_SET");
    return resolved;
  }

  /** A POST to the machine's portal, never followed elsewhere: a redirect is refused. */
  async post(url, body) {
    const resp = await this.fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), redirect: "manual" })
      .catch((err) => { throw new ProvisioningFailure("The portal could not be reached.", err?.name === "TimeoutError" ? "PORTAL_TIMEOUT" : "PORTAL_UNREACHABLE"); });
    const moved = resp.redirected || resp.type === "opaqueredirect" || (resp.status >= 300 && resp.status < 400) || (resp.url && !String(resp.url).startsWith(url));
    if (moved) throw new ProvisioningFailure("The portal answered with a redirect; provisioning only talks to this machine's portal.", "PORTAL_REDIRECT");
    return resp;
  }

  async exchange(base, reference, identity) {
    const resp = await this.post(`${base}/public/machine/provisioning`, { reference, identity });
    const body = await resp.json().catch(() => ({}));
    if (!resp.ok || body.ok === false) throw new ProvisioningFailure(`The portal refused the provisioning reference (${resp.status} ${body.error || ""}).`.replace(" )", ")"), "EXCHANGE_REFUSED");
    return body.plan;
  }

  /** Join the account with the plan's key; give the machine agent its config through Root1. */
  async enrol(base, joiningKey, user, account) {
    const resp = await this.post(`${base}/public/machine/enroll`, { key: joiningKey });
    const cfg = await resp.json().catch(() => ({}));
    if (!resp.ok || cfg.ok === false || !cfg.machineId || !cfg.agentToken) throw new ProvisioningFailure(`Enrolment failed (${resp.status} ${cfg.error || ""}).`.replace(" )", ")"), "ENROLL_FAILED");
    const config = JSON.stringify(agentConfigFor(cfg, base), null, 2);
    // Root1 takes file paths, so the token never appears in argv; a private root-only directory.
    const tmp = RUN_DIR;
    const tokenFile = `${tmp}/agent-token`; // protected-place: a folder only root can open, emptied below
    await this.files.mkdir(tmp, { mode: 0o700, uid: 0, gid: 0 });
    try {
      await this.files.write(`${tmp}/agent-config.json`, config, { mode: 0o600, uid: 0, gid: 0 });
      await this.files.write(tokenFile, String(cfg.agentToken), { mode: 0o600, uid: 0, gid: 0 });
      await this.rootctl(["remote-agent-enroll", `${tmp}/agent-config.json`, tokenFile]);
    } finally {
      await this.files.remove(tokenFile);
      await this.files.remove(`${tmp}/agent-config.json`);
    }
    // The user's own view of the enrolment, as OSSupernet writes it.
    const paths = enrollmentPathsIn(await this.storeFor(user.uid));
    const owned = { uid: user.uid, gid: user.gid };
    await this.files.write(paths.agentConfig, config, { mode: 0o644, ...owned });
    await this.files.write(paths.agentToken, String(cfg.agentToken), { mode: 0o600, ...owned });
    if (account?.displayName || account?.username) {
      await this.files.write(paths.machineAccount, JSON.stringify({ name: String(account.displayName || account.username).slice(0, 120), email: "", subscriptionId: cfg.subscriptionId || account.subscriptionId || null }), { mode: 0o600, ...owned });
    }
    return { machineId: cfg.machineId };
  }

  /**
   * The profile's feature switches, boot switches and lease as the machine policy. Only an explicit
   * false switches anything off; a lease is kept only when it names a real time.
   */
  async applyPolicy(profile) {
    const config = profile?.config && typeof profile.config === "object" ? profile.config : {};
    const features = config.features && typeof config.features === "object" ? config.features : {};
    const off = Object.fromEntries(Object.entries(features).filter(([k, v]) => /^[a-zA-Z]{1,40}$/u.test(k) && v === false).map(([k]) => [k, false]));
    const boot = Object.fromEntries(BOOT_SWITCHES.filter((k) => config[k] === false).map((k) => [k, false]));
    await this.files.mkdir(MACHINE_POLICY_PATH.slice(0, MACHINE_POLICY_PATH.lastIndexOf("/")), { mode: 0o755, uid: 0, gid: 0 });
    await this.files.write(MACHINE_POLICY_PATH, JSON.stringify({ schemaVersion: 1, profile: profile?.name || null, features: off, boot, lease: checkLease(config.lease), ...(await this.passwordless() ? { account: { password: false } } : {}) }), { mode: 0o644, uid: 0, gid: 0 });
  }
}

/** Incus metadata through the guest API socket (/dev/incus/sock). Missing socket: no metadata. */
export function devIncusMetadata({ request, exists }) {
  const SOCK = "/dev/incus/sock";
  const get = async (path) => {
    const { status, body } = await request(SOCK, path);
    return status === 200 ? String(body) : null;
  };
  return {
    async read() {
      if (!await exists(SOCK)) return {};
      const reference = (await get(`/1.0/config/${PROVISIONING_KEYS.reference}`))?.trim() || "";
      if (!reference) return {};
      const portalUrl = (await get(`/1.0/config/${PROVISIONING_KEYS.portal}`))?.trim() || "";
      const meta = await get("/1.0/meta-data") || "";
      const identity = /^local-hostname:\s*(\S+)\s*$/mu.exec(meta)?.[1] || "";
      return { reference, portalUrl, identity };
    },
  };
}
